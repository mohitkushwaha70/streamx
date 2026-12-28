// Official Hugging Face Hub storage adapter (dataset / space / model repositories).
// Uses documented Hub REST + Git-LFS batch protocol:
//   POST /api/{repo_type}s/{repo}/preupload/{revision}
//   POST /{prefix}{repo}.git/info/lfs/objects/batch
//   POST /api/{repo_type}s/{repo}/commit/{revision}  (application/x-ndjson)
// Xet V2 repositories and Xet-backed Buckets require the official hf_xet client and
// are reported as an explicit capability limitation rather than silently faked.
const fs = require('fs');
const fsp = require('fs').promises;
const crypto = require('crypto');
const { Readable, Transform, pipeline } = require('stream');
const { promisify } = require('util');
const { getConfig } = require('../config');
const { captureFirstBytes, verifyRemoteObject } = require('../media');
const { redactSecrets, sourceUrlKey } = require('../security');

const pipelineAsync = promisify(pipeline);
const REPO_TYPES = new Set(['dataset', 'space', 'model', 'bucket']);

function clsError(message, code, extra = {}) {
  return Object.assign(new Error(redactSecrets(message)), { code, ...extra });
}

function classifyHttp(status, bodyText = '') {
  const text = redactSecrets(String(bodyText || ''));
  if (status === 401 || status === 403) return clsError('Hugging Face authentication/permission failed: ' + text.slice(0, 180), 'AUTH_PERMISSION');
  if (status === 429) return clsError('Hugging Face rate limit reached: ' + text.slice(0, 180), 'RATE_LIMIT');
  if (status === 413 || status === 507 || /quota|storage is full|insufficient storage|not enough space/i.test(text)) {
    return clsError('Hugging Face storage quota exceeded: ' + text.slice(0, 180), 'STORAGE_QUOTA');
  }
  if (status === 404) return clsError('Hugging Face repository or endpoint not found: ' + text.slice(0, 180), 'REPO_NOT_FOUND');
  return clsError(`Hugging Face API HTTP ${status}: ${text.slice(0, 180)}`, 'UPLOAD_FAILED');
}

