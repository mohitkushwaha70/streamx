// Bulk Upload to Hugging Face — Cloudflare Workers Free plan compatible API.
// All endpoints require admin session + CSRF. Uses D1 for job persistence.
// No persistent background worker — jobs processed one at a time via /process-next.
const express = require('express');
const crypto = require('crypto');
const { IS_WORKERS } = require('../services/runtime');
const bhf = require('../services/bulk-hf');
const db = require('../services/database');

const router = express.Router();

function isAdmin(req) {
  return req.session && req.session.user && req.session.user.role === 'admin';
}
function requireAdmin(req, res, next) {
  if (!isAdmin(req)) return res.status(401).json({ error: 'Admin authentication required' });
  next();
}
function ensureCsrfToken(req) {
  if (!req.session.bulkHfCsrfToken) req.session.bulkHfCsrfToken = crypto.randomBytes(24).toString('hex');
  return req.session.bulkHfCsrfToken;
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
    next();
  };
}
function asyncHandler(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}
function safeError(res, err, status = 400) {
  const message = String(err.message || err);
  const code = err.code || 'ERROR';
  return res.status(status).json({ error: message, code });
}

// ---- Config (no secrets) ----
router.get('/config', requireAdmin, asyncHandler(async (req, res) => {
  const cfg = bhf.getHfConfig();
  return res.json({
    csrfToken: ensureCsrfToken(req),
    hfConfigured: bhf.isHfConfigured(),
    hfRepoType: cfg.repoType,
    hfRepoId: cfg.repoId ? cfg.repoId : null,
    hfRevision: cfg.revision,
    maxBatchSize: cfg.maxBatchSize,
    maxVideoSize: cfg.maxVideoSize,
    maxVideoSizeMB: Math.round(cfg.maxVideoSize / 1048576),
    workers: IS_WORKERS,
    freePlanLimits: IS_WORKERS ? {
      cpuTimeMs: 10,
      memoryMB: 128,
      warning: 'Cloudflare Workers Free plan: 10ms CPU time per request, 128MB memory. Large files may timeout. Keep MAX_VIDEO_SIZE small (recommended <= 5MB for Free plan). Jobs use on-demand processing; background queue requires Cloudflare Queues + Scheduled Triggers (not configured).'
    } : null,
  });
}));

// ---- Submit batch ----
router.post('/upload', rateLimit('upload', 10, 60000), requireAdmin, csrfGuard, asyncHandler(async (req, res) => {
  ensureCsrfToken(req);
  const cfg = bhf.getHfConfig();
  const body = req.body || {};
  const rawUrls = body.urls || '';
  const defaultType = body.contentType || 'movie';
  const defaultPoster = body.posterUrl || '';
  const defaultMaxRetries = parseInt(body.maxRetries || '3', 10);

  // Parse URLs: one per line, trim, skip empty
  const lines = String(rawUrls).split(/\r?\n/).map(l => l.trim()).filter(l => l.length > 0);
  if (lines.length === 0) return res.status(400).json({ error: 'No URLs provided' });
  if (lines.length > cfg.maxBatchSize) {
    return res.status(413).json({ error: `Too many URLs: ${lines.length}. Max ${cfg.maxBatchSize} per batch.` });
  }

  // Validate each URL (SSRF check, public URL)
  const entries = [];
  for (let i = 0; i < lines.length; i++) {
    const url = lines[i];
    let valid = true;
    let issues = [];
    let code = null;
    try {
      await bhf.assertPublicUrl(url);
    } catch (e) {
      valid = false;
      issues.push(e.message);
      code = e.code;
    }
    entries.push({
      rowNumber: i + 1,
      sourceUrl: url,
      title: body.titles && body.titles[i] ? String(body.titles[i]).trim() : '',
      contentType: body.contentTypes && body.contentTypes[i] ? String(body.contentTypes[i]) : defaultType,
      posterUrl: body.posters && body.posters[i] ? String(body.posters[i]).trim() : defaultPoster,
      valid, issues, code,
      maxRetries: defaultMaxRetries,
    });
  }

  const result = await bhf.createBatch(body.batchName || 'Bulk HF Upload ' + new Date().toLocaleDateString(), entries, req.session.user && (req.session.user.name || req.session.user.email || 'admin'));

  // Broadcast batch creation via SSE if available (best effort)
  try {
    const changeEmitter = require('../data/sample').changeEmitter;
    if (changeEmitter && typeof changeEmitter.emit === 'function') changeEmitter.emit('change', { type: 'movie' });
  } catch (e) {}

  return res.status(201).json({
    batch: { batchId: result.batchId, batchName: result.batchName, status: 'queued', totalJobs: result.totalJobs, createdAt: result.createdAt },
    summary: { total: entries.length, valid: entries.filter(e => e.valid).length, invalid: entries.filter(e => !e.valid).length },
    entries: entries.map(e => ({ rowNumber: e.rowNumber, sourceUrl: e.sourceUrl, valid: e.valid, issues: e.issues, code: e.code })),
  });
}));

