// Background job execution engine. Runs persistent queue jobs with bounded
// concurrency, atomic leases, heartbeat, lease renewal, exponential backoff,
// per-job isolation, bounded-memory streaming, and temp cleanup.
const fs = require('fs');
const fsp = require('fs').promises;
const path = require('path');
const crypto = require('crypto');
const { getConfig, ACTIVE_STATES } = require('./config');
const { assertPublicUrl, sourceUrlKey, redactSecrets, safeLog } = require('./security');
const media = require('./media');
const { destinationPath } = require('./manifest');

function classifyError(err) {
  if (!err) return { code: 'UNKNOWN', retryable: true };
  const code = String(err.code || 'ERROR');
  const msg = String(err.message || '');
  if (err.name === 'AbortError') return { code: 'ABORTED', retryable: true };
  if (!/^[A-Z0-9_]{3,40}$/.test(code)) return { code: 'ERROR', retryable: true };
  const permanent = new Set([
    'VALIDATION_FAILED', 'INVALID_URL', 'SSRF_BLOCKED', 'DNS_FAILURE',
    'SOURCE_NOT_FOUND', 'SOURCE_FORBIDDEN', 'SOURCE_HTTP_ERROR', 'INVALID_MIME',
    'INVALID_FILE_SIGNATURE', 'VIDEO_TOO_LARGE', 'FFPROBE_UNAVAILABLE',
    'FFPROBE_FAILED', 'FFMPEG_UNAVAILABLE', 'FFMPEG_FAILED', 'INCOMPATIBLE_MEDIA',
    'AUTH_PERMISSION', 'STORAGE_UNCONFIGURED', 'BUCKET_REST_UNSUPPORTED',
    'XET_REQUIRES_OFFICIAL_CLIENT', 'FILE_IGNORED', 'STORAGE_VERIFICATION_FAILED',
    'BROWSER_PLAYBACK_FAILED', 'PUBLISH_AUTH_FAILED', 'PUBLISH_NOT_CONFIGURED',
    'UNVERIFIED_MEDIA', 'STAGED_NOT_FOUND', 'PATH_TRAVERSAL'
  ]);
  return { code, retryable: !permanent.has(code) };
}

