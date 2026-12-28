#!/usr/bin/env node
// Standalone persistent bulk-import worker process.
// Deploy on a long-lived Node host (e.g. Render background worker), never inside
// a Cloudflare Worker request or Vercel serverless function.
try { require('dotenv').config(); } catch (e) {}

const { getConfig, getSafeSummary } = require('./services/bulk-import/config');
const { createQueue } = require('./services/bulk-import/queue');
const { createStorageProvider } = require('./services/bulk-import/storage');
const { createPublisher } = require('./services/bulk-import/publisher');
const { createEngine } = require('./services/bulk-import/engine');
const { createStaging } = require('./services/bulk-import/staging');
const { redactSecrets } = require('./services/bulk-import/security');

async function main() {
  const cfg = getConfig();
  const queue = createQueue();
  try {
    await queue.ensureSchema();
  } catch (e) {
    console.error('[BulkWorker] Fatal: ' + redactSecrets(e.message || ''));
    process.exit(1);
  }
  const db = await queue.getDb();
  const storage = createStorageProvider();
  const publisher = createPublisher({
    mode: cfg.BULK_PUBLISH_URL ? 'internal-api' : 'local-db',
    publishUrl: cfg.BULK_PUBLISH_URL,
    secret: cfg.BULK_WORKER_SECRET,
    db: require('./services/database')
  });
  const staging = createStaging({ getDb: () => db });
  const engine = createEngine({ queue, storage, publisher, staging });

  console.log('[BulkWorker] Starting', JSON.stringify(getSafeSummary()));
  if (cfg.BULK_PUBLISH_URL && (!cfg.BULK_WORKER_SECRET || cfg.BULK_WORKER_SECRET.length < 16)) {
    console.error('[BulkWorker] BULK_WORKER_SECRET must be at least 16 characters for internal publishing');
    process.exit(1);
  }
  await engine.start();

  let stopping = false;
  async function shutdown(sig) {
    if (stopping) return;
    stopping = true;
    console.log(`[BulkWorker] Received ${sig}; draining active jobs...`);
    await engine.stop({ timeoutMs: 55000 });
    try {
      const mongo = db.client || (queue.getDb && null);
      if (mongo && mongo.close) await mongo.close();
    } catch (e) {}
    console.log('[BulkWorker] Shutdown complete');
    process.exit(0);
  }
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('uncaughtException', err => console.error('[BulkWorker] uncaught:', redactSecrets(err.message || '')));
  process.on('unhandledRejection', err => console.error('[BulkWorker] rejection:', redactSecrets(String(err && err.message || err))));
}

if (require.main === module) main().catch(e => {
  console.error('[BulkWorker] Fatal:', redactSecrets(e.message || ''));
  process.exit(1);
});

module.exports = { main };
