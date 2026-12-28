// Bulk Hugging Face upload service — Cloudflare Workers Free plan compatible.
// Uses D1 for job persistence, fetch for all network operations.
// No persistent background worker (not available on Workers Free plan).
// Jobs are processed one at a time via on-demand triggers (ctx.waitUntil or polling).
// No FFmpeg/FFprobe — metadata derived from filename/URL only.
// Honest about Free plan limits: 10ms CPU time per request, large files may timeout.

const db = require('./database');

function getD1() {
  try {
    const d1 = globalThis.__prmoviesEnv && globalThis.__prmoviesEnv.DB;
    if (d1 && typeof d1.prepare === 'function') return d1;
    const envBridge = require('./env-bridge.cjs');
    const d2 = envBridge.DB;
    if (d2 && typeof d2.prepare === 'function') return d2;
  } catch (e) {}
  return null;
}

async function ensureD1Tables(d1) {
  await d1.prepare(
    "CREATE TABLE IF NOT EXISTS app_bulk_hf_batches (" +
    "id INTEGER PRIMARY KEY, " +
    "batch_id TEXT UNIQUE NOT NULL, " +
    "batch_name TEXT, " +
    "status TEXT DEFAULT 'queued', " +
    "created_by TEXT, " +
    "created_at TEXT, " +
    "updated_at TEXT, " +
    "total_jobs INTEGER DEFAULT 0, " +
    "pending_jobs INTEGER DEFAULT 0, " +
    "uploading_jobs INTEGER DEFAULT 0, " +
    "completed_jobs INTEGER DEFAULT 0, " +
    "failed_jobs INTEGER DEFAULT 0)"
  ).run();
  await d1.prepare(
    "CREATE TABLE IF NOT EXISTS app_bulk_hf_jobs (" +
    "id INTEGER PRIMARY KEY, " +
    "batch_id TEXT NOT NULL, " +
    "job_id TEXT UNIQUE NOT NULL, " +
    "source_url TEXT NOT NULL, " +
    "title TEXT, " +
    "content_type TEXT DEFAULT 'movie', " +
    "poster_url TEXT, " +
    "status TEXT DEFAULT 'queued', " +
    "progress INTEGER DEFAULT 0, " +
    "stage TEXT DEFAULT 'pending', " +
    "file_size INTEGER, " +
    "hf_url TEXT, " +
    "checksum TEXT, " +
    "error_code TEXT, " +
    "error_message TEXT, " +
    "retry_count INTEGER DEFAULT 0, " +
    "max_retries INTEGER DEFAULT 3, " +
    "lease_owner TEXT, " +
    "lease_expires_at TEXT, " +
    "processing_started_at TEXT, " +
    "created_at TEXT, " +
    "updated_at TEXT)"
  ).run();
  await d1.prepare("CREATE INDEX IF NOT EXISTS idx_bulk_hf_jobs_batch ON app_bulk_hf_jobs(batch_id, status)").run();
  await d1.prepare("CREATE INDEX IF NOT EXISTS idx_bulk_hf_jobs_status ON app_bulk_hf_jobs(status)").run();
  await d1.prepare("CREATE INDEX IF NOT EXISTS idx_bulk_hf_jobs_lease ON app_bulk_hf_jobs(lease_expires_at, status)").run();
}

function nowISO() { return new Date().toISOString(); }
function genId() { return require('crypto').randomBytes(8).toString('hex'); }

function getHfConfig() {
  const envBridge = require('./env-bridge.cjs');
  const get = (name, fb = '') => {
    const v = envBridge[name] !== undefined ? envBridge[name] : process.env[name];
    return v === undefined || v === null ? fb : String(v);
  };
  return {
    endpoint: (get('HF_ENDPOINT', 'https://huggingface.co') || 'https://huggingface.co').replace(/\/+$/, ''),
    token: get('HF_TOKEN', ''),
    repoId: get('HF_REPO_ID', ''),
    repoType: (get('HF_REPO_TYPE', 'dataset') || 'dataset').toLowerCase(),
    revision: get('HF_REVISION', 'main'),
    maxVideoSize: parseInt(get('MAX_VIDEO_SIZE', '52428800'), 10) || 52428800, // 50MB default for Workers
    maxBatchSize: parseInt(get('MAX_BATCH_SIZE', '500'), 10) || 500,
  };
}