function createHuggingFaceAdapter(overrides = {}) {
  const cfg = { ...getConfig(), ...overrides };
  const endpoint = String(cfg.HF_ENDPOINT || 'https://huggingface.co').replace(/\/+$/, '');
  const repoType = String(cfg.HF_REPO_TYPE || 'dataset').toLowerCase();
  const repoId = String(cfg.HF_REPO_ID || '').trim();
  const bucketId = String(cfg.HF_BUCKET_ID || '').trim();
  const revision = String(cfg.HF_REVISION || 'main');
  const token = String(cfg.HF_TOKEN || '');
  const fetchImpl = cfg.fetchImpl || fetch;

  function isConfigured() {
    return Boolean(token && (repoId || bucketId) && REPO_TYPES.has(repoType));
  }
  function prefix() {
    return repoType === 'dataset' ? 'datasets/' : repoType === 'space' ? 'spaces/' : '';
  }
  function authHeaders(extra = {}) {
    return { Authorization: 'Bearer ' + token, 'User-Agent': 'PrMovies-BulkImport/1.0', ...extra };
  }
  function encodePath(p) {
    return String(p).split('/').map(encodeURIComponent).join('/');
  }

  function getPlaybackUrl(storagePath) {
    if (repoType === 'bucket') {
      return `${endpoint}/buckets/${bucketId}/resolve/${encodePath(storagePath)}`;
    }
    if (!repoId) return '';
    return `${endpoint}/${prefix()}${repoId}/resolve/${encodeURIComponent(revision)}/${encodePath(storagePath)}`;
  }

  async function api(url, { method = 'GET', headers = {}, body, signal, timeoutMs = 60000 } = {}) {
    if (!isConfigured()) throw clsError('Hugging Face storage is not configured (HF_TOKEN / HF_REPO_ID)', 'STORAGE_UNCONFIGURED');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    if (signal) {
      if (signal.aborted) { clearTimeout(timer); throw new Error('ABORTED'); }
      signal.addEventListener('abort', () => controller.abort(), { once: true });
    }
    try {
      const res = await fetchImpl(url, {
        method,
        headers: authHeaders(headers),
        body,
        redirect: 'manual',
        signal: controller.signal
      });
      const text = await res.text();
      if (!res.ok) throw classifyHttp(res.status, text);
      let json = null;
      try { json = JSON.parse(text); } catch (e) {}
      return { status: res.status, headers: res.headers, text, json };
    } catch (e) {
      if (e.code && /^(AUTH_PERMISSION|RATE_LIMIT|STORAGE_QUOTA|REPO_NOT_FOUND|UPLOAD_FAILED|STORAGE_UNCONFIGURED)$/.test(e.code)) throw e;
      if (e.name === 'AbortError' && !(signal && signal.aborted)) throw clsError('Hugging Face API request timed out', 'TIMEOUT');
      if (signal && signal.aborted) throw new Error('ABORTED');
      throw clsError('Hugging Face API network error: ' + e.message, 'NETWORK_ERROR');
    } finally {
      clearTimeout(timer);
    }
  }

  async function inspectRepo() {
    if (!isConfigured()) return { configured: false, supported: false, reason: 'STORAGE_UNCONFIGURED' };
    if (repoType === 'bucket') {
      return { configured: true, supported: false, reason: 'BUCKET_REST_UNSUPPORTED', repoType, bucketId };
    }
    const url = `${endpoint}/api/${repoType}s/${repoId}`;
    const res = await api(url, { method: 'GET' });
    return {
      configured: true, supported: true, repoType, repoId, revision,
      private: !!(res.json && res.json.private),
      usedStorage: (res.json && res.json.usedStorage) || null,
      sha: (res.json && res.json.sha) || null,
      storageVersion: (res.json && res.json.storageVersion) || 1
    };
  }

  async function computeSha256(filePath) {
    const hash = crypto.createHash('sha256');
    for await (const chunk of fs.createReadStream(filePath, { highWaterMark: 256 * 1024 })) {
      hash.update(chunk);
    }
    return hash.digest('hex');
  }

  function progressStream({ totalBytes, startBytes = 0, onProgress, signal }) {
    let sent = startBytes;
    let start = Date.now();
    let lastReport = start;
    let lastBytes = sent;
    return new Transform({
      highWaterMark: 256 * 1024,
      transform(chunk, enc, cb) {
        if (signal && signal.aborted) return cb(new Error('ABORTED'));
        sent += chunk.length;
        if (typeof onProgress === 'function' && Date.now() - lastReport >= 500) {
          const now = Date.now();
          onProgress({ bytes: sent, speedBps: Math.round(((sent - lastBytes) * 1000) / Math.max(1, now - lastReport)) });
          lastReport = now;
          lastBytes = sent;
        }
        cb(null, chunk);
      },
      flush(cb) {
        if (typeof onProgress === 'function') onProgress({ bytes: sent, speedBps: 0, done: true });
        cb();
      }
    });
  }

  async function putStream(url, filePath, { headers = {}, totalBytes, startBytes, onProgress, signal } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30 * 60 * 1000);
    if (signal) signal.addEventListener('abort', () => controller.abort(), { once: true });
    const source = fs.createReadStream(filePath, { highWaterMark: 256 * 1024 });
    const transform = progressStream({ totalBytes, startBytes, onProgress, signal });
    try {
      const res = await fetchImpl(url, {
        method: 'PUT',
        headers,
        body: Readable.toWeb(source.pipe(transform)),
        duplex: 'half',
        signal: controller.signal
      });
      if (!res.ok) {
        const text = redactSecrets((await res.text()).slice(0, 400));
        throw classifyHttp(res.status, text);
      }
      return res.headers;
    } finally {
      clearTimeout(timer);
      source.destroy();
    }
  }

  async function uploadLfs({ filePath, destinationPath, size, sha256, uploadMode, preInfo, onProgress, signal }) {
    const oid = sha256 || await computeSha256(filePath);
    const lfsHeaders = {
      Accept: 'application/vnd.git-lfs+json',
      'Content-Type': 'application/vnd.git-lfs+json'
    };
    const batchUrl = `${endpoint}/${prefix()}${repoId}.git/info/lfs/objects/batch`;
    const batch = await api(batchUrl, {
      method: 'POST',
      headers: lfsHeaders,
      body: JSON.stringify({
        operation: 'upload',
        transfers: ['basic', 'multipart'],
        objects: [{ oid, size }],
        hash_algo: 'sha256',
        ref: { name: revision }
      }),
      signal
    });
    const obj = batch.json && Array.isArray(batch.json.objects) ? batch.json.objects[0] : null;
    if (!obj) throw clsError('Malformed LFS batch response', 'UPLOAD_FAILED');
    if (obj.error) {
      const msg = obj.error.message || 'LFS batch error';
      if (obj.error.code === 403 || obj.error.code === 401) throw clsError(msg, 'AUTH_PERMISSION');
      if (/quota|storage/i.test(msg)) throw clsError(msg, 'STORAGE_QUOTA');
      throw clsError(msg, 'UPLOAD_FAILED');
    }
    if (!obj.actions || !obj.actions.upload) {
      return { oid, uploadSkipped: true }; // already present upstream
    }
    const upload = obj.actions.upload;
    const upHeaders = { ...(upload.header || {}) };
    const chunkSize = Number(upHeaders.chunk_size || 0);
    const partKeys = Object.keys(upHeaders).filter(k => /^\d+$/.test(k)).sort((a, b) => Number(a) - Number(b));
    if (chunkSize > 0 && partKeys.length > 0) {
      const parts = [];
      for (let i = 0; i < partKeys.length; i++) {
        if (signal && signal.aborted) throw new Error('ABORTED');
        const start = i * chunkSize;
        const end = Math.min(size, start + chunkSize) - 1;
        const partHeaders = { ...upHeaders, 'Content-Length': String(end - start + 1) };
        delete partHeaders.chunk_size;
        const res = await putStream(upHeaders[partKeys[i]], filePath, {
          headers: partHeaders, totalBytes: size, startBytes: start, onProgress, signal
        });
        const etag = res.get('etag');
        if (!etag) throw clsError('Missing ETag for LFS multipart ' + (i + 1), 'UPLOAD_FAILED');
        parts.push({ partNumber: i + 1, etag });
      }
      await api(upload.href, {
        method: 'POST',
        headers: lfsHeaders,
        body: JSON.stringify({ oid, parts }),
        signal
      });
    } else {
      delete upHeaders.chunk_size;
      await putStream(upload.href, filePath, {
        headers: upHeaders, totalBytes: size, startBytes: 0, onProgress, signal
      });
    }
    if (obj.actions.verify && obj.actions.verify.href) {
      await api(obj.actions.verify.href, {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/vnd.git-lfs+json' }),
        body: JSON.stringify({ oid, size }),
        signal
      });
    }
    return { oid, uploadSkipped: false, preInfo };
  }

  async function sendCommit({ destinationPath, uploadMode, oid, size, base64Content }) {
    const lines = [
      { key: 'header', value: { summary: `Bulk import video: ${destinationPath}` } }
    ];
    if (uploadMode === 'lfs') {
      lines.push({ key: 'lfsFile', value: { path: destinationPath, algo: 'sha256', oid, size } });
    } else {
      lines.push({ key: 'file', value: { content: base64Content, path: destinationPath, encoding: 'base64' } });
    }
    const ndjson = lines.map(l => JSON.stringify(l)).join('\n') + '\n';
    const url = `${endpoint}/api/${repoType}s/${repoId}/commit/${encodeURIComponent(revision)}`;
    const res = await api(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-ndjson' },
      body: ndjson
    });
    return { commitOid: (res.json && res.json.commitOid) || '', commitUrl: (res.json && res.json.commitUrl) || '' };
  }

  async function upload({ localPath, destinationPath, expectedSize, sha256, onProgress, signal } = {}) {
    if (!isConfigured()) throw clsError('Hugging Face storage is not configured', 'STORAGE_UNCONFIGURED');
    if (repoType === 'bucket') {
      throw clsError('HF_BUCKET_ID / bucket storage requires the official Xet-backed bucket API (huggingface_hub batch_bucket_files); REST endpoint is not invented by this adapter. Configure HF_REPO_TYPE=dataset|space|model for Node uploads.', 'BUCKET_REST_UNSUPPORTED');
    }
    const st = await fsp.stat(localPath);
    const size = Number(expectedSize || st.size);
    const sample = await captureFirstBytes(localPath, 512);
    const preUrl = `${endpoint}/api/${repoType}s/${repoId}/preupload/${encodeURIComponent(revision)}`;
    const pre = await api(preUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        files: [{ path: destinationPath, sample: sample.toString('base64'), size }],
        supportsXetUploadMode: true
      }),
      signal
    });
    const info = pre.json && Array.isArray(pre.json.files) ? pre.json.files.find(f => f.path === destinationPath) : null;
    if (!info) throw clsError('Preupload response did not include destination path', 'UPLOAD_FAILED');
    if (info.shouldIgnore) throw clsError('Destination path ignored by repository .gitignore', 'FILE_IGNORED');
    const mode = info.uploadMode;
    if (mode === 'xet') {
      throw clsError('Repository requires Xet V2 upload mode, which needs the official hf_xet client (pip install -U huggingface_hub; hf upload). Node adapter will not fake Xet uploads.', 'XET_REQUIRES_OFFICIAL_CLIENT');
    }
    let oid = '';
    let uploadSkipped = false;
    if (mode === 'lfs') {
      const result = await uploadLfs({ filePath: localPath, destinationPath, size, sha256, uploadMode: mode, preInfo: info, onProgress, signal });
      oid = result.oid;
      uploadSkipped = result.uploadSkipped;
    } else if (mode === 'regular') {
      if (size > 5 * 1024 * 1024) throw clsError('Regular commit file exceeds 5MB limit', 'UPLOAD_FAILED');
      const bytes = await fsp.readFile(localPath);
      oid = sha256 || crypto.createHash('sha256').update(bytes).digest('hex');
      if (typeof onProgress === 'function') onProgress({ bytes: size, speedBps: 0, done: true });
      const commit = await sendCommit({ destinationPath, uploadMode: 'regular', oid, size, base64Content: bytes.toString('base64') });
      const playbackUrl = getPlaybackUrl(destinationPath);
      const verification = await verifyRemoteObject({ url: playbackUrl, expectedSize: size, signal, urlGuard: cfg.urlGuard, fetchImpl: cfg.fetchImpl });
      if (!verification.ok) throw clsError('Remote object verification failed after commit', 'STORAGE_VERIFICATION_FAILED');
      return { storagePath: destinationPath, oid: commit.commitOid || oid, commitUrl: commit.commitUrl, playbackUrl, uploadSkipped, verification, checksum: oid };
    } else {
      throw clsError('Unsupported preupload mode: ' + String(mode), 'UPLOAD_FAILED');
    }

    const commit = await sendCommit({ destinationPath, uploadMode: 'lfs', oid, size });
    const playbackUrl = getPlaybackUrl(destinationPath);
    const verification = await verifyRemoteObject({ url: playbackUrl, expectedSize: size, signal, urlGuard: cfg.urlGuard, fetchImpl: cfg.fetchImpl });
    if (!verification.ok) {
      throw clsError(`Remote object verification failed (HTTP ${verification.status}, size=${verification.size}, expected=${size})`, 'STORAGE_VERIFICATION_FAILED');
    }
    return {
      storagePath: destinationPath,
      oid: commit.commitOid || oid,
      commitUrl: commit.commitUrl,
      playbackUrl,
      uploadSkipped,
      verification,
      checksum: oid
    };
  }

  async function verifyRemote(storagePath, expectedSize, signal) {
    return verifyRemoteObject({ url: getPlaybackUrl(storagePath), expectedSize, signal, urlGuard: cfg.urlGuard, fetchImpl: cfg.fetchImpl });
  }

  return {
    id: 'huggingface',
    capabilities: {
      streaming: true,
      resumable: false, // LFS basic/multipart verified; Xet chunk resumption requires official client
      verifyRemote: true,
      checksum: 'sha256'
    },
    isConfigured, inspectRepo, getPlaybackUrl, upload, verifyRemote
  };
}

module.exports = { createHuggingFaceAdapter };