// ---- List batches ----
router.get('/batches', requireAdmin, asyncHandler(async (req, res) => {
  const result = await bhf.listBatches({
    page: req.query.page ? parseInt(req.query.page, 10) : 1,
    limit: req.query.limit ? parseInt(req.query.limit, 10) : 50,
    status: req.query.status || undefined,
  });
  result.csrfToken = ensureCsrfToken(req);
  return res.json(result);
}));

// ---- Get batch ----
router.get('/batches/:batchId', requireAdmin, asyncHandler(async (req, res) => {
  const batch = await bhf.getBatch(req.params.batchId);
  if (!batch) return res.status(404).json({ error: 'Batch not found' });
  batch.csrfToken = ensureCsrfToken(req);
  return res.json({ batch });
}));

// ---- List jobs ----
router.get('/jobs', requireAdmin, asyncHandler(async (req, res) => {
  if (!req.query.batchId) return res.status(400).json({ error: 'batchId required' });
  const result = await bhf.listJobs({
    batchId: req.query.batchId,
    status: req.query.status || undefined,
    page: req.query.page ? parseInt(req.query.page, 10) : 1,
    limit: req.query.limit ? parseInt(req.query.limit, 10) : 50,
    search: req.query.search || undefined,
  });
  return res.json(result);
}));

// ---- Process next job (one at a time) ----
router.post('/process-next', requireAdmin, csrfGuard, asyncHandler(async (req, res) => {
  const result = await bhf.processNextJob();
  if (!result) return res.json({ message: 'No queued jobs', processed: false });
  return res.json({ processed: true, ...result });
}));

// ---- Retry job ----
router.post('/jobs/:jobId/retry', requireAdmin, csrfGuard, asyncHandler(async (req, res) => {
  const job = await bhf.retryJob(req.params.jobId);
  return res.json({ job });
}));

// ---- Cancel job ----
router.post('/jobs/:jobId/cancel', requireAdmin, csrfGuard, asyncHandler(async (req, res) => {
  const job = await bhf.cancelJob(req.params.jobId);
  return res.json({ job });
}));

// ---- Pause batch ----
router.post('/batches/:batchId/pause', requireAdmin, csrfGuard, asyncHandler(async (req, res) => {
  const batch = await bhf.pauseBatch(req.params.batchId);
  return res.json({ batch });
}));

// ---- Resume batch ----
router.post('/batches/:batchId/resume', requireAdmin, csrfGuard, asyncHandler(async (req, res) => {
  const batch = await bhf.resumeBatch(req.params.batchId);
  return res.json({ batch });
}));

// ---- Cancel batch ----
router.post('/batches/:batchId/cancel', requireAdmin, csrfGuard, asyncHandler(async (req, res) => {
  const batch = await bhf.cancelBatch(req.params.batchId);
  return res.json({ batch });
}));

// ---- Clear completed/failed/cancelled ----
router.post('/batches/:batchId/clear-completed', requireAdmin, csrfGuard, asyncHandler(async (req, res) => {
  const batch = await bhf.clearCompleted(req.params.batchId);
  return res.json({ batch });
}));

// ---- Recover stale/abandoned processing jobs ----
router.post('/recover-stale', requireAdmin, csrfGuard, asyncHandler(async (req, res) => {
  const recovered = await bhf.recoverStaleJobs();
  return res.json({ recovered: recovered.length, recoveredJobIds: recovered });
}));

router.use((err, req, res, next) => {
  return safeError(res, err, err.status || 400);
});

module.exports = { router };