function isHfConfigured() {
  const c = getHfConfig();
  return Boolean(c.token && c.repoId);
}

function prefixFor(repoType) {
  return repoType === 'dataset' ? 'datasets/' : repoType === 'space' ? 'spaces/' : '';
}
function encodePath(p) { return String(p).split('/').map(encodeURIComponent).join('/'); }
function playbackUrl(c, storagePath) {
  if (!c.repoId) return '';
  return `${c.endpoint}/${prefixFor(c.repoType)}${c.repoId}/resolve/${encodeURIComponent(c.revision)}/${encodePath(storagePath)}`;
}

function authHeaders(token, extra = {}) {
  return { Authorization: 'Bearer ' + token, 'User-Agent': 'PrMovies-BulkUpload/1.0', ...extra };
}

// Validate that a URL is a public http(s) URL (SSRF protection)
async function assertPublicUrl(url) {
  let u;
  try { u = new URL(url); } catch (e) { throw Object.assign(new Error('Invalid URL'), { code: 'INVALID_URL' }); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw Object.assign(new Error('Only http/https URLs allowed'), { code: 'INVALID_URL' });
  const host = u.hostname.toLowerCase();
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.startsWith('10.') ||
      host.startsWith('172.16.') || host.startsWith('172.17.') || host.startsWith('172.18.') ||
      host.startsWith('172.19.') || host.startsWith('172.20.') || host.startsWith('172.21.') ||
      host.startsWith('172.22.') || host.startsWith('172.23.') || host.startsWith('172.24.') ||
      host.startsWith('172.25.') || host.startsWith('172.26.') || host.startsWith('172.27.') ||
      host.startsWith('172.28.') || host.startsWith('172.29.') || host.startsWith('172.30.') ||
      host.startsWith('172.31.') || host.startsWith('192.168.') || host === '0.0.0.0' ||
      host.endsWith('.local') || host.startsWith('169.254.')) {
    throw Object.assign(new Error('Private/local network addresses are blocked'), { code: 'SSRF_BLOCKED' });
  }
  return u;
}

// Sanitize a filename for storage path
function safeFileName(name) {
  return String(name || 'video')
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/_{2,}/g, '_')
    .slice(0, 150);
}

// Derive a title from filename or URL
function deriveTitle(url, fallback) {
  try {
    const u = new URL(url);
    const parts = u.pathname.split('/').filter(Boolean);
    const file = parts[parts.length - 1] || '';
    const name = file.replace(/\.(mp4|mkv|webm|mov|avi)(\?.*)?$/i, '').replace(/[_-]+/g, ' ').trim();
    return name || fallback || 'Untitled Video';
  } catch (e) { return fallback || 'Untitled Video'; }
}

// Compute SHA256 of a Buffer (Node crypto, available on Workers via cloudflare:node)
function sha256Buffer(buf) {
  return require('crypto').createHash('sha256').update(buf).digest('hex');
}

// Download a URL to a Buffer with SSRF validation and size limit
async function downloadToBuffer(sourceUrl, maxBytes, signal) {
  const url = await assertPublicUrl(sourceUrl);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 120000);
  if (signal) signal.addEventListener('abort', () => controller.abort(), { once: true });
  try {
    // HEAD request first to check Content-Length before downloading (saves CPU on Free plan)
    const headRes = await fetch(url.toString(), { method: 'HEAD', redirect: 'follow', signal: controller.signal });
    const contentLength = headRes.headers.get('content-length');
    if (contentLength && Number(contentLength) > maxBytes) {
      throw Object.assign(new Error('File exceeds MAX_VIDEO_SIZE (' + Math.round(maxBytes / 1048576) + ' MB)'), { code: 'VIDEO_TOO_LARGE' });
    }

    const res = await fetch(url.toString(), { method: 'GET', redirect: 'follow', signal: controller.signal });
    if (!res.ok) throw Object.assign(new Error('Source returned HTTP ' + res.status), { code: 'SOURCE_HTTP_ERROR' });
    const ct = res.headers.get('content-type') || '';
    const chunks = [];
    let total = 0;
    const reader = res.body.getReader();
    while (true) {
      if (signal && signal.aborted) throw new Error('ABORTED');
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.length;
      if (total > maxBytes) throw Object.assign(new Error('File exceeds MAX_VIDEO_SIZE (' + Math.round(maxBytes / 1048576) + ' MB)'), { code: 'VIDEO_TOO_LARGE' });
    }
    clearTimeout(timeout);
    return { buffer: Buffer.concat(chunks), size: total, contentType: ct };
  } finally {
    clearTimeout(timeout);
  }
}

