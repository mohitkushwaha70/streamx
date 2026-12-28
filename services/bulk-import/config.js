// Configuration for the persistent bulk video import system.
// All secrets are read from envBridge (Cloudflare Worker bindings) or process.env
// and are never returned by getSafeSummary().
const path = require('path');
const os = require('os');
const envBridge = require('../env-bridge.cjs');

function getEnv(name, fallback = '') {
  const v = envBridge[name] !== undefined ? envBridge[name] : process.env[name];
  return v === undefined || v === null ? fallback : String(v);
}

function intEnv(name, fallback, min, max) {
  const raw = getEnv(name, '');
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function numEnv(name, fallback, min) {
  const raw = getEnv(name, '');
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(min, n);
}

function boolEnv(name, fallback) {
  const raw = getEnv(name, '').toLowerCase();
  if (!raw) return fallback;
  return raw === '1' || raw === 'true' || raw === 'yes';
}

function getConfig() {
  const repoType = (getEnv('HF_REPO_TYPE', 'dataset') || 'dataset').toLowerCase();
  return {
    // Limits
    MAX_BATCH_SIZE: intEnv('MAX_BATCH_SIZE', 500, 1, 500),
    MAX_VIDEO_SIZE: intEnv('MAX_VIDEO_SIZE', 10 * 1024 * 1024 * 1024, 1024, 500 * 1024 * 1024 * 1024),
    CONCURRENCY: intEnv('IMPORT_CONCURRENCY', 3, 1, 10),
    UPLOAD_CONCURRENCY: intEnv('UPLOAD_CONCURRENCY', 3, 1, 10),
    BANDWIDTH_BPS: numEnv('IMPORT_BANDWIDTH_BPS', 0, 0), // 0 = unlimited
    MIN_FREE_DISK_BYTES: intEnv('IMPORT_MIN_FREE_DISK', 512 * 1024 * 1024, 1024 * 1024, 100 * 1024 * 1024 * 1024),
    REQUEST_TIMEOUT_MS: intEnv('IMPORT_REQUEST_TIMEOUT_MS', 120000, 5000, 3600000),
    MAX_REDIRECTS: 5,
    MAX_RETRIES: intEnv('IMPORT_MAX_RETRIES', 3, 0, 10),
    BASE_BACKOFF_MS: intEnv('IMPORT_BACKOFF_MS', 5000, 100, 600000),
    LEASE_MS: intEnv('IMPORT_LEASE_MS', 180000, 10000, 3600000),
    HEARTBEAT_MS: intEnv('IMPORT_HEARTBEAT_MS', 30000, 1000, 600000),
    RECOVERY_INTERVAL_MS: intEnv('IMPORT_RECOVERY_MS', 60000, 5000, 600000),
    POLL_INTERVAL_MS: intEnv('IMPORT_POLL_MS', 1000, 200, 30000),
    WORKER_ID: getEnv('WORKER_ID', `bulk-worker-${process.pid}-${os.hostname()}`),
    WORKER_TEMP_DIR: getEnv('WORKER_TEMP_DIR', path.join(os.tmpdir(), 'prmovies-bulk-import')),
    FFPROBE_PATH: getEnv('FFPROBE_PATH', 'ffprobe'),
    FFMPEG_PATH: getEnv('FFMPEG_PATH', 'ffmpeg'),
    AUTO_TRANSCODE: boolEnv('IMPORT_AUTO_TRANSCODE', true),
    BROWSER_VERIFY: boolEnv('IMPORT_BROWSER_VERIFY', false),
    CHROMIUM_PATH: getEnv('CHROMIUM_PATH', ''),
    AUTO_PUBLISH: boolEnv('IMPORT_AUTO_PUBLISH', true),
    HF_ENDPOINT: (getEnv('HF_ENDPOINT', 'https://huggingface.co') || 'https://huggingface.co').replace(/\/+$/, ''),
    HF_TOKEN: getEnv('HF_TOKEN', ''),
    HF_REPO_ID: getEnv('HF_REPO_ID', ''),
    HF_REPO_TYPE: repoType,
    HF_BUCKET_ID: getEnv('HF_BUCKET_ID', ''),
    HF_REVISION: getEnv('HF_REVISION', 'main'),
    VIDEO_STORAGE_BASE: getEnv('VIDEO_STORAGE_BASE', ''),
    MONGODB_URI: getEnv('MONGODB_URI', '') || getEnv('DATABASE_URL', ''),
    BULK_WORKER_SECRET: getEnv('BULK_WORKER_SECRET', ''),
    BULK_PUBLISH_URL: getEnv('BULK_PUBLISH_URL', ''),
    SELF_URL: getEnv('SELF_URL', ''),
    SITE_URL: getEnv('SITE_URL', 'https://prmovies.us.ci'),
  };
}

// Safe to send to the admin dashboard. Contains no credentials or URIs.
function getSafeSummary() {
  const c = getConfig();
  return {
    maxBatchSize: c.MAX_BATCH_SIZE,
    maxVideoSize: c.MAX_VIDEO_SIZE,
    concurrency: c.CONCURRENCY,
    uploadConcurrency: c.UPLOAD_CONCURRENCY,
    bandwidthBps: c.BANDWIDTH_BPS,
    maxRetries: c.MAX_RETRIES,
    autoPublish: c.AUTO_PUBLISH,
    autoTranscode: c.AUTO_TRANSCODE,
    browserVerify: c.BROWSER_VERIFY,
    storageProvider: c.HF_REPO_ID || c.HF_BUCKET_ID ? 'huggingface' : 'unconfigured',
    hfConfigured: Boolean(c.HF_TOKEN && (c.HF_REPO_ID || c.HF_BUCKET_ID)),
    hfRepoType: c.HF_REPO_TYPE,
    hfRepoId: c.HF_REPO_ID || null,
    hfBucketId: c.HF_BUCKET_ID || null,
    hfRevision: c.HF_REVISION,
    ffprobeAvailable: null, // resolved asynchronously by media.probeCapabilities()
  };
}

const ACTIVE_STATES = ['validating', 'fetching', 'inspecting', 'uploading', 'transcoding', 'verifying'];
const TERMINAL_STATES = ['completed', 'published', 'failed', 'cancelled'];
const ALL_STATES = [
  'queued', 'validating', 'fetching', 'inspecting', 'uploading', 'transcoding',
  'verifying', 'completed', 'published', 'retry_wait', 'failed', 'paused', 'cancelled'
];
const CONTENT_TYPES = ['movie', 'anime', 'series', 'episode', 'original'];

module.exports = { getConfig, getSafeSummary, ACTIVE_STATES, TERMINAL_STATES, ALL_STATES, CONTENT_TYPES };
