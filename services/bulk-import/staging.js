// GridFS-backed staging for local files uploaded by admins.
// Render web and Render worker do not share a filesystem, so staged bytes live
// in MongoDB GridFS (collection bulk_import_staged_files.files/chunks).
const crypto = require('crypto');
const fs = require('fs');
const fsp = require('fs').promises;
const path = require('path');
const { Readable, Transform, pipeline } = require('stream');
const { promisify } = require('util');
const { getConfig } = require('./config');
const { fileFingerprint, randomId } = require('./security');

const pipelineAsync = promisify(pipeline);
const BUCKET_NAME = 'bulk_import_staged_files';

function getBucket(db) {
  const { GridFSBucket } = require('mongodb');
  return new GridFSBucket(db, { bucketName: BUCKET_NAME });
}

function createStaging(options = {}) {
  const getDb = options.getDb;

  async function stageFile({ filePath, originalName, contentType, licenseReference, title, posterUrl, maxBytes }) {
    const cfg = getConfig();
    const db = await getDb();
    const bucket = getBucket(db);
    const st = await fsp.stat(filePath);
    const limit = Number(maxBytes || cfg.MAX_VIDEO_SIZE);
    if (st.size > limit) throw Object.assign(new Error('Staged file exceeds MAX_VIDEO_SIZE'), { code: 'VIDEO_TOO_LARGE' });
    if (st.size <= 0) throw Object.assign(new Error('Empty staged file'), { code: 'EMPTY_FILE' });
    const head = Buffer.alloc(512);
    const fh = await fsp.open(filePath, 'r');
    let bytesRead = 0;
    try { bytesRead = (await fh.read(head, 0, 512, 0)).bytesRead; } finally { await fh.close(); }
    const magic = fileFingerprint(head.subarray(0, bytesRead));
    if (!['mp4', 'matroska', 'avi', 'mov'].includes(magic)) {
      throw Object.assign(new Error('Staged file has unsupported video signature: ' + magic), { code: 'INVALID_FILE_SIGNATURE' });
    }
    const token = randomId('stage');
    const id = new (require('mongodb').ObjectId)();
    const metadata = {
      token,
      originalName: String(originalName || path.basename(filePath)).slice(0, 200),
      contentType: String(contentType || 'video/mp4').slice(0, 100),
      licenseReference: String(licenseReference || '').slice(0, 500),
      title: String(title || '').slice(0, 200),
      posterUrl: String(posterUrl || '').slice(0, 1000),
      size: st.size,
      magic,
      createdAt: new Date()
    };
    await new Promise((resolve, reject) => {
      const ws = bucket.openUploadStreamWithId(id, token, { contentType: metadata.contentType, metadata });
      fs.createReadStream(filePath, { highWaterMark: 256 * 1024 })
        .on('error', reject)
        .pipe(ws)
        .on('error', reject)
        .on('finish', resolve);
    });
    return { token, size: st.size, magic, ...metadata };
  }

  async function getInfo(token) {
    const db = await getDb();
    return db.collection(`${BUCKET_NAME}.files`).findOne({ 'metadata.token': String(token || '') });
  }

  // Materialize staged bytes to a bounded local temp file with progress and sha256.
  async function materialize(token, destPath, { onProgress, signal } = {}) {
    const cfg = getConfig();
    const info = await getInfo(token);
    if (!info) throw Object.assign(new Error('Staged upload not found or expired'), { code: 'STAGED_NOT_FOUND' });
    const db = await getDb();
    const bucket = getBucket(db);
    await fsp.mkdir(path.dirname(destPath), { recursive: true });
    const hash = crypto.createHash('sha256');
    let sent = 0;
    const lastReport = { t: Date.now(), b: 0 };
    const transform = new Transform({
      highWaterMark: 256 * 1024,
      transform(chunk, enc, cb) {
        if (signal && signal.aborted) return cb(new Error('ABORTED'));
        sent += chunk.length;
        if (sent > (Number(info.metadata && info.metadata.size) || cfg.MAX_VIDEO_SIZE) + 1024) {
          return cb(new Error('Staged file size mismatch'));
        }
        hash.update(chunk);
        if (typeof onProgress === 'function' && Date.now() - lastReport.t >= 500) {
          const now = Date.now();
          onProgress({ bytes: sent, speedBps: Math.round(((sent - lastReport.b) * 1000) / Math.max(1, now - lastReport.t)) });
          lastReport.t = now;
          lastReport.b = sent;
        }
        cb(null, chunk);
      },
      flush(cb) {
        if (typeof onProgress === 'function') onProgress({ bytes: sent, speedBps: 0, done: true });
        cb();
      }
    });
    try {
      await pipelineAsync(bucket.openDownloadStream(info._id), transform, fs.createWriteStream(destPath));
    } catch (e) {
      await fsp.unlink(destPath).catch(() => {});
      throw e;
    }
    return {
      size: sent,
      sha256: hash.digest('hex'),
      magic: (info.metadata && info.metadata.magic) || 'mp4',
      originalName: (info.metadata && info.metadata.originalName) || 'upload.mp4',
      metadata: info.metadata || {},
      declaredSize: (info.metadata && info.metadata.size) || sent,
      indeterminate: false
    };
  }

  async function deleteStaged(token) {
    const info = await getInfo(token);
    if (!info) return false;
    const db = await getDb();
    await getBucket(db).delete(info._id);
    return true;
  }

  return { stageFile, getInfo, materialize, deleteStaged, BUCKET_NAME };
}

module.exports = { createStaging, BUCKET_NAME };