// HF preupload → get LFS upload info
async function hfPreupload(c, destinationPath, size) {
  const url = `${c.endpoint}/api/${c.repoType}s/${c.repoId}/preupload/${encodeURIComponent(c.revision)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { ...authHeaders(c.token), 'Content-Type': 'application/json' },
    body: JSON.stringify({ files: [{ path: destinationPath, size }], supportsXetUploadMode: true }),
  });
  if (!res.ok) {
    const text = (await res.text()).slice(0, 300);
    if (res.status === 401 || res.status === 403) throw Object.assign(new Error('HF auth/permission failed: ' + text), { code: 'AUTH_PERMISSION' });
    if (res.status === 429) throw Object.assign(new Error('HF rate limited: ' + text), { code: 'RATE_LIMIT' });
    if (res.status === 413 || res.status === 507 || /quota/i.test(text)) throw Object.assign(new Error('HF storage quota exceeded: ' + text), { code: 'STORAGE_QUOTA' });
    throw Object.assign(new Error('HF preupload HTTP ' + res.status + ': ' + text), { code: 'UPLOAD_FAILED' });
  }
  const json = await res.json();
  const files = Array.isArray(json.files) ? json.files : [];
  const info = files.find(f => f.path === destinationPath);
  if (!info) throw Object.assign(new Error('HF preupload missing destination'), { code: 'UPLOAD_FAILED' });
  if (info.shouldIgnore) throw Object.assign(new Error('Path ignored by .gitignore'), { code: 'FILE_IGNORED' });
  if (info.uploadMode === 'xet') throw Object.assign(new Error('Xet upload requires official hf_xet client'), { code: 'XET_REQUIRES_OFFICIAL_CLIENT' });
  return info;
}

// HF LFS batch → get upload URL
async function hfLfsBatch(c, oid, size) {
  const url = `${c.endpoint}/${prefixFor(c.repoType)}${c.repoId}.git/info/lfs/objects/batch`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { ...authHeaders(c.token), Accept: 'application/vnd.git-lfs+json', 'Content-Type': 'application/vnd.git-lfs+json' },
    body: JSON.stringify({ operation: 'upload', transfers: ['basic'], objects: [{ oid, size }], hash_algo: 'sha256', ref: { name: c.revision } }),
  });
  if (!res.ok) {
    const text = (await res.text()).slice(0, 300);
    throw Object.assign(new Error('HF LFS batch HTTP ' + res.status + ': ' + text), { code: 'UPLOAD_FAILED' });
  }
  const json = await res.json();
  const obj = Array.isArray(json.objects) ? json.objects[0] : null;
  if (!obj || !obj.actions || !obj.actions.upload) {
    return { uploadSkipped: true }; // already present
  }
  return { uploadSkipped: false, upload: obj.actions.upload, verify: obj.actions.verify };
}

// HF commit (NDJSON)
async function hfCommit(c, destinationPath, oid, size, mode) {
  const lines = [
    { key: 'header', value: { summary: 'Bulk upload video: ' + destinationPath } },
    mode === 'lfs' ? { key: 'lfsFile', value: { path: destinationPath, algo: 'sha256', oid, size } }
                    : { key: 'file', value: { path: destinationPath, encoding: 'base64', content: '' } },
  ];
  // For regular mode, base64 content is set by caller; for LFS it's not needed in commit
  const ndjson = lines.map(l => JSON.stringify(l)).join('\n') + '\n';
  const url = `${c.endpoint}/api/${c.repoType}s/${c.repoId}/commit/${encodeURIComponent(c.revision)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { ...authHeaders(c.token), 'Content-Type': 'application/x-ndjson' },
    body: ndjson,
  });
  if (!res.ok) {
    const text = (await res.text()).slice(0, 300);
    throw Object.assign(new Error('HF commit HTTP ' + res.status + ': ' + text), { code: 'UPLOAD_FAILED' });
  }
  const json = await res.json();
  return { commitOid: json.commitOid || '', commitUrl: json.commitUrl || '' };
}

