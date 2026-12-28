// Configurable storage-provider interface.
// Default provider: Hugging Face Hub (dataset/space/model).
// No silent fallback to another provider when HF is unconfigured.
const { getConfig } = require('../config');
const { createHuggingFaceAdapter } = require('./huggingface');

function createStorageProvider(overrides = {}) {
  const cfg = getConfig();
  const name = String(overrides.provider || cfg.HF_REPO_TYPE || 'huggingface').toLowerCase();
  if (name === 'test-local') return createTestLocalAdapter(overrides);
  return createHuggingFaceAdapter({ ...cfg, ...overrides });
}

// Deterministic offline adapter for unit/integration tests only.
// Never selected by production config.
function createTestLocalAdapter(overrides = {}) {
  const fsp = require('fs').promises;
  const base = overrides.baseDir || require('path').join(require('os').tmpdir(), 'prmovies-bulk-test-storage');
  return {
    id: 'test-local',
    capabilities: { streaming: true, resumable: true, verifyRemote: true, checksum: 'sha256' },
    isConfigured: () => true,
    getPlaybackUrl: (p) => `https://storage.example.invalid/${p}`,
    inspectRepo: async () => ({ configured: true, supported: true, repoType: 'test-local' }),
    verifyRemote: async (p, expectedSize) => {
      try {
        const st = await fsp.stat(require('path').join(base, p));
        return { ok: !expectedSize || st.size === expectedSize, status: 200, size: st.size, acceptsRange: true };
      } catch (e) { return { ok: false, status: 404, size: 0, acceptsRange: false }; }
    },
    upload: async ({ localPath, destinationPath, expectedSize, sha256, onProgress }) => {
      const st = await fsp.stat(localPath);
      const dest = require('path').join(base, destinationPath);
      await fsp.mkdir(require('path').dirname(dest), { recursive: true });
      await fsp.copyFile(localPath, dest);
      if (typeof onProgress === 'function') onProgress({ bytes: st.size, speedBps: 0, done: true });
      return {
        storagePath: destinationPath,
        oid: sha256 || 'test',
        playbackUrl: `https://storage.example.invalid/${destinationPath}`,
        uploadSkipped: false,
        verification: { ok: true, status: 200, size: st.size, acceptsRange: true },
        checksum: sha256 || 'test'
      };
    }
  };
}

module.exports = { createStorageProvider, createHuggingFaceAdapter, createTestLocalAdapter };