function createEngine(options = {}) {
  const cfgProvider = options.getConfig || getConfig;
  const queue = options.queue;
  const storage = options.storage;
  const publisher = options.publisher;
  const staging = options.staging || null;
  const mediaImpl = options.media || media;
  const urlGuard = options.urlGuard || assertPublicUrl;
  const logger = options.logger || console;

  let running = false;
  let slots = [];
  let timers = [];
  let theConfig = cfgProvider();
  const activeControllers = new Map();

  function log(level, message, data = {}) {
    const entry = safeLog({ ts: new Date().toISOString(), level, message, ...data });
    if (level === 'error') logger.error('[BulkEngine]', JSON.stringify(entry));
    else if (level === 'warn') logger.warn('[BulkEngine]', JSON.stringify(entry));
    else logger.log('[BulkEngine]', JSON.stringify(entry));
  }

  function ensureTempDir() {
    return fsp.mkdir(theConfig.WORKER_TEMP_DIR, { recursive: true });
  }

  async function checkResources() {
    const ok = await mediaImpl.checkDiskSpace(theConfig.WORKER_TEMP_DIR, theConfig.MIN_FREE_DISK_BYTES);
    if (!ok) throw Object.assign(new Error('Insufficient temporary disk space'), { code: 'DISK_FULL' });
  }

  function attachAbortCheck(job, controller, stage) {
    const check = async () => {
      const latest = await queue.getJob(job.jobId);
      if (!latest || latest.abortRequested || latest.status === 'cancelled') {
        controller.abort();
        throw new Error('ABORTED');
      }
      if (stage === 'uploading' || stage === 'fetching') {
        const batch = await queue.getBatch(job.batchId);
        if (batch && batch.status === 'cancelled') {
          controller.abort();
          throw new Error('ABORTED');
        }
      }
    };
    return check;
  }

  async function emitProgress(job, workerId, stage, p, { force = false } = {}) {
    if (!force && !p.done && (p.bytes || 0) === 0) return;
    const total = Number(job.sourceSize || job.declaredSize || 0) || 0;
    const bytes = Math.max(0, Number(p.bytes || 0));
    const etaSeconds = total > 0 && p.speedBps > 0 ? Math.max(0, Math.round((total - bytes) / p.speedBps)) : null;
    await queue.reportProgress(job.jobId, workerId, {
      transferredBytes: bytes,
      speedBps: p.speedBps || 0,
      stage,
      progressMode: total > 0 ? 'determinate' : 'indeterminate',
      etaSeconds,
      deltaBytes: p.deltaBytes !== undefined ? p.deltaBytes : undefined
    });
  }

  async function processJob(job, workerId) {
    theConfig = cfgProvider();
    const controller = new AbortController();
    activeControllers.set(job.jobId, controller);
    const tempFiles = [];
    let currentStage = 'validating';
    let lastTransferred = 0;

    const onProgress = async (stage, p) => {
      const delta = Math.max(0, (p.bytes || 0) - lastTransferred);
      lastTransferred = Math.max(lastTransferred, p.bytes || 0);
      await emitProgress(job, workerId, stage, { ...p, deltaBytes: delta });
    };
    const checkAbort = attachAbortCheck(job, controller, 'uploading');

    // Lease renewal heartbeat for this job
    const renew = setInterval(() => {
      queue.renewLease(job.jobId, workerId, theConfig.LEASE_MS)
        .catch(e => log('warn', 'Lease renewal failed', { jobId: job.jobId, error: e.message }));
    }, Math.max(1000, Math.floor(theConfig.HEARTBEAT_MS / 2)));

    try {
      await ensureTempDir();
      await checkResources();
      const batch = await queue.getBatch(job.batchId);
      if (!batch) throw Object.assign(new Error('Batch not found'), { code: 'BATCH_NOT_FOUND' });
      if (batch.status === 'cancelled') throw new Error('ABORTED');
      const settings = batch.settings || {};
      await queue.setJobState(job.jobId, workerId, 'validating', { message: 'Validating source and authorization' });
      await checkAbort();

      if (!job.licenseReference) {
        throw Object.assign(new Error('Missing authorization / license reference'), { code: 'VALIDATION_FAILED' });
      }
      if (job.sourceType === 'local') {
        if (!staging || !job.stagedToken) {
          throw Object.assign(new Error('Staged local file reference missing'), { code: 'STAGED_NOT_FOUND' });
        }
      } else {
        await urlGuard(job.sourceUrl);
      }
      const canonicalKey = job.sourceKey || (job.sourceUrl ? sourceUrlKey(job.sourceUrl) : '');

      const tmpBase = path.join(theConfig.WORKER_TEMP_DIR, `${job.jobId.replace(/[^a-zA-Z0-9_-]/g, '')}`);
      const rawPath = tmpBase + '.source';
      const preparedPath = tmpBase + '.prepared.mp4';
      tempFiles.push(rawPath, preparedPath);

      // FETCHING
      currentStage = 'fetching';
      await queue.setJobState(job.jobId, workerId, 'fetching', { stage: 'fetching', progressMode: job.sourceSize ? 'determinate' : 'indeterminate' });
      let download;
      if (job.sourceType === 'local') {
        download = await staging.materialize(job.stagedToken, rawPath, {
          signal: controller.signal,
          onProgress: p => onProgress('fetching', p)
        });
      } else {
        download = await mediaImpl.downloadSource({
          sourceUrl: job.sourceUrl,
          destPath: rawPath,
          maxBytes: theConfig.MAX_VIDEO_SIZE,
          bandwidthBps: theConfig.BANDWIDTH_BPS,
          expectedSize: job.sourceSize || 0,
          signal: controller.signal,
          urlGuard,
          onProgress: p => onProgress('fetching', p)
        });
      }
      await checkAbort();
      await queue.setJobState(job.jobId, workerId, 'inspecting', {
        sourceSize: download.size,
        transferredBytes: download.size,
        progressMode: download.indeterminate ? 'indeterminate' : 'determinate',
        checksum: download.sha256
      });

      // INSPECTING (FFprobe only)
      currentStage = 'inspecting';
      let probe = await mediaImpl.probeFile(rawPath);
      if (!probe) {
        throw Object.assign(new Error('FFprobe metadata unavailable or unreadable media'), { code: 'FFPROBE_UNAVAILABLE' });
      }
      if (!probe.duration || !probe.width || !probe.height) {
        throw Object.assign(new Error('FFprobe returned incomplete video metadata'), { code: 'FFPROBE_FAILED' });
      }
      let finalPath = rawPath;
      let finalSize = download.size;
      let finalSha = download.sha256;

      // TRANSCODING (only when required for browser playback)
      currentStage = 'transcoding';
      if (!probe.browserCompatible && theConfig.AUTO_TRANSCODE && settings.transcodePolicy !== 'preserve') {
        await queue.setJobState(job.jobId, workerId, 'transcoding', { message: 'Transcoding to H.264/AAC faststart MP4' });
        await mediaImpl.transcodeToMp4({ inputPath: rawPath, outputPath: preparedPath, signal: controller.signal });
        await checkAbort();
        finalPath = preparedPath;
        const st = await fsp.stat(preparedPath);
        finalSize = st.size;
        const h = crypto.createHash('sha256');
        for await (const chunk of fs.createReadStream(preparedPath, { highWaterMark: 256 * 1024 })) h.update(chunk);
        finalSha = h.digest('hex');
        probe = await mediaImpl.probeFile(preparedPath);
        if (!probe || !probe.browserCompatible) {
          throw Object.assign(new Error('Media remains incompatible after transcoding'), { code: 'INCOMPATIBLE_MEDIA' });
        }
      } else if (!probe.browserCompatible) {
        throw Object.assign(new Error('Media incompatible with browser playback (MKV/codec) and transcoding disabled'), { code: 'INCOMPATIBLE_MEDIA' });
      }

      // UPLOADING
      currentStage = 'uploading';
      const destPath = settings.storagePath || destinationPath(job, job.jobId);
      await queue.setJobState(job.jobId, workerId, 'uploading', {
        storagePath: destPath,
        metadata: probe,
        checksum: finalSha,
        sourceSize: finalSize,
        message: 'Uploading to Hugging Face storage'
      });
      let uploadResult = null;
      const existing = await storage.verifyRemote(destPath, finalSize, controller.signal);
      if (existing.ok && existing.size === finalSize) {
        // Verified destination already present: skip re-upload, still verify playback.
        uploadResult = {
          storagePath: destPath,
          playbackUrl: storage.getPlaybackUrl(destPath),
          uploadSkipped: true,
          checksum: finalSha,
          verification: existing
        };
        await queue.emitEvent({ batchId: job.batchId, jobId: job.jobId, type: 'upload_skipped', message: 'Verified file already present in storage' });
      } else {
        uploadResult = await storage.upload({
          localPath: finalPath,
          destinationPath: destPath,
          expectedSize: finalSize,
          sha256: finalSha,
          signal: controller.signal,
          onProgress: p => onProgress('uploading', p)
        });
      }
      await checkAbort();

      // VERIFYING (remote HEAD/range + optional real browser playback)
      currentStage = 'verifying';
      await queue.setJobState(job.jobId, workerId, 'verifying', {
        playbackUrl: uploadResult.playbackUrl,
        message: 'Verifying remote playback'
      });
      const remote = await mediaImpl.verifyRemoteObject({
        url: uploadResult.playbackUrl,
        expectedSize: finalSize,
        signal: controller.signal
      });
      if (!remote.ok || !remote.size) {
        throw Object.assign(new Error('Remote storage verification failed'), { code: 'STORAGE_VERIFICATION_FAILED' });
      }
      let browserCheck = null;
      const wantBrowser = settings.browserVerify !== undefined ? settings.browserVerify : theConfig.BROWSER_VERIFY;
      if (wantBrowser) {
        browserCheck = await mediaImpl.verifyBrowserPlayback({ url: uploadResult.playbackUrl, signal: controller.signal });
      }
      await checkAbort();

      // PUBLISHING (only after all verifications pass)
      const publishPayload = {
        jobId: job.jobId,
        batchId: job.batchId,
        sourceUrl: job.sourceUrl,
        sourceKey: canonicalKey,
        sourceId: job.sourceId,
        contentId: job.contentId,
        title: job.title || probe.filename,
        contentType: job.contentType,
        posterUrl: job.posterUrl,
        bannerUrl: job.bannerUrl,
        category: job.category,
        language: job.language,
        season: job.season,
        episode: job.episode,
        episodeTitle: job.episodeTitle,
        seriesTitle: job.seriesTitle,
        description: job.description,
        year: job.year,
        rating: job.rating,
        licenseReference: job.licenseReference,
        duplicatePolicy: settings.duplicatePolicy || 'skip',
        playbackUrl: uploadResult.playbackUrl,
        storagePath: destPath,
        checksum: finalSha,
        metadata: probe,
        verification: { remote, browserCheck }
      };
      const shouldPublish = settings.autoPublish !== false && theConfig.AUTO_PUBLISH;
      let publishResult = null;
      if (shouldPublish) {
        publishResult = await publisher.publish(publishPayload);
      }
      const finalStatus = shouldPublish ? 'published' : 'completed';
      const updated = await queue.setJobState(job.jobId, workerId, finalStatus, {
        status: finalStatus,
        stage: finalStatus,
        playbackUrl: uploadResult.playbackUrl,
        storagePath: destPath,
        checksum: finalSha,
        sourceSize: finalSize,
        transferredBytes: finalSize,
        contentId: publishResult && publishResult.contentId ? publishResult.contentId : job.contentId,
        metadata: { ...probe, browserCheck, verification: remote, publishResult },
        progressMode: 'determinate',
        speedBps: 0,
        etaSeconds: 0,
        message: finalStatus === 'published' ? 'Verified and published' : 'Verified and ready (auto-publish disabled)'
      });
      log('info', 'Job ' + finalStatus, { jobId: job.jobId, batchId: job.batchId, contentId: updated && updated.contentId });
    } catch (err) {
      if (String(err.message) === 'ABORTED' || (err.name === 'AbortError')) {
        const latest = await queue.getJob(job.jobId).catch(() => null);
        const cancelled = !latest || latest.abortRequested || latest.status === 'cancelled' || latest.status === 'paused';
        if (cancelled) {
          await queue.setJobState(job.jobId, workerId, cancelled && latest && latest.status === 'paused' ? 'paused' : 'cancelled', {
            status: cancelled && latest && latest.status === 'paused' ? 'paused' : 'cancelled',
            errorCode: 'CANCELLED',
            errorMessage: 'Cancelled during ' + currentStage,
            message: 'Cancelled during ' + currentStage
          }).catch(() => {});
        }
        return { aborted: true };
      }
      const info = classifyError(err);
      const jobNow = await queue.getJob(job.jobId).catch(() => job);
      const retryCount = Number(jobNow && jobNow.retryCount || 0);
      const canRetry = info.retryable && retryCount < (jobNow && jobNow.maxRetries || theConfig.MAX_RETRIES);
      const backoffMs = canRetry ? Math.round(theConfig.BASE_BACKOFF_MS * Math.pow(2, retryCount) * (0.75 + Math.random() * 0.5)) : 0;
      const retryAt = canRetry ? new Date(Date.now() + backoffMs) : null;
      const patch = {
        status: canRetry ? 'retry_wait' : 'failed',
        stage: canRetry ? 'retry_wait' : 'failed',
        errorCode: info.code,
        errorMessage: redactSecrets(String(err.message || '')).slice(0, 800),
        lastError: { code: info.code, message: redactSecrets(String(err.message || '')).slice(0, 800), stage: currentStage, at: new Date().toISOString() },
        retryAt,
        speedBps: 0,
        etaSeconds: null,
        leaseOwner: null,
        leaseExpiresAt: null
      };
      if (canRetry) await queue.setJobState(job.jobId, workerId, 'retry_wait', patch);
      else await queue.setJobState(job.jobId, workerId, 'failed', patch);
      await queue.emitEvent({
        batchId: job.batchId, jobId: job.jobId,
        type: canRetry ? 'retry' : 'error',
        level: canRetry ? 'warn' : 'error',
        message: `${info.code} at ${currentStage}: ${patch.errorMessage}`,
        data: { retryable: info.retryable, retryInMs: backoffMs || undefined }
      });
      log(canRetry ? 'warn' : 'error', 'Job failed', { jobId: job.jobId, batchId: job.batchId, code: info.code, stage: currentStage, message: patch.errorMessage });
      return { failed: true, code: info.code };
    } finally {
      clearInterval(renew);
      activeControllers.delete(job.jobId);
      await mediaImpl.cleanupTemp(tempFiles);
    }
  }

  async function workerLoop(slotIndex) {
    const workerId = `${theConfig.WORKER_ID}:${slotIndex}`;
    while (running) {
      try {
        const job = await queue.claimNextJob({ workerId, leaseMs: theConfig.LEASE_MS });
        if (!job) {
          await new Promise(r => setTimeout(r, theConfig.POLL_INTERVAL_MS));
          continue;
        }
        await processJob(job, workerId);
      } catch (e) {
        if (String(e.message || '').startsWith('BULK_QUEUE_')) {
          log('warn', 'Queue unavailable', { error: e.message });
          await new Promise(r => setTimeout(r, 5000));
          continue;
        }
        log('error', 'Worker loop error', { error: redactSecrets(e.message || '') });
        await new Promise(r => setTimeout(r, 2000));
      }
    }
  }

  async function maintenanceLoop() {
    while (running) {
      try {
        const recovered = await queue.recoverExpiredLeases();
        if (recovered > 0) log('warn', 'Recovered expired leases', { count: recovered });
        await queue.heartbeat(theConfig.WORKER_ID, {
          pid: process.pid,
          concurrency: theConfig.CONCURRENCY,
          slots: slots.length,
          startedAt: engine.startedAt,
          capabilities: storage.capabilities || {}
        });
      } catch (e) {
        log('warn', 'Maintenance error', { error: redactSecrets(e.message || '') });
      }
      await new Promise(r => setTimeout(r, theConfig.RECOVERY_INTERVAL_MS));
    }
  }

  const engine = {
    startedAt: new Date().toISOString(),
    start() {
      if (running) return engine;
      theConfig = cfgProvider();
      running = true;
      const count = Math.min(10, Math.max(1, theConfig.CONCURRENCY));
      for (let i = 0; i < count; i++) slots.push(workerLoop(i));
      timers.push(setInterval(() => {
        queue.heartbeat(theConfig.WORKER_ID, { pid: process.pid, concurrency: theConfig.CONCURRENCY })
          .catch(() => {});
      }, theConfig.HEARTBEAT_MS));
      timers.push(maintenanceLoop());
      log('info', 'Bulk import engine started', { workerId: theConfig.WORKER_ID, concurrency: count });
      return engine;
    },
    async stop({ timeoutMs = 60000 } = {}) {
      running = false;
      for (const t of timers) clearInterval(t);
      timers = [];
      const deadline = Date.now() + timeoutMs;
      for (const c of activeControllers.values()) {
        // Graceful: mark abort only on forced shutdown after transient grace period.
      }
      await Promise.race([
        Promise.allSettled(slots),
        new Promise(r => setTimeout(r, timeoutMs))
      ]);
      if (Date.now() >= deadline) {
        for (const c of activeControllers.values()) c.abort();
      }
      slots = [];
      log('info', 'Bulk import engine stopped');
      return true;
    },
    isRunning: () => running,
    processJob,
    activeCount: () => activeControllers.size
  };
  return engine;
}

module.exports = { createEngine, classifyError, ACTIVE_STATES };