// Verify uploaded file exists on HF (HEAD + range check)
async function hfVerify(c, storagePath, expectedSize, signal) {
  const url = playbackUrl(c, storagePath);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30000);
  if (signal) signal.addEventListener('abort', () => controller.abort(), { once: true });
  try {
    const res = await fetch(url, { method: 'HEAD', redirect: 'follow', signal: controller.signal });
    const ok = res.ok || res.status === 200 || res.status === 206;
    const size = Number(res.headers.get('content-length') || 0);
    const acceptsRange = String(res.headers.get('accept-ranges') || '') === 'bytes' || res.status === 206;
    clearTimeout(timeout);
    return { ok, status: res.status, size, acceptsRange, url };
  } catch (e) {
    clearTimeout(timeout);
    if (signal && signal.aborted) throw new Error('ABORTED');
    throw Object.assign(new Error('HF verification failed: ' + e.message), { code: 'VERIFY_FAILED' });
  }
}

// Create a batch of jobs in D1
async function createBatch(batchName, entries, createdBy) {
  const d1 = getD1();
  if (!d1) throw Object.assign(new Error('D1 binding unavailable'), { code: 'STORAGE_UNCONFIGURED' });
  await ensureD1Tables(d1);
  const batchId = 'bhf_' + genId();
  const createdAt = nowISO();
  const validEntries = entries.filter(e => e.valid);
  await d1.prepare(
    "INSERT INTO app_bulk_hf_batches (batch_id, batch_name, status, created_by, created_at, updated_at, total_jobs, pending_jobs) VALUES (?1,?2,'queued',?3,?4,?4,?5,?5)"
  ).bind(batchId, batchName || 'Bulk Upload', createdBy, createdAt, validEntries.length).run();
  const stmts = [];
  for (const e of validEntries) {
    const jobId = 'jhf_' + genId();
    const storagePath = `prmovies/movies/${safeFileName(e.title || deriveTitle(e.sourceUrl, 'video'))}-${jobId}.mp4`;
    stmts.push(d1.prepare(
      "INSERT INTO app_bulk_hf_jobs (batch_id, job_id, source_url, title, content_type, poster_url, status, stage, progress, created_at, updated_at, max_retries, lease_owner, lease_expires_at, processing_started_at) VALUES (?1,?2,?3,?4,?5,?6,'queued','pending',0,?7,?7,?8,NULL,NULL,NULL)"
    ).bind(batchId, jobId, e.sourceUrl, e.title || deriveTitle(e.sourceUrl, 'Video'), e.contentType || 'movie', e.posterUrl || '', createdAt, e.maxRetries || 3));
  }
  if (stmts.length) await d1.batch(stmts);
  return { batchId, batchName, totalJobs: validEntries.length, createdAt };
}

// List batches
async function listBatches({ page = 1, limit = 50, status } = {}) {
  const d1 = getD1();
  if (!d1) return { items: [], total: 0, page, pages: 0 };
  await ensureD1Tables(d1);
  let where = '';
  const params = [];
  if (status) { where = 'WHERE status = ?' + (params.length + 1); params.push(status); }
  const countRes = await d1.prepare(`SELECT COUNT(*) AS n FROM app_bulk_hf_batches ${where}`).bind(...params).all();
  const total = Number((countRes.results && countRes.results[0] && countRes.results[0].n) || 0);
  const pages = Math.ceil(total / limit) || 1;
  const off = (page - 1) * limit;
  const rows = await d1.prepare(
    `SELECT * FROM app_bulk_hf_batches ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`
  ).bind(...params, limit, off).all();
  return { items: (rows.results || []).map(r => ({ ...r })), total, page, pages };
}

// Get batch by ID
async function getBatch(batchId) {
  const d1 = getD1();
  if (!d1) return null;
  await ensureD1Tables(d1);
  const row = await d1.prepare("SELECT * FROM app_bulk_hf_batches WHERE batch_id = ?1").bind(batchId).all();
  return row.results && row.results[0] || null;
}

