// Admin API for persistent bulk MP4/video import.
// All endpoints require admin session + CSRF (except the internal worker publish
// endpoint, which uses a shared server-side secret header).
const express = require('express');
const multer = require('multer');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const fs = require('fs');
const fsp = require('fs').promises;

const { IS_WORKERS } = require('../services/runtime');
const { getConfig, getSafeSummary, CONTENT_TYPES } = require('../services/bulk-import/config');
const { createQueue } = require('../services/bulk-import/queue');
const { createStorageProvider } = require('../services/bulk-import/storage');
const { createPublisher, applyPublish } = require('../services/bulk-import/publisher');
const { createStaging } = require('../services/bulk-import/staging');
const { createEventHub } = require('../services/bulk-import/sse');
const { parseManifest, detectDuplicates, summarize } = require('../services/bulk-import/manifest');
const { toCsv, redactSecrets, safeLog, assertPublicUrl, randomId } = require('../services/bulk-import/security');
const media = require('../services/bulk-import/media');
const db = require('../services/database');

const router = express.Router();
const jobRouter = express.Router();

const queue = createQueue();
const eventHub = createEventHub({ queue });
const storage = createStorageProvider();
const publisher = createPublisher({ mode: 'internal-api', db });
let _staging = null;
async function getStaging() {
  if (_staging) return _staging;
  const database = await queue.getDb();
  _staging = createStaging({ getDb: () => database });
  return _staging;
}

// ---- Security middleware ---------------------------------------------------

function isAdmin(req) {
  return req.session && req.session.user && req.session.user.role === 'admin';
}

function requireAdmin(req, res, next) {
  if (!isAdmin(req)) return res.status(401).json({ error: 'Admin authentication required' });
  next();
}

function ensureCsrfToken(req) {
  if (!req.session.bulkCsrfToken) req.session.bulkCsrfToken = crypto.randomBytes(24).toString('hex');
  return req.session.bulkCsrfToken;
}

function csrfGuard(req, res, next) {
  const token = ensureCsrfToken(req);
  const header = String(req.get('X-PrMovies-CSRF') || '');
  if (!header || header.length !== token.length || !crypto.timingSafeEqual(Buffer.from(header), Buffer.from(token))) {
    return res.status(403).json({ error: 'Invalid CSRF token' });
  }
  const origin = req.get('Origin') || req.get('Referer');
  if (origin) {
    try {
      const o = new URL(origin);
      const h = String(req.get('Host') || '');
      if (o.host && h && o.host !== h && o.hostname !== 'localhost') {
        return res.status(403).json({ error: 'Cross-origin request rejected' });
      }
    } catch (e) {
      return res.status(403).json({ error: 'Invalid Origin header' });
    }
  }
  next();
}

const rateBuckets = new Map();
function rateLimit(bucket, max, windowMs) {
  return (req, res, next) => {
    const key = `${bucket}:${req.sessionID || (req.ip || 'anon')}`;
    const now = Date.now();
    let b = rateBuckets.get(key);
    if (!b || now > b.resetAt) { b = { count: 0, resetAt: now + windowMs }; rateBuckets.set(key, b); }
    b.count++;
    if (b.count > max) return res.status(429).json({ error: 'Too many requests. Please wait before retrying.' });
    if (rateBuckets.size > 5000) {
      for (const [k, v] of rateBuckets) if (v.resetAt < now) rateBuckets.delete(k);
    }
    next();
  };
}

