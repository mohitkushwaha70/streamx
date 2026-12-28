// Persistent MongoDB-backed batch and job queue with atomic lease claiming.
// All state transitions are persisted and logged as events.
const { IS_WORKERS } = require('../runtime');
const mongoLog = require('../mongo-log');
const { getConfig, ACTIVE_STATES, ALL_STATES } = require('./config');
const { safeLog, randomId, redactSecrets } = require('./security');

const COLL = {
  batches: 'bulk_import_batches',
  jobs: 'bulk_import_jobs',
  events: 'bulk_import_events',
  workers: 'bulk_import_workers',
  audit: 'bulk_import_audit',
  reservations: 'bulk_import_reservations'
};

const BATCH_VALIDATOR = {
  $jsonSchema: {
    bsonType: 'object',
    required: ['batchId', 'batchName', 'status', 'createdBy', 'createdAt'],
    properties: {
      batchId: { bsonType: 'string' },
      batchName: { bsonType: 'string' },
      totalJobs: { bsonType: 'int' },
      status: { enum: ['queued', 'running', 'paused', 'cancelled', 'completed'] },
      createdBy: { bsonType: 'string' },
      createdAt: { bsonType: 'date' },
      updatedAt: { bsonType: 'date' }
    }
  }
};

const JOB_VALIDATOR = {
  $jsonSchema: {
    bsonType: 'object',
    required: ['jobId', 'batchId', 'status', 'createdAt'],
    properties: {
      jobId: { bsonType: 'string' },
      batchId: { bsonType: 'string' },
      status: { enum: ALL_STATES },
      sourceUrl: { bsonType: ['string', 'null'] },
      retryCount: { bsonType: 'int' },
      priority: { bsonType: 'int' },
      createdAt: { bsonType: 'date' },
      updatedAt: { bsonType: 'date' }
    }
  }
};

function nowDate() { return new Date(); }
function isoOrDate(d) { return d instanceof Date ? d : new Date(d || Date.now()); }