// List jobs for a batch
async function listJobs({ batchId, status, page = 1, limit = 50, search } = {}) {
  const d1 = getD1();
  if (!d1) return { items: [], total: 0, page, pages: 0 };
  await ensureD1Tables(d1);
  let where = 'WHERE batch_id = ?' + (1);
  const params = [batchId];
  let pIdx = 2;
  if (status) { where += ` AND status = ?${pIdx}`; params.push(status); pIdx++; }
  if (search) { where += ` AND (title LIKE ?${pIdx} OR source_url LIKE ?${pIdx})`; params.push('%' + search + '%', '%' + search + '%'); pIdx += 2; }
  const countRes = await d1.prepare(`SELECT COUNT(*) AS n FROM app_bulk_hf_jobs ${where}`).bind(...params).all();
  const total = Number((countRes.results && countRes.results[0] && countRes.results[0].n) || 0);
  const pages = Math.ceil(total / limit) || 1;
  const off = (page - 1) * limit;
  const rows = await d1.prepare(
    `SELECT * FROM app_bulk_hf_jobs ${where} ORDER BY created_at ASC LIMIT ? OFFSET ?`
  ).bind(...params, limit, off).all();
  return { items: (rows.results || []).map(r => ({ ...r })), total, page, pages };
}

// Get a single job
async function getJob(jobId) {
  const d1 = getD1();
  if (!d1) return null;
  await ensureD1Tables(d1);
  const row = await d1.prepare("SELECT * FROM app_bulk_hf_jobs WHERE job_id = ?1").bind(jobId).all();
  return row.results && row.results[0] || null;
}

// Update job status/fields
async function updateJob(jobId, patch) {
  const d1 = getD1();
  if (!d1) throw Object.assign(new Error('D1 unavailable'), { code: 'STORAGE_UNCONFIGURED' });
  const fields = [];
  const values = [];
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    fields.push(k + ' = ?' + (fields.length + 1));
    values.push(v);
  }
  if (!fields.length) return getJob(jobId);
  fields.push('updated_at = ?' + (fields.length + 1));
  values.push(nowISO());
  values.push(jobId);
  await d1.prepare(`UPDATE app_bulk_hf_jobs SET ${fields.join(', ')} WHERE job_id = ?${fields.length}`).bind(...values).run();
  return getJob(jobId);
}