function asyncHandler(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

function hostingGuard(req, res, next) {
  if (IS_WORKERS) {
    return res.status(503).json({
      error: 'Bulk import worker requires a persistent Node host. Cloudflare Workers cannot hold long-running uploads or the MongoDB job queue.',
      code: 'HOSTING_BLOCKER_WORKERS'
    });
  }
  next();
}

function safeError(res, err, status = 400) {
  const message = redactSecrets(String(err.message || err));
  const code = err.code || 'ERROR';
  return res.status(status).json({ error: message, code });
}

// ---- Internal worker -> web app publish (D1 authoritative) -----------------

router.post('/internal/publish', express.json({ limit: '2mb' }), asyncHandler(async (req, res) => {
  const cfg = getConfig();
  const secret = String(req.get('X-Bulk-Worker-Secret') || '');
  const expected = cfg.BULK_WORKER_SECRET;
  if (!expected || expected.length < 16 || secret.length !== expected.length ||
      !crypto.timingSafeEqual(Buffer.from(secret), Buffer.from(expected))) {
    return res.status(401).json({ error: 'Unauthorized worker' });
  }
  try {
    const result = await applyPublish(req.body, db, {});
    return res.json(result);
  } catch (e) {
    return safeError(res, e, e.code === 'UNVERIFIED_MEDIA' ? 422 : 400);
  }
}));

// All remaining routes need admin session.
router.use(requireAdmin);

// Upload staging temp dir (bounded, cleaned immediately after GridFS write)
const stageUpload = multer({
  storage: multer.diskStorage({
    destination(req, file, cb) {
      const dir = path.join(getConfig().WORKER_TEMP_DIR, 'stage');
      fs.mkdir(dir, { recursive: true }, err => cb(err, dir));
    },
    filename(req, file, cb) { cb(null, `stage_${randomId('f')}`); }
  }),
  limits: { fileSize: getConfig().MAX_VIDEO_SIZE, files: 20, fields: 20 }
});

function cleanupUploadedFiles(files) {
  for (const f of files || []) fsp.unlink(f.path).catch(() => {});
}

async function collectExistingContext() {
  const [existingKeys, contentRows] = await Promise.all([
    queue.getExistingSourceKeys(),
    Promise.resolve(db.content.getAll()).catch(() => [])
  ]);
  return { existingKeys, contentRows };
}

function preparePreview(payload) {
  const parsed = parseManifest(payload, payload.defaults || payload.settings || {});
  const cfg = getConfig();
  if (parsed.entries.length > cfg.MAX_BATCH_SIZE) {
    throw Object.assign(new Error(`Manifest contains ${parsed.entries.length} entries; MAX_BATCH_SIZE is ${cfg.MAX_BATCH_SIZE}`), { code: 'BATCH_TOO_LARGE' });
  }
  return parsed;
}

// ---- Public config / validation preview -----------------------------------

router.get('/validate', asyncHandler(async (req, res) => {
  const csrfToken = ensureCsrfToken(req);
  const caps = await media.probeCapabilities();
  let storageInfo = { configured: storage.isConfigured(), supported: false };
  if (storage.isConfigured()) {
    try { storageInfo = { ...(await storage.inspectRepo()), configured: true }; }
    catch (e) { storageInfo = { configured: true, supported: false, error: redactSecrets(e.message) }; }
  }
  let workers = [];
  try { workers = await queue.listWorkers(); } catch (e) {}
  return res.json({
    csrfToken,
    config: { ...getSafeSummary(), ffprobeAvailable: caps.ffprobe, ffmpegAvailable: caps.ffmpeg },
    storage: storageInfo,
    workers: workers.map(w => ({ workerId: w.workerId, lastHeartbeatAt: w.lastHeartbeatAt, concurrency: w.concurrency, server: !!w.server })),
    limits: { maxBatchSize: getConfig().MAX_BATCH_SIZE, maxVideoSize: getConfig().MAX_VIDEO_SIZE }
  });
}));

router.post('/validate', rateLimit('validate', 30, 60000), hostingGuard, csrfGuard, asyncHandler(async (req, res) => {
  ensureCsrfToken(req);
  const { entries } = preparePreview(req.body || {});
  const ctx = await collectExistingContext();
  const policy = (req.body && req.body.duplicatePolicy) || 'skip';
  detectDuplicates(entries, ctx.existingKeys, ctx.contentRows, policy);
  const summary = summarize(entries);
  const preview = entries.slice(0, Math.min(200, entries.length)).map(e => ({
    rowNumber: e.rowNumber, sourceType: e.sourceType, sourceUrl: redactSecrets(e.sourceUrl),
    title: e.title, contentType: e.contentType, posterUrl: e.posterUrl,
    category: e.category, language: e.language, season: e.season, episode: e.episode,
    licenseReference: e.licenseReference, knownSize: e.knownSize,
    valid: e.valid, issues: e.issues, warnings: e.warnings, duplicate: e.duplicate
  }));
  return res.json({ summary, preview, truncated: entries.length > preview.length });
}));

router.post('/stage-files', rateLimit('stage', 10, 60000), hostingGuard, csrfGuard,
  stageUpload.array('files', 20), asyncHandler(async (req, res) => {
    const files = req.files || [];
    try {
      if (!files.length) return res.status(400).json({ error: 'No files uploaded' });
      const staging = await getStaging();
      const staged = [];
      for (const f of files) {
        const meta = await staging.stageFile({
          filePath: f.path,
          originalName: f.originalname,
          contentType: f.mimetype,
          licenseReference: req.body.licenseReference || '',
          title: req.body.title || '',
          posterUrl: req.body.posterUrl || ''
        });
        staged.push({ token: meta.token, originalName: meta.originalName, size: meta.size, magic: meta.magic });
      }
      return res.json({ staged, csrfToken: ensureCsrfToken(req) });
    } finally {
      cleanupUploadedFiles(files);
    }
  }));

// ---- Batch CRUD & controls -------------------------------------------------

router.post('/', rateLimit('create', 10, 60000), hostingGuard, csrfGuard, asyncHandler(async (req, res) => {
  ensureCsrfToken(req);
  const body = req.body || {};
  const { entries } = preparePreview(body);
  const ctx = await collectExistingContext();
  const policy = body.duplicatePolicy || (body.settings && body.settings.duplicatePolicy) || 'skip';
  detectDuplicates(entries, ctx.existingKeys, ctx.contentRows, policy);
  const legitimate = entries.filter(e => e.valid);
  if (legitimate.length === 0) {
    return res.status(422).json({ error: 'No valid authorized entries to import', summary: summarize(entries) });
  }
  const created = await queue.createBatch({
    batchName: body.batchName,
    createdBy: req.session.user && req.session.user.name || req.session.user && req.session.user.email || 'admin',
    entries: entries.map(e => ({ ...e, valid: true, issues: [] })),
    settings: body.settings || {},
    duplicatePolicy: policy
  });
  eventHub.broadcast({ type: 'batch_created', batchId: created.batch.batchId, stats: summarize(entries) }, { batchId: created.batch.batchId });
  return res.status(201).json({
    batch: created.batch,
    summary: summarize(entries),
    skippedDuplicates: created.skippedDuplicates
  });
}));

router.get('/', asyncHandler(async (req, res) => {
  const list = await queue.listBatches({ page: req.query.page, limit: req.query.limit, status: req.query.status });
  let workers = [];
  try { workers = await queue.listWorkers(); } catch (e) {}
  return res.json({
    ...list,
    csrfToken: ensureCsrfToken(req),
    config: getSafeSummary(),
    workers: workers.map(w => ({ workerId: w.workerId, lastHeartbeatAt: w.lastHeartbeatAt, concurrency: w.concurrency }))
  });
}));

router.get('/:batchId', asyncHandler(async (req, res) => {
  const batch = await queue.getBatch(req.params.batchId);
  if (!batch) return res.status(404).json({ error: 'Batch not found' });
  return res.json({ batch, csrfToken: ensureCsrfToken(req) });
}));

router.get('/:batchId/jobs', asyncHandler(async (req, res) => {
  const result = await queue.listJobs({
    batchId: req.params.batchId,
    status: req.query.status,
    contentType: req.query.contentType,
    search: req.query.search,
    page: req.query.page,
    limit: req.query.limit
  });
  return res.json(result);
}));

// Live event stream (SSE) + polling fallback (?poll=1)
router.get('/:batchId/events', asyncHandler(async (req, res) => {
  const opts = {
    batchId: req.params.batchId,
    jobId: req.query.jobId || '',
    after: Number(req.query.after) || 0
  };
  if (req.query.poll === '1') {
    const events = await queue.listEvents({ ...opts, limit: req.query.limit || 100 });
    const batch = await queue.getBatch(req.params.batchId);
    return res.json({ events, batch });
  }
  if (IS_WORKERS) return eventHub.attach(res, { ...opts, oneShotMs: 1500 });
  eventHub.attach(res, opts);
}));

router.post('/:batchId/pause', hostingGuard, csrfGuard, asyncHandler(async (req, res) => {
  const batch = await queue.setBatchStatus(req.params.batchId, 'paused', req.session.user?.name || 'admin');
  return res.json({ batch });
}));

router.post('/:batchId/resume', hostingGuard, csrfGuard, asyncHandler(async (req, res) => {
  const batch = await queue.setBatchStatus(req.params.batchId, 'resume', req.session.user?.name || 'admin');
  return res.json({ batch });
}));

router.post('/:batchId/cancel', hostingGuard, csrfGuard, asyncHandler(async (req, res) => {
  const batch = await queue.setBatchStatus(req.params.batchId, 'cancelled', req.session.user?.name || 'admin');
  return res.json({ batch });
}));

router.post('/:batchId/retry-failed', hostingGuard, csrfGuard, asyncHandler(async (req, res) => {
  const count = await queue.retryFailed(req.params.batchId, req.session.user?.name || 'admin');
  return res.json({ requeued: count });
}));

router.patch('/:batchId/settings', hostingGuard, csrfGuard, asyncHandler(async (req, res) => {
  const batch = await queue.updateBatchSettings(req.params.batchId, req.body || {}, req.session.user?.name || 'admin');
  return res.json({ batch });
}));

// CSV report: formula-injection safe via security.toCsv
async function buildReport(batchId) {
  const batch = await queue.getBatch(batchId);
  if (!batch) throw Object.assign(new Error('Batch not found'), { code: 'NOT_FOUND' });
  const allJobs = [];
  for (let page = 1; page <= 20; page++) {
    const r = await queue.listJobs({ batchId, page, limit: 200 });
    allJobs.push(...r.items);
    if (page >= r.pages) break;
  }
  const headers = [
    'row', 'job_id', 'title', 'content_type', 'status', 'stage', 'source_url',
    'license_reference', 'size_bytes', 'transferred_bytes', 'speed_bps', 'eta_seconds',
    'progress_mode', 'resolution', 'duration_sec', 'video_codec', 'audio_codec',
    'checksum', 'storage_path', 'playback_url', 'content_id', 'error_code', 'error_message',
    'retry_count', 'created_at', 'completed_at'
  ];
  const rows = allJobs.map((j, idx) => [
    idx + 1, j.jobId, j.title, j.contentType, j.status, j.stage, j.sourceUrl,
    j.licenseReference, j.sourceSize || 0, j.transferredBytes || 0, j.speedBps || 0,
    j.etaSeconds === null || j.etaSeconds === undefined ? '' : j.etaSeconds,
    j.progressMode || 'indeterminate',
    j.metadata?.resolution || '', j.metadata?.duration || '',
    j.metadata?.videoCodec || '', j.metadata?.audioCodec || '',
    j.checksum || '', j.storagePath || '', j.playbackUrl || '',
    j.contentId || '', j.errorCode || '', j.errorMessage || '',
    j.retryCount || 0, j.createdAt, j.completedAt || ''
  ]);
  return { csv: toCsv(headers, rows), batch, count: rows.length };
}

router.get('/:batchId/report', asyncHandler(async (req, res) => {
  try {
    const { csv, batch, count } = await buildReport(req.params.batchId);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="bulk-import-${String(batch.batchId).replace(/[^a-zA-Z0-9_-]/g, '')}.csv"`);
    return res.send(csv);
  } catch (e) { return safeError(res, e, 404); }
}));

// ---- Individual job controls ----------------------------------------------

jobRouter.use(requireAdmin);

jobRouter.post('/:jobId/retry', hostingGuard, csrfGuard, asyncHandler(async (req, res) => {
  try { return res.json({ job: await queue.adminJobAction(req.params.jobId, 'retry', req.session.user?.name || 'admin') }); }
  catch (e) { return safeError(res, e, 400); }
}));

jobRouter.post('/:jobId/cancel', hostingGuard, csrfGuard, asyncHandler(async (req, res) => {
  try { return res.json({ job: await queue.adminJobAction(req.params.jobId, 'cancel', req.session.user?.name || 'admin') }); }
  catch (e) { return safeError(res, e, 400); }
}));

jobRouter.post('/:jobId/skip', hostingGuard, csrfGuard, asyncHandler(async (req, res) => {
  try { return res.json({ job: await queue.adminJobAction(req.params.jobId, 'skip', req.session.user?.name || 'admin') }); }
  catch (e) { return safeError(res, e, 400); }
}));

jobRouter.post('/:jobId/move-top', hostingGuard, csrfGuard, asyncHandler(async (req, res) => {
  try { return res.json({ job: await queue.adminJobAction(req.params.jobId, 'move_top', req.session.user?.name || 'admin') }); }
  catch (e) { return safeError(res, e, 400); }
}));

jobRouter.patch('/:jobId/priority', hostingGuard, csrfGuard, asyncHandler(async (req, res) => {
  try { return res.json({ job: await queue.adminJobAction(req.params.jobId, 'priority', req.session.user?.name || 'admin', req.body?.priority) }); }
  catch (e) { return safeError(res, e, 400); }
}));

jobRouter.delete('/:jobId', hostingGuard, csrfGuard, asyncHandler(async (req, res) => {
  try { return res.json({ deleted: await queue.deleteJob(req.params.jobId, req.session.user?.name || 'admin') }); }
  catch (e) { return safeError(res, e, 400); }
}));

// Report by batchId under import-jobs prefix as well (for API compatibility)
jobRouter.get('/:batchId/report', asyncHandler(async (req, res) => {
  try {
    const { csv, batch } = await buildReport(req.params.batchId);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="bulk-import-${String(batch.batchId).replace(/[^a-zA-Z0-9_-]/g, '')}.csv"`);
    return res.send(csv);
  } catch (e) { return safeError(res, e, 404); }
}));

router.use((err, req, res, next) => {
  const status = err.code === 'BATCH_TOO_LARGE' || err.code === 'MANIFEST_TOO_LARGE' || err.code === 'CSV_MALFORMED' ? 413
    : err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
  return safeError(res, err, status);
});
jobRouter.use((err, req, res, next) => safeError(res, err, 400));

module.exports = { router, jobRouter, queue, eventHub, storage, publisher, ensureCsrfToken, hostingGuard };