function createQueue(options = {}) {
  let _db = options.db || null;
  let _schemaPromise = null;

  async function getDb() {
    if (_db) return _db;
    if (IS_WORKERS) {
      throw new Error('BULK_QUEUE_WORKERS_UNSUPPORTED: Cloudflare Workers cannot host the persistent MongoDB bulk queue. Deploy bulk-worker.js on a persistent Node host.');
    }
    _db = await mongoLog.getDb();
    if (!_db) {
      throw new Error('BULK_QUEUE_MONGO_UNAVAILABLE: MongoDB is not configured or unreachable.');
    }
    await ensureSchema();
    return _db;
  }

  // Used by tests to inject an in-process DB double.
  function setDb(db) { _db = db; _schemaPromise = null; }

  async function ensureSchema() {
    if (_schemaPromise) return _schemaPromise;
    _schemaPromise = (async () => {
      const db = await (_db || (options.db ? Promise.resolve(options.db) : (async () => {
        if (IS_WORKERS) throw new Error('Bulk queue unavailable on Workers');
        const d = await mongoLog.getDb();
        if (!d) throw new Error('MongoDB unavailable');
        return d;
      })()));
      const specs = [
        [COLL.batches, BATCH_VALIDATOR, [
          { key: { status: 1, createdAt: -1 } },
          { key: { batchId: 1 }, unique: true }
        ]],
        [COLL.jobs, JOB_VALIDATOR, [
          { key: { jobId: 1 }, unique: true },
          { key: { batchId: 1, status: 1, priority: -1, createdAt: 1 } },
          { key: { batchId: 1, sourceKey: 1 } },
          { key: { sourceKey: 1 } },
          { key: { status: 1, leaseExpiresAt: 1 } },
          { key: { leaseOwner: 1, status: 1 } }
        ]],
        [COLL.events, null, [
          { key: { batchId: 1, ts: -1 } },
          { key: { jobId: 1, ts: -1 } },
          { key: { batchId: 1, seq: -1 } }
        ]],
        [COLL.workers, null, [
          { key: { workerId: 1 }, unique: true },
          { key: { lastHeartbeatAt: -1 } }
        ]],
        [COLL.audit, null, [
          { key: { createdAt: -1 } },
          { key: { batchId: 1, createdAt: -1 } }
        ]],
        [COLL.reservations, null, [
          { key: { batchId: 1 } },
          { key: { state: 1 } }
        ]]
      ];
      for (const [name, validator, indexes] of specs) {
        if (typeof db.createCollection === 'function') {
          try {
            const opts = validator ? { validator } : {};
            await db.createCollection(name, opts);
          } catch (e) {
            if (!(e.code === 48 || /already exists/i.test(e.message || ''))) throw e;
          }
        }
        const col = db.collection(name);
        if (typeof col.createIndexes === 'function') await col.createIndexes(indexes);
        else if (typeof col.createIndex === 'function') for (const idx of indexes) await col.createIndex(idx.key, idx);
      }
      return true;
    })().catch(e => { _schemaPromise = null; throw e; });
    return _schemaPromise;
  }

  async function emitEvent({ batchId, jobId, level = 'info', type = 'status', message = '', data = {} }) {
    try {
      const db = await getDb();
      const ts = nowDate();
      let seq = Date.now() * 1000;
      if (batchId) {
        const b = await db.collection(COLL.batches).findOneAndUpdate(
          { batchId }, { $inc: { eventSeq: 1 } }, { returnDocument: 'after', projection: { eventSeq: 1 } }
        );
        if (b && b.eventSeq) seq = Number(b.eventSeq);
      }
      const doc = { batchId: batchId || null, jobId: jobId || null, seq, level, type, message: safeLog(message), data: safeLog(data), ts };
      if (typeof db.collection(COLL.events).insertOne === 'function') await db.collection(COLL.events).insertOne(doc);
      return doc;
    } catch (e) {
      console.error('[BulkImport] event log failed:', redactSecrets(e.message || ''));
      return null;
    }
  }

  async function audit(action, actor, target, details = {}) {
    try {
      const db = await getDb();
      await db.collection(COLL.audit).insertOne({
        action, actor: String(actor || 'system'), target: String(target || ''),
        details: safeLog(details), createdAt: nowDate()
      });
    } catch (e) {
      console.error('[BulkImport] audit log failed:', e.message);
    }
  }

  async function recomputeStats(batchId) {
    const db = await getDb();
    const jobs = await db.collection(COLL.jobs).find({ batchId }, { projection: { status: 1, sourceSize: 1, transferredBytes: 1 } }).toArray();
    const counts = {
      totalJobs: jobs.length, queuedJobs: 0, activeJobs: 0, completedJobs: 0,
      publishedJobs: 0, failedJobs: 0, cancelledJobs: 0, retryWaitJobs: 0,
      pausedJobs: 0, totalBytesKnown: 0, transferredBytes: 0
    };
    for (const j of jobs) {
      counts.totalBytesKnown += Number(j.sourceSize || 0);
      counts.transferredBytes += Number(j.transferredBytes || 0);
      switch (j.status) {
        case 'queued': counts.queuedJobs++; break;
        case 'completed': counts.completedJobs++; break;
        case 'published': counts.publishedJobs++; break;
        case 'failed': counts.failedJobs++; break;
        case 'cancelled': counts.cancelledJobs++; break;
        case 'retry_wait': counts.retryWaitJobs++; break;
        case 'paused': counts.pausedJobs++; break;
        default: counts.activeJobs++; break;
      }
    }
    const batch = await db.collection(COLL.batches).findOne({ batchId });
    if (!batch) return null;
    let status = batch.status;
    if (status !== 'paused' && status !== 'cancelled') {
      if (counts.queuedJobs + counts.activeJobs + counts.retryWaitJobs === 0) status = 'completed';
      else status = counts.activeJobs > 0 ? 'running' : 'queued';
    }
    const patch = { ...counts, status, updatedAt: nowDate() };
    if (status === 'completed' && !batch.completedAt) patch.completedAt = nowDate();
    await db.collection(COLL.batches).updateOne({ batchId }, { $set: patch });
    return { ...batch, ...patch };
  }

  async function createBatch({ batchName, createdBy, entries, settings = {}, duplicatePolicy = 'skip' }) {
    const cfg = getConfig();
    if (!Array.isArray(entries) || entries.length === 0) {
      throw Object.assign(new Error('No entries to import'), { code: 'EMPTY_BATCH' });
    }
    if (entries.length > cfg.MAX_BATCH_SIZE) {
      throw Object.assign(new Error(`Batch exceeds MAX_BATCH_SIZE (${cfg.MAX_BATCH_SIZE})`), { code: 'BATCH_TOO_LARGE' });
    }
    const db = await getDb();
    const batchId = `batch_${Date.now().toString(36)}_${randomId('b').slice(-8)}`;
    const now = nowDate();
    const concurrency = Math.min(10, Math.max(1, Number(settings.concurrency) || cfg.CONCURRENCY));
    const batchSettings = {
      concurrency,
      autoPublish: settings.autoPublish !== undefined ? !!settings.autoPublish : cfg.AUTO_PUBLISH,
      autoMetadata: settings.autoMetadata !== undefined ? !!settings.autoMetadata : true,
      duplicatePolicy: ['skip', 'review', 'replace'].includes(duplicatePolicy) ? duplicatePolicy : 'skip',
      transcodePolicy: settings.transcodePolicy === 'preserve' ? 'preserve' : 'auto',
      licenseReference: String(settings.licenseReference || '').slice(0, 500),
      storageProvider: 'huggingface',
      browserVerify: settings.browserVerify !== undefined ? !!settings.browserVerify : cfg.BROWSER_VERIFY
    };

    const jobs = [];
    let skippedDuplicates = 0;
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      const jobId = `job_${Date.now().toString(36)}_${i.toString(36)}_${randomId('j').slice(-6)}`;
      let status = e.valid ? 'queued' : 'failed';
      let errorCode = e.valid ? null : 'VALIDATION_FAILED';
      let errorMessage = e.valid ? null : (e.issues || []).join('; ');

      // Race-safe duplicate reservation across parallel batches when policy is skip.
      if (status === 'queued' && e.sourceKey && batchSettings.duplicatePolicy === 'skip') {
        try {
          await db.collection(COLL.reservations).insertOne({
            _id: e.sourceKey, jobId, batchId, state: 'reserved', createdAt: now
          });
        } catch (err) {
          if (err.code === 11000 || /duplicate key/i.test(err.message || '')) {
            status = 'cancelled';
            errorCode = 'DUPLICATE_RESERVED';
            errorMessage = 'Duplicate source URL already reserved by another batch';
            skippedDuplicates++;
          } else throw err;
        }
      }

      const size = Number(e.knownSize || e.sourceSize || 0) || 0;
      jobs.push({
        jobId, batchId,
        sourceType: e.sourceType || 'url',
        sourceUrl: e.sourceUrl || '',
        sourceKey: e.sourceKey || '',
        sourceId: e.sourceId || '',
        stagedToken: e.stagedToken || '',
        contentId: e.contentId || null,
        title: e.title || '',
        contentType: e.contentType || 'movie',
        posterUrl: e.posterUrl || '',
        bannerUrl: e.bannerUrl || '',
        category: e.category || '',
        language: e.language || '',
        season: e.season || null,
        episode: e.episode || null,
        episodeTitle: e.episodeTitle || '',
        seriesTitle: e.seriesTitle || '',
        description: e.description || '',
        year: e.year || null,
        rating: e.rating || 0,
        licenseReference: e.licenseReference || batchSettings.licenseReference || '',
        duplicate: e.duplicate || null,
        sourceSize: size,
        transferredBytes: 0,
        checksum: null,
        priority: Math.max(0, Math.min(1000, Number(e.priority) || 500)),
        retryCount: 0,
        maxRetries: e.maxRetries !== undefined ? Math.min(10, Math.max(0, Number(e.maxRetries))) : cfg.MAX_RETRIES,
        status,
        errorCode,
        errorMessage,
        stage: status === 'queued' ? 'queued' : status,
        progressMode: size > 0 ? 'determinate' : 'indeterminate',
        speedBps: 0,
        etaSeconds: null,
        storageProvider: 'huggingface',
        storagePath: null,
        playbackUrl: null,
        metadata: null,
        leaseOwner: null,
        leaseExpiresAt: null,
        abortRequested: false,
        attempts: 0,
        startedAt: null,
        completedAt: null,
        createdAt: now,
        updatedAt: now
      });
    }

    const totalBytesKnown = jobs.reduce((s, j) => s + j.sourceSize, 0);
    const batch = {
      batchId, batchName: String(batchName || `Bulk Import ${new Date().toISOString().slice(0, 16)}`).slice(0, 160),
      totalJobs: jobs.length,
      queuedJobs: jobs.filter(j => j.status === 'queued').length,
      activeJobs: 0,
      completedJobs: 0,
      publishedJobs: 0,
      failedJobs: jobs.filter(j => j.status === 'failed').length,
      cancelledJobs: jobs.filter(j => j.status === 'cancelled').length,
      totalBytesKnown,
      transferredBytes: 0,
      status: 'queued',
      createdBy: String(createdBy || 'admin'),
      createdAt: now,
      updatedAt: now,
      completedAt: null,
      settings: batchSettings
    };
    await db.collection(COLL.batches).insertOne(batch);
    for (let i = 0; i < jobs.length; i += 100) {
      await db.collection(COLL.jobs).insertMany(jobs.slice(i, i + 100));
    }
    await emitEvent({ batchId, type: 'batch_created', message: `Batch created with ${jobs.length} jobs`, data: { createdBy: batch.createdBy, skippedDuplicates } });
    await audit('bulk_import.create', batch.createdBy, batchId, { totalJobs: jobs.length, skippedDuplicates, settings: batchSettings });
    return { batch, jobs, skippedDuplicates };
  }

  async function getBatch(batchId) {
    const db = await getDb();
    return db.collection(COLL.batches).findOne({ batchId });
  }

  async function listBatches({ page = 1, limit = 20, status = '' } = {}) {
    const db = await getDb();
    const filter = status ? { status } : {};
    const l = Math.min(100, Math.max(1, Number(limit) || 20));
    const p = Math.max(1, Number(page) || 1);
    const items = await db.collection(COLL.batches).find(filter).sort({ createdAt: -1 }).skip((p - 1) * l).limit(l).toArray();
    const total = await db.collection(COLL.batches).countDocuments(filter);
    return { items, total, page: p, limit: l, pages: Math.max(1, Math.ceil(total / l)) };
  }

  async function getJob(jobId) {
    const db = await getDb();
    return db.collection(COLL.jobs).findOne({ jobId });
  }

  function jobFilter({ batchId, status, contentType, search }) {
    const filter = {};
    if (batchId) filter.batchId = batchId;
    if (status && ALL_STATES.includes(status)) filter.status = status;
    if (contentType) filter.contentType = contentType;
    if (search) {
      const re = new RegExp(String(search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$or = [{ title: re }, { sourceUrl: re }, { jobId: re }, { errorMessage: re }];
    }
    return filter;
  }

  async function listJobs(query = {}) {
    const db = await getDb();
    const filter = jobFilter(query);
    const l = Math.min(200, Math.max(1, Number(query.limit) || 50));
    const p = Math.max(1, Number(query.page) || 1);
    const items = await db.collection(COLL.jobs).find(filter)
      .sort({ priority: -1, createdAt: 1 }).skip((p - 1) * l).limit(l).toArray();
    const total = await db.collection(COLL.jobs).countDocuments(filter);
    return { items, total, page: p, limit: l, pages: Math.max(1, Math.ceil(total / l)) };
  }

  async function listEvents({ batchId, jobId, after = 0, limit = 100 } = {}) {
    const db = await getDb();
    const filter = {};
    if (batchId) filter.batchId = batchId;
    if (jobId) filter.jobId = jobId;
    if (after) filter.seq = { $gt: Number(after) || 0 };
    const l = Math.min(200, Math.max(1, Number(limit) || 100));
    const items = await db.collection(COLL.events).find(filter).sort({ seq: -1 }).limit(l).toArray();
    return items.reverse();
  }

  async function getActiveBatchIds() {
    const db = await getDb();
    const rows = await db.collection(COLL.batches).find({ status: { $in: ['queued', 'running'] } }, { projection: { batchId: 1 } }).toArray();
    return rows.map(r => r.batchId);
  }

  async function claimNextJob({ workerId, leaseMs } = {}) {
    const cfg = getConfig();
    const db = await getDb();
    const activeIds = await getActiveBatchIds();
    if (activeIds.length === 0) return null;
    const now = nowDate();
    const expires = new Date(now.getTime() + (Number(leaseMs) || cfg.LEASE_MS));
    const job = await db.collection(COLL.jobs).findOneAndUpdate(
      {
        batchId: { $in: activeIds },
        $or: [
          { status: 'queued', $and: [{ $or: [{ leaseExpiresAt: null }, { leaseExpiresAt: { $lt: now } }] }] },
          { status: 'retry_wait', retryAt: { $lte: now } }
        ]
      },
      {
        $set: {
          status: 'validating', stage: 'validating', leaseOwner: workerId,
          leaseExpiresAt: expires, startedAt: now, updatedAt: now,
          errorCode: null, errorMessage: null, abortRequested: false
        },
        $inc: { attempts: 1 }
      },
      { sort: { priority: -1, createdAt: 1 }, returnDocument: 'after' }
    );
    if (!job) return null;
    await emitEvent({ batchId: job.batchId, jobId: job.jobId, type: 'claimed', message: `Claimed by ${workerId}`, data: { workerId, stage: 'validating' } });
    await recomputeStats(job.batchId);
    return job;
  }

  async function renewLease(jobId, workerId, leaseMs) {
    const db = await getDb();
    const cfg = getConfig();
    const expires = new Date(Date.now() + (Number(leaseMs) || cfg.LEASE_MS));
    const res = await db.collection(COLL.jobs).updateOne(
      { jobId, leaseOwner: workerId, status: { $in: ACTIVE_STATES } },
      { $set: { leaseExpiresAt: expires, updatedAt: nowDate() } }
    );
    return res.modifiedCount > 0;
  }

  async function setJobState(jobId, workerId, status, extra = {}) {
    if (!ALL_STATES.includes(status)) throw new Error('Invalid job state: ' + status);
    const db = await getDb();
    const patch = { status, stage: extra.stage || status, updatedAt: nowDate() };
    for (const key of ['errorCode', 'errorMessage', 'checksum', 'storagePath', 'playbackUrl', 'metadata', 'contentId', 'sourceSize', 'storageProvider', 'abortRequested', 'progressMode', 'speedBps', 'etaSeconds', 'lastError', 'retryAt']) {
      if (extra[key] !== undefined) patch[key] = extra[key];
    }
    if (extra.transferredBytes !== undefined) patch.transferredBytes = extra.transferredBytes;
    if (['completed', 'published', 'failed', 'cancelled'].includes(status)) {
      patch.completedAt = nowDate();
      patch.leaseOwner = null;
      patch.leaseExpiresAt = null;
    }
    if (status === 'retry_wait') {
      patch.leaseOwner = null;
      patch.leaseExpiresAt = null;
    }
    const filter = workerId ? { jobId, leaseOwner: workerId } : { jobId };
    const update = { $set: patch };
    if (status === 'retry_wait') update.$inc = { retryCount: 1 };
    const job = await db.collection(COLL.jobs).findOneAndUpdate(filter, update, { returnDocument: 'after' });
    if (!job) return null;
    await emitEvent({
      batchId: job.batchId, jobId,
      type: status === 'failed' ? 'error' : 'status',
      level: status === 'failed' ? 'error' : 'info',
      message: extra.message || `Job state -> ${status}`,
      data: { status, errorCode: job.errorCode, contentId: job.contentId, playbackUrl: job.playbackUrl }
    });
    await recomputeStats(job.batchId);
    return job;
  }

  async function reportProgress(jobId, workerId, { transferredBytes, speedBps, stage, progressMode, etaSeconds, deltaBytes }) {
    const db = await getDb();
    const now = nowDate();
    const patch = { updatedAt: now };
    if (transferredBytes !== undefined) patch.transferredBytes = transferredBytes;
    if (speedBps !== undefined) patch.speedBps = speedBps;
    if (stage) patch.stage = stage;
    if (progressMode) patch.progressMode = progressMode;
    if (etaSeconds !== undefined) patch.etaSeconds = etaSeconds;
    const job = await db.collection(COLL.jobs).findOneAndUpdate(
      { jobId, leaseOwner: workerId, status: { $in: ACTIVE_STATES } },
      { $set: patch },
      { returnDocument: 'after' }
    );
    if (!job) return null;
    const delta = typeof deltaBytes === 'number' ? Math.max(0, deltaBytes) : 0;
    if (delta > 0) await db.collection(COLL.batches).updateOne({ batchId: job.batchId }, { $inc: { transferredBytes: delta }, $set: { updatedAt: now } });
    return job;
  }

  async function recoverExpiredLeases() {
    const db = await getDb();
    const now = nowDate();
    const expired = await db.collection(COLL.jobs).find({
      status: { $in: ACTIVE_STATES },
      leaseExpiresAt: { $lt: now }
    }).toArray();
    let recovered = 0;
    for (const j of expired) {
      const res = await db.collection(COLL.jobs).updateOne(
        { jobId: j.jobId, status: { $in: ACTIVE_STATES }, leaseExpiresAt: { $lt: now } },
        {
          $set: {
            status: j.retryCount < j.maxRetries ? 'retry_wait' : 'failed',
            stage: 'retry_wait',
            errorCode: 'LEASE_EXPIRED',
            errorMessage: 'Worker lease expired; job returned to queue',
            leaseOwner: null, leaseExpiresAt: null, updatedAt: now
          }
        }
      );
      if (res.modifiedCount > 0) {
        recovered++;
        await emitEvent({ batchId: j.batchId, jobId: j.jobId, type: 'lease_recovered', level: 'warn', message: 'Expired lease recovered' });
        await recomputeStats(j.batchId);
      }
    }
    // Remove stale worker heartbeats
    await db.collection(COLL.workers).deleteMany({ lastHeartbeatAt: { $lt: new Date(now.getTime() - 5 * 60 * 1000) } });
    return recovered;
  }

  async function heartbeat(workerId, info = {}) {
    const db = await getDb();
    await db.collection(COLL.workers).updateOne(
      { workerId },
      { $set: { ...info, lastHeartbeatAt: nowDate() }, $setOnInsert: { startedAt: nowDate() } },
      { upsert: true }
    );
  }

  async function listWorkers(activeWithinMs = 90000) {
    const db = await getDb();
    const cutoff = new Date(Date.now() - activeWithinMs);
    return db.collection(COLL.workers).find({ lastHeartbeatAt: { $gte: cutoff } }).sort({ lastHeartbeatAt: -1 }).toArray();
  }

  async function setBatchStatus(batchId, status, actor) {
    const db = await getDb();
    const batch = await getBatch(batchId);
    if (!batch) throw Object.assign(new Error('Batch not found'), { code: 'NOT_FOUND' });
    const ts = nowDate();
    if (status === 'paused') {
      await db.collection(COLL.batches).updateOne({ batchId }, { $set: { status: 'paused', updatedAt: ts } });
      await emitEvent({ batchId, type: 'batch_paused', message: 'Batch paused (active transfers finish safely)' });
    } else if (status === 'resume') {
      await db.collection(COLL.batches).updateOne({ batchId }, { $set: { status: 'queued', updatedAt: ts } });
      await emitEvent({ batchId, type: 'batch_resumed', message: 'Batch resumed' });
    } else if (status === 'cancelled') {
      await db.collection(COLL.batches).updateOne({ batchId }, { $set: { status: 'cancelled', updatedAt: ts, completedAt: ts } });
      await db.collection(COLL.jobs).updateMany(
        { batchId, status: { $in: ['queued', 'retry_wait', 'paused'] } },
        { $set: { status: 'cancelled', stage: 'cancelled', errorCode: 'BATCH_CANCELLED', errorMessage: 'Batch cancelled', leaseOwner: null, leaseExpiresAt: null, updatedAt: ts, completedAt: ts } }
      );
      await db.collection(COLL.jobs).updateMany(
        { batchId, status: { $in: ACTIVE_STATES } },
        { $set: { abortRequested: true, updatedAt: ts } }
      );
      await emitEvent({ batchId, type: 'batch_cancelled', message: 'Batch cancelled' });
    } else {
      throw new Error('Invalid batch action');
    }
    await audit('bulk_import.batch_' + status, actor, batchId, {});
    return recomputeStats(batchId);
  }

  async function updateBatchSettings(batchId, settings = {}, actor) {
    const db = await getDb();
    const batch = await getBatch(batchId);
    if (!batch) throw Object.assign(new Error('Batch not found'), { code: 'NOT_FOUND' });
    const patch = {};
    if (settings.concurrency !== undefined) {
      const n = Math.min(10, Math.max(1, parseInt(settings.concurrency, 10)));
      if (Number.isFinite(n)) patch['settings.concurrency'] = n;
    }
    if (settings.autoPublish !== undefined) patch['settings.autoPublish'] = !!settings.autoPublish;
    if (settings.autoMetadata !== undefined) patch['settings.autoMetadata'] = !!settings.autoMetadata;
    if (settings.transcodePolicy === 'preserve' || settings.transcodePolicy === 'auto') patch['settings.transcodePolicy'] = settings.transcodePolicy;
    if (['skip', 'review', 'replace'].includes(settings.duplicatePolicy)) patch['settings.duplicatePolicy'] = settings.duplicatePolicy;
    if (settings.browserVerify !== undefined) patch['settings.browserVerify'] = !!settings.browserVerify;
    await db.collection(COLL.batches).updateOne({ batchId }, { $set: { ...patch, updatedAt: nowDate() } });
    await emitEvent({ batchId, type: 'settings_updated', message: 'Batch settings updated', data: settings });
    await audit('bulk_import.settings', actor, batchId, settings);
    return getBatch(batchId);
  }

  async function adminJobAction(jobId, action, actor, value) {
    const db = await getDb();
    const job = await getJob(jobId);
    if (!job) throw Object.assign(new Error('Job not found'), { code: 'NOT_FOUND' });
    const ts = nowDate();
    let patch = null;
    if (action === 'retry') {
      if (!['failed', 'cancelled', 'completed'].includes(job.status)) {
        throw Object.assign(new Error('Only failed, cancelled or completed jobs can be retried'), { code: 'INVALID_STATE' });
      }
      patch = { status: 'queued', stage: 'queued', errorCode: null, errorMessage: null, lastError: null, retryAt: null, retryCount: 0, leaseOwner: null, leaseExpiresAt: null, transferredBytes: 0, abortRequested: false, completedAt: null, updatedAt: ts };
      // Ensure batch can claim again
      const b = await getBatch(job.batchId);
      if (b && (b.status === 'cancelled' || b.status === 'completed')) {
        await db.collection(COLL.batches).updateOne({ batchId: job.batchId }, { $set: { status: 'queued', completedAt: null, updatedAt: ts } });
      }
    } else if (action === 'skip' || action === 'cancel') {
      if (ACTIVE_STATES.includes(job.status)) {
        patch = { abortRequested: true, updatedAt: ts };
      } else if (!['completed', 'published'].includes(job.status)) {
        patch = { status: 'cancelled', stage: 'cancelled', errorCode: action === 'skip' ? 'SKIPPED' : 'CANCELLED', errorMessage: action === 'skip' ? 'Skipped by admin' : 'Cancelled by admin', leaseOwner: null, leaseExpiresAt: null, completedAt: ts, updatedAt: ts };
      }
    } else if (action === 'move_top') {
      const top = await db.collection(COLL.jobs).find({ batchId: job.batchId }).sort({ priority: -1 }).limit(1).toArray();
      patch = { priority: Math.min(1000, (top[0] ? Number(top[0].priority) : 500) + 10), updatedAt: ts };
    } else if (action === 'priority') {
      const n = Math.min(1000, Math.max(0, parseInt(value, 10)));
      if (!Number.isFinite(n)) throw new Error('Invalid priority');
      patch = { priority: n, updatedAt: ts };
    }
    if (!patch) return job;
    await db.collection(COLL.jobs).updateOne({ jobId }, { $set: patch });
    await emitEvent({ batchId: job.batchId, jobId, type: 'admin_' + action, message: `Admin action: ${action}` });
    await audit('bulk_import.job_' + action, actor, jobId, { batchId: job.batchId });
    await recomputeStats(job.batchId);
    return getJob(jobId);
  }

  async function retryFailed(batchId, actor) {
    const db = await getDb();
    const ts = nowDate();
    const res = await db.collection(COLL.jobs).updateMany(
      { batchId, status: 'failed' },
      { $set: { status: 'queued', stage: 'queued', errorCode: null, errorMessage: null, lastError: null, retryAt: null, retryCount: 0, leaseOwner: null, leaseExpiresAt: null, transferredBytes: 0, abortRequested: false, completedAt: null, updatedAt: ts } }
    );
    const b = await getBatch(batchId);
    if (b && b.status === 'cancelled') await db.collection(COLL.batches).updateOne({ batchId }, { $set: { status: 'queued', completedAt: null, updatedAt: ts } });
    await emitEvent({ batchId, type: 'retry_failed', message: `Requeued ${res.modifiedCount} failed jobs` });
    await audit('bulk_import.retry_failed', actor, batchId, { count: res.modifiedCount });
    await recomputeStats(batchId);
    return res.modifiedCount;
  }

  async function deleteJob(jobId, actor) {
    const db = await getDb();
    const job = await getJob(jobId);
    if (!job) throw Object.assign(new Error('Job not found'), { code: 'NOT_FOUND' });
    if (!['failed', 'cancelled', 'completed', 'published'].includes(job.status)) {
      throw Object.assign(new Error('Only terminal jobs can be deleted safely'), { code: 'INVALID_STATE' });
    }
    await db.collection(COLL.jobs).deleteOne({ jobId });
    await emitEvent({ batchId: job.batchId, jobId, type: 'job_deleted', message: 'Queue entry deleted by admin' });
    await audit('bulk_import.job_delete', actor, jobId, { batchId: job.batchId });
    await recomputeStats(job.batchId);
    return true;
  }

  async function getExistingSourceKeys() {
    const db = await getDb();
    const rows = await db.collection(COLL.jobs).find({}, { projection: { jobId: 1, sourceKey: 1, status: 1, batchId: 1 } }).toArray();
    const map = new Map();
    for (const r of rows) if (r.sourceKey && !map.has(r.sourceKey)) map.set(r.sourceKey, r);
    return map;
  }

  return {
    COLL, getDb, setDb, ensureSchema, emitEvent, audit, recomputeStats,
    createBatch, getBatch, listBatches, getJob, listJobs, listEvents,
    getActiveBatchIds, claimNextJob, renewLease, setJobState, reportProgress,
    recoverExpiredLeases, heartbeat, listWorkers,
    setBatchStatus, updateBatchSettings, adminJobAction, retryFailed, deleteJob,
    getExistingSourceKeys
  };
}

module.exports = { createQueue, COLL };