// Process one queued job: download → HF upload → verify → add to D1 content
async function processNextJob(workerId = 'worker-1') {
  const d1 = getD1();
  if (!d1) throw Object.assign(new Error('D1 binding unavailable'), { code: 'STORAGE_UNCONFIGURED' });
  await ensureD1Tables(d1);
  const cfg = getHfConfig();
  if (!isHfConfigured()) throw Object.assign(new Error('Hugging Face not configured (HF_TOKEN, HF_REPO_ID)'), { code: 'STORAGE_UNCONFIGURED' });

  // Recover any abandoned processing jobs from other workers before claiming
  await recoverStaleJobs(workerId);

  // Claim one queued job with an exclusive processing lease
  const job = await claimNextJob(workerId);
  if (!job) return null; // no jobs to process

  const update = (patch) => updateJob(job.jobId, patch);

  try {
    // --- DOWNLOAD ---
    await update({ status: 'processing', stage: 'downloading', progress: 0 });
    await renewLease(job.jobId, workerId);
    const downloaded = await downloadToBuffer(job.sourceUrl, cfg.maxVideoSize);
    const buffer = downloaded.buffer;
    const size = downloaded.size;
    const sha256 = sha256Buffer(buffer);
    await update({ status: 'processing', stage: 'uploading', progress: 10, file_size: size, checksum: sha256 });

    // --- HF UPLOAD ---
    const storagePath = `prmovies/movies/${safeFileName(job.title || deriveTitle(job.sourceUrl, 'video'))}-${job.jobId}.mp4`;
    const pre = await hfPreupload(cfg, storagePath, size);
    if (pre.uploadMode === 'lfs' && !pre.shouldIgnore) {
      await renewLease(job.jobId, workerId);
      const lfs = await hfLfsBatch(cfg, sha256, size);
      if (!lfs.uploadSkipped && lfs.upload) {
        const upUrl = lfs.upload.href;
        const upHeaders = { ...(lfs.upload.header || {}) };
        await fetch(upUrl, {
          method: 'PUT',
          headers: { ...authHeaders(cfg.token), ...upHeaders, 'Content-Length': String(size) },
          body: buffer,
        });
      }
      if (lfs.verify && lfs.verify.href) {
        await renewLease(job.jobId, workerId);
        await fetch(lfs.verify.href, {
          method: 'POST',
          headers: { ...authHeaders(cfg.token), 'Content-Type': 'application/vnd.git-lfs+json' },
          body: JSON.stringify({ oid: sha256, size }),
        });
      }
    } else if (pre.uploadMode === 'xet') {
      throw Object.assign(new Error('Repository requires Xet V2 upload mode, which needs the official hf_xet client. Node adapter will not fake Xet uploads.'), { code: 'XET_REQUIRES_OFFICIAL_CLIENT' });
    }
    await update({ status: 'processing', stage: 'committing', progress: 80 });

    const commit = await hfCommit(cfg, storagePath, sha256, size, 'lfs');
    const hfUrl = playbackUrl(cfg, storagePath);

    // --- VERIFY ---
    await update({ status: 'processing', stage: 'verifying', progress: 90 });
    await renewLease(job.jobId, workerId);
    const verification = await hfVerify(cfg, storagePath, size);
    if (!verification.ok || verification.size !== size) {
      throw Object.assign(new Error('HF verification failed: file not found or size mismatch'), { code: 'VERIFY_FAILED' });
    }

    // --- PUBLISH to D1 content catalog ---
    await update({ status: 'processing', stage: 'publishing', progress: 95 });
    const contentId = await db.content.create({
      title: job.title || deriveTitle(job.sourceUrl, 'Video'),
      type: job.contentType || 'movie',
      genre: '',
      year: 0,
      rating: 0,
      poster: job.posterUrl || '',
      backdrop: '',
      description: '',
      video_url: hfUrl,
      video_type: 'mp4',
      language: 'en',
      duration: '',
      created_at: nowISO(),
      updated_at: nowISO(),
    });

    await update({
      status: 'completed',
      stage: 'completed',
      progress: 100,
      hf_url: hfUrl,
      storage_path: storagePath,
    });

    // Release lease on successful completion
    await releaseLease(job.jobId, workerId);

    // Update batch counters
    await updateBatchCounters(d1, job.batchId);
    return { jobId: job.jobId, status: 'completed', contentId, hfUrl };
  } catch (err) {
    // Release lease on failure so stale recovery doesn't conflict
    await releaseLease(job.jobId, workerId).catch(() => {});

    const retryCount = Number(job.retry_count || 0) + 1;
    const maxRetries = Number(job.max_retries || 3);
    const code = err.code || 'ERROR';
    const retryable = code !== 'AUTH_PERMISSION' && code !== 'STORAGE_QUOTA' && code !== 'REPO_NOT_FOUND' && code !== 'FILE_IGNORED' && code !== 'XET_REQUIRES_OFFICIAL_CLIENT' && code !== 'VIDEO_TOO_LARGE' && code !== 'INVALID_URL' && code !== 'SSRF_BLOCKED';
    if (retryable && retryCount <= maxRetries) {
      await update({
        status: 'queued',
        stage: 'pending',
        progress: 0,
        retry_count: retryCount,
        error_code: code,
        error_message: err.message.slice(0, 500),
      });
      await updateBatchCounters(d1, job.batchId);
      return { jobId: job.jobId, status: 'retry_queued', retryCount, error: err.message.slice(0, 200) };
    }
    await update({
      status: 'failed',
      stage: 'failed',
      progress: 0,
      error_code: code,
      error_message: err.message.slice(0, 500),
    });
    await updateBatchCounters(d1, job.batchId);
    return { jobId: job.jobId, status: 'failed', error: err.message.slice(0, 200), code };
  }
}

