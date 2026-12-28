// D1-backed express-session store for Cloudflare Workers.
// Provides persistent sessions that survive Worker restarts/cold starts.
// All methods use the express-session store callback interface.
// No credentials or secrets are stored in this module.

const { randomBytes } = require('crypto');
const envBridge = require('./env-bridge.cjs');
const { IS_WORKERS } = require('./runtime');
const db = require('./database');

// Session TTL: 24 hours (matches existing cookie maxAge)
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

// Generate a cryptographically secure session ID.
function generateSid() {
  return randomBytes(32).toString('hex');
}

// Get the D1 binding lazily (available on every request via worker.js → envBridge).
function getD1() {
  try {
    const d1 = envBridge.DB;
    if (d1 && typeof d1.prepare === 'function') return d1;
  } catch (e) {}
  return null;
}

// Ensure the sessions table exists (non-destructive, idempotent).
async function ensureSessionsTable() {
  const d1 = getD1();
  if (!d1) return false;
  try {
    await d1.prepare(
      "CREATE TABLE IF NOT EXISTS app_sessions (sid TEXT PRIMARY KEY, data TEXT NOT NULL, expires_at TEXT NOT NULL)"
    ).run();
    return true;
  } catch (e) {
    console.error('[D1Session] ensureSessionsTable failed:', e.message);
    return false;
  }
}

class D1SessionStore {
  constructor(options = {}) {
    this.ttl = options.ttl || SESSION_TTL_MS;
  }

  // express-session store interface: get(sid, callback)
  get(sid, callback) {
    (async () => {
      try {
        const d1 = getD1();
        if (!d1) return callback(null, null);
        await ensureSessionsTable();
        const res = await d1.prepare("SELECT data, expires_at FROM app_sessions WHERE sid=?1").bind(sid).all();
        const rows = res.results || [];
        if (rows.length === 0) return callback(null, null);
        const expiresAt = new Date(rows[0].expires_at);
        if (expiresAt <= new Date()) {
          // Expired — clean up and return null
          try { await d1.prepare("DELETE FROM app_sessions WHERE sid=?1").bind(sid).run(); } catch (e) {}
          return callback(null, null);
        }
        const data = JSON.parse(rows[0].data);
        callback(null, data);
      } catch (e) {
        callback(e);
      }
    })();
  }

  // express-session store interface: set(sid, session, callback)
  set(sid, session, callback) {
    (async () => {
      try {
        const d1 = getD1();
        if (!d1) return callback(new Error('D1 binding unavailable for session store'));
        await ensureSessionsTable();
        const expiresAt = new Date(Date.now() + this.ttl).toISOString();
        await d1.prepare(
          "INSERT INTO app_sessions(sid,data,expires_at) VALUES(?1,?2,?3) ON CONFLICT(sid) DO UPDATE SET data=excluded.data, expires_at=excluded.expires_at"
        ).bind(sid, JSON.stringify(session), expiresAt).run();
        callback(null);
      } catch (e) {
        callback(e);
      }
    })();
  }

  // express-session store interface: destroy(sid, callback)
  destroy(sid, callback) {
    (async () => {
      try {
        const d1 = getD1();
        if (!d1) return callback(null);
        await d1.prepare("DELETE FROM app_sessions WHERE sid=?1").bind(sid).run();
        callback(null);
      } catch (e) {
        callback(e);
      }
    })();
  }

  // express-session store interface: touch(sid, session, callback)
  touch(sid, session, callback) {
    (async () => {
      try {
        const d1 = getD1();
        if (!d1) return callback(null);
        await ensureSessionsTable();
        const expiresAt = new Date(Date.now() + this.ttl).toISOString();
        await d1.prepare(
          "UPDATE app_sessions SET expires_at=?1 WHERE sid=?2"
        ).bind(expiresAt, sid).run();
        callback(null);
      } catch (e) {
        callback(e);
      }
    })();
  }

  // Optional: length(callback) — count active sessions
  length(callback) {
    (async () => {
      try {
        const d1 = getD1();
        if (!d1) return callback(null, 0);
        await ensureSessionsTable();
        const res = await d1.prepare("SELECT COUNT(*) AS n FROM app_sessions WHERE expires_at > ?1")
          .bind(new Date().toISOString()).all();
        const n = (res.results && res.results[0] && res.results[0].n) || 0;
        callback(null, Number(n));
      } catch (e) {
        callback(e);
      }
    })();
  }

  // Optional: clear(callback) — remove all expired sessions
  clear(callback) {
    (async () => {
      try {
        const d1 = getD1();
        if (!d1) return callback(null);
        await d1.prepare("DELETE FROM app_sessions WHERE expires_at < ?1")
          .bind(new Date().toISOString()).run();
        callback(null);
      } catch (e) {
        callback(e);
      }
    })();
  }
}

// Generate a secure session ID for use by the session middleware.
function generateSessionId() {
  return generateSid();
}

module.exports = { D1SessionStore, generateSessionId, ensureSessionsTable };