// Recompute batch counters from jobs
async function updateBatchCounters(d1, batchId) {
  const rows = await d1.prepare("SELECT status, COUNT(*) AS n FROM app_bulk_hf_jobs WHERE batch_id = ?1 GROUP BY status").bind(batchId).all();
  const counts = { queued: 0, processing: 0, uploading: 0, verifying: 0, publishing: 0, completed: 0, failed: 0, cancelled: 0, paused: 0 };
  for (const r of (rows.results || [])) { counts[r.status] = Number(r.n); }
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  let status = 'queued';
  if (counts.failed === total) status = 'failed';
  else if (counts.completed === total) status = 'completed';
  else if (counts.processing > 0 || counts.uploading > 0 || counts.verifying > 0 || counts.publishing > 0) status = 'running';
  else if (counts.queued > 0) status = 'queued';
  await d1.prepare(
    "UPDATE app_bulk_hf_batches SET status = ?1, pending_jobs = ?2, uploading_jobs = ?3, completed_jobs = ?4, failed_jobs = ?5, updated_at = ?6 WHERE batch_id = ?7"
  ).bind(status, counts.queued, counts.uploading, counts.completed, counts.failed, nowISO(), batchId).run();
}

// MAX_LEASE_MS: how long a job can stay in 'processing' before being considered stale
const MAX_LEASE_MS = 300000; // 5 minutes

// Claim one queued job with an exclusive processing lease
async function claimNextJob(workerId = 'worker-1') {
  const d1 = getD1();
  if (!d1) throw Object.assign(new Error('D1 binding unavailable'), { code: 'STORAGE_UNCONFIGURED' });
  await ensureD1Tables(d1);
  const now = nowISO();
  const expires = new Date(Date.now() + MAX_LEASE_MS).toISOString();
  const claim = await d1.prepare(
    "UPDATE app_bulk_hf_jobs SET status = 'processing', stage = 'downloading', progress = 0, " +
    "lease_owner = ?1, lease_expires_at = ?2, processing_started_at = ?3, updated_at = ?3 " +
    "WHERE job_id = (SELECT job_id FROM app_bulk_hf_jobs WHERE status = 'queued' " +
    "ORDER BY created_at ASC LIMIT 1) RETURNING *"
  ).bind(workerId, expires, now).all();
  const job = claim.results && claim.results[0];
  return job || null;
}

// Renew the processing lease for a job (prevents stale recovery while actively working)
async function renewLease(jobId, workerId) {
  const d1 = getD1();
  if (!d1) return false;
  const now = nowISO();
  const expires = new Date(Date.now() + MAX_LEASE_MS).toISOString();
  const res = await d1.prepare(
    "UPDATE app_bulk_hf_jobs SET lease_owner = ?1, lease_expires_at = ?2, updated_at = ?3 " +
    "WHERE job_id = ?4 AND lease_owner = ?1 AND status = 'processing'"
  ).bind(workerId, expires, now, jobId).run();
  return !!(res && res.meta && res.meta.changes > 0);
}

// Detect and recover abandoned processing jobs (lease expired)
async function recoverStaleJobs(workerId = 'worker-1') {
  const d1 = getD1();
  if (!d1) throw Object.assign(new Error('D1 binding unavailable'), { code: 'STORAGE_UNCONFIGURED' });
  await ensureD1Tables(d1);
  const now = nowISO();
  const stale = await d1.prepare(
    "SELECT * FROM app_bulk_hf_jobs WHERE status = 'processing' AND lease_expires_at IS NOT NULL " +
    "AND lease_expires_at < ?1 ORDER BY processing_started_at ASC"
  ).bind(now).all();
  const recovered = [];
  for (const job of (stale.results || [])) {
    if (job.lease_owner === workerId) continue;
    await d1.prepare(
      "UPDATE app_bulk_hf_jobs SET status = 'queued', stage = 'pending', progress = 0, " +
      "lease_owner = NULL, lease_expires_at = NULL, processing_started_at = NULL, " +
      "error_code = 'STALE_JOB_RECOVERED', error_message = 'Job lease expired and was reset to queued', " +
      "updated_at = ?1 WHERE job_id = ?2"
    ).bind(now, job.job_id).run();
    recovered.push(job.job_id);
  }
  return recovered;
}

// Release a job's lease (when done or explicitly cancelled)
async function releaseLease(jobId, workerId) {
  const d1 = getD1();
  if (!d1) return false;
  const res = await d1.prepare(
    "UPDATE app_bulk_hf_jobs SET lease_owner = NULL, lease_expires_at = NULL, updated_at = ?1 " +
    "WHERE job_id = ?2 AND lease_owner = ?3 AND status = 'processing'"
  ).bind(nowISO(), jobId, workerId).run();
  return !!(res && res.meta && res.meta.changes > 0);
}

// Pause a batch (mark queued jobs as paused)
async function pauseBatch(batchId) {
  const d1 = getD1();
  if (!d1) throw Object.assign(new Error('D1 unavailable'), { code: 'STORAGE_UNCONFIGURED' });
  await d1.prepare("UPDATE app_bulk_hf_jobs SET status = 'paused', updated_at = ?1 WHERE batch_id = ?2 AND status = 'queued'").bind(nowISO(), batchId).run();
  await d1.prepare("UPDATE app_bulk_hf_batches SET status = 'paused', updated_at = ?1 WHERE batch_id = ?2").bind(nowISO(), batchId).run();
  return getBatch(batchId);
}

// Resume a batch (mark paused jobs as queued)
async function resumeBatch(batchId) {
  const d1 = getD1();
  if (!d1) throw Object.assign(new Error('D1 unavailable'), { code: 'STORAGE_UNCONFIGURED' });
  await d1.prepare("UPDATE app_bulk_hf_jobs SET status = 'queued', stage = 'pending', updated_at = ?1 WHERE batch_id = ?2 AND status = 'paused'").bind(nowISO(), batchId).run();
  await d1.prepare("UPDATE app_bulk_hf_batches SET status = 'queued', updated_at = ?1 WHERE batch_id = ?2").bind(nowISO(), batchId).run();
  return getBatch(batchId);
}

// Cancel a batch
async function cancelBatch(batchId) {
  const d1 = getD1();
  if (!d1) throw Object.assign(new Error('D1 unavailable'), { code: 'STORAGE_UNCONFIGURED' });
  await d1.prepare("UPDATE app_bulk_hf_jobs SET status = 'cancelled', updated_at = ?1 WHERE batch_id = ?2 AND status IN ('queued','processing','uploading','verifying','paused')").bind(nowISO(), batchId).run();
  await d1.prepare("UPDATE app_bulk_hf_batches SET status = 'cancelled', updated_at = ?1 WHERE batch_id = ?2").bind(nowISO(), batchId).run();
  return getBatch(batchId);
}

// Retry a failed job
async function retryJob(jobId) {
  const d1 = getD1();
  if (!d1) throw Object.assign(new Error('D1 unavailable'), { code: 'STORAGE_UNCONFIGURED' });
  const job = await getJob(jobId);
  if (!job) throw Object.assign(new Error('Job not found'), { code: 'NOT_FOUND' });
  await updateJob(jobId, { status: 'queued', stage: 'pending', progress: 0, error_code: null, error_message: null, retry_count: 0 });
  return getJob(jobId);
}

// Cancel a single job
async function cancelJob(jobId) {
  const d1 = getD1();
  if (!d1) throw Object.assign(new Error('D1 unavailable'), { code: 'STORAGE_UNCONFIGURED' });
  await updateJob(jobId, { status: 'cancelled', updated_at: nowISO() });
  return getJob(jobId);
}

// Clear completed/failed/cancelled jobs for a batch
async function clearCompleted(batchId) {
  const d1 = getD1();
  if (!d1) throw Object.assign(new Error('D1 unavailable'), { code: 'STORAGE_UNCONFIGURED' });
  await d1.prepare("DELETE FROM app_bulk_hf_jobs WHERE batch_id = ?1 AND status IN ('completed','failed','cancelled')").bind(batchId).run();
  await updateBatchCounters(d1, batchId);
  return getBatch(batchId);
}

module.exports = {
  getD1, ensureD1Tables, nowISO, genId, getHfConfig, isHfConfigured,
  assertPublicUrl, safeFileName, deriveTitle, sha256Buffer, downloadToBuffer,
  hfPreupload, hfLfsBatch, hfCommit, hfVerify, playbackUrl,
  MAX_LEASE_MS,
  createBatch, listBatches, getBatch, listJobs, getJob, updateJob,
  claimNextJob, renewLease, recoverStaleJobs, releaseLease,
  processNextJob, updateBatchCounters, pauseBatch, resumeBatch, cancelBatch,
  retryJob, cancelJob, clearCompleted,
};
