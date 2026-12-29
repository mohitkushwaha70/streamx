const bcrypt = require('bcryptjs');
const { IS_WORKERS } = require('./runtime');

// ============================================================
//  MongoDB-PRIMARY DATABASE LAYER
//  (Vercel/serverless compatible — no local file storage)
//
//  Strategy: load all collections from MongoDB into in-memory
//  JS arrays at startup. Reads are synchronous from memory
//  (same API shape routes already use). Writes update memory
//  synchronously and persist to MongoDB asynchronously with
//  retry. This keeps the ORIGINAL synchronous db.* API working
//  without changing route files.
// ============================================================

let mongoSync = null;
function getMongo() {
  if (!mongoSync) {
    try { mongoSync = require('./mongo-log'); } catch(e) { console.error('[MongoDB] module load failed:', e.message); }
  }
  return mongoSync;
}

let _ready = false;
let _nextId = { users: 1, content: 1, episodes: 1, comments: 1, payments: 1, logs: 1, watchlist: 1, continue_watching: 1 };

// ---- Durable persistence (Cloudflare D1, per-record atomic) ----
// D1 is already bound in wrangler.jsonc as DB. Each content/episode/user row is
// stored individually in D1 with atomic upserts + an atomic ID counter. This
// avoids the whole-state snapshot lost-update problem: simultaneous uploads
// write different primary keys and never overwrite each other.
// All schema changes are CREATE TABLE IF NOT EXISTS (non-destructive).
const D1_STATE_KEYS = ['users', 'content', 'episodes', 'watchlist', 'continueWatching', 'videoConfigs', 'payments', 'comments', 'logs', 'settings', 'otp', 'userLikes', '_nextId'];
const D1_SCHEMA = [
  "CREATE TABLE IF NOT EXISTS app_content (id INTEGER PRIMARY KEY, type TEXT NOT NULL, data TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS app_episodes (id INTEGER PRIMARY KEY, content_id INTEGER NOT NULL, data TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS app_users (id INTEGER PRIMARY KEY, data TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS app_counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS app_kv (key TEXT PRIMARY KEY, data TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS app_store (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS app_watchlist (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, content_id INTEGER NOT NULL, type TEXT NOT NULL DEFAULT 'watchlist', created_at TEXT NOT NULL, UNIQUE(user_id, content_id, type))",
  "CREATE TABLE IF NOT EXISTS app_user_likes (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, content_id INTEGER NOT NULL, type TEXT NOT NULL DEFAULT 'like', created_at TEXT NOT NULL, UNIQUE(user_id, content_id))",
  "CREATE TABLE IF NOT EXISTS app_continue_watching (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, tmdb_id INTEGER NOT NULL, type TEXT NOT NULL DEFAULT 'movie', title TEXT DEFAULT '', poster TEXT DEFAULT '', genre TEXT DEFAULT '', duration TEXT DEFAULT '', progress INTEGER DEFAULT 0, current_time INTEGER DEFAULT 0, last_watched TEXT NOT NULL, UNIQUE(user_id, tmdb_id, type))",
  "CREATE TABLE IF NOT EXISTS app_sessions (sid TEXT PRIMARY KEY, data TEXT NOT NULL, expires_at TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS app_init_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)"
];
let _d1Ready = false;
let _d1InitPromise = null;
let _durableSourceLoaded = false; // true when D1 has verified rows OR Mongo loaded successfully
let _d1HasAnyState = false;

// Initialization state machine
const INIT_STATE_UNINITIALIZED = 'UNINITIALIZED';
const INIT_STATE_SCHEMA_READY = 'SCHEMA_READY';
const INIT_STATE_IMPORT_IN_PROGRESS = 'IMPORT_IN_PROGRESS';
const INIT_STATE_IMPORT_VERIFIED = 'IMPORT_VERIFIED';
const INIT_STATE_APPLICATION_READY = 'APPLICATION_READY';
let _initState = INIT_STATE_UNINITIALIZED;

// In-memory stores (snake_case shapes, matching route expectations)
const mem = {
  users: [],
  content: [],
  episodes: [],
  watchlist: [],
  continueWatching: [],
  videoConfigs: new Map(),   // key: tmdb_id
  payments: [],
  comments: [],
  logs: [],
  settings: new Map(),       // key
  otp: [],
  userLikes: [],             // {user_id, content_id, type}
};

function getD1() {
  try {
    const db = globalThis.__prmoviesEnv && globalThis.__prmoviesEnv.DB;
    if (db && typeof db.prepare === 'function') return db;
    const envBridge = require('./env-bridge.cjs');
    const db2 = envBridge.DB;
    if (db2 && typeof db2.prepare === 'function') return db2;
  } catch (e) {}
  return null;
}

async function ensureD1() {
  const d1 = getD1();
  if (!d1) return null;
  if (_d1Ready) return d1;
  if (_d1InitPromise) return _d1InitPromise;
  _d1InitPromise = (async () => {
    try {
      for (const sql of D1_SCHEMA) await d1.prepare(sql).run();
      _d1Ready = true;
      return d1;
    } catch (e) {
      console.error('[D1] init failed:', e.message);
      return null;
    } finally {
      _d1InitPromise = null;
    }
  })();
  return _d1InitPromise;
}

function hasMeaningfulState(state) {
  if (!state || typeof state !== 'object') return false;
  const contentCount = Array.isArray(state.content) ? state.content.length : 0;
  const episodeCount = Array.isArray(state.episodes) ? state.episodes.length : 0;
  const users = Array.isArray(state.users) ? state.users : [];
  const nonSeedUsers = users.filter(u => !(u && u.role === 'admin' && (u.email === 'admin@prmovies.com' || u.id === 1)));
  return contentCount > 0 || episodeCount > 0 || nonSeedUsers.length > 0;
}

function applyStateSnapshot(state) {
  for (const k of D1_STATE_KEYS) {
    if (!(k in state)) continue;
    if (k === '_nextId' && state[k] && typeof state[k] === 'object') {
      _nextId = { ..._nextId, ...state[k] };
    } else if (k === 'videoConfigs') {
      mem.videoConfigs = new Map(Array.isArray(state[k]) ? state[k] : []);
    } else if (k === 'settings') {
      mem.settings = new Map(Array.isArray(state[k]) ? state[k] : []);
    } else if (Array.isArray(state[k])) {
      mem[k] = state[k];
    }
  }
}

function serializeState() {
  const out = { _meta: { savedAt: new Date().toISOString() } };
  for (const k of D1_STATE_KEYS) {
    if (k === '_nextId') out[k] = _nextId;
    else if (k === 'videoConfigs') out[k] = Array.from(mem.videoConfigs.entries());
    else if (k === 'settings') out[k] = Array.from(mem.settings.entries());
    else out[k] = mem[k];
  }
  return out;
}

// Atomic D1 statements for individual records
function stmtUpsertContent(d1, item) {
  return d1.prepare("INSERT INTO app_content(id,type,data) VALUES(?1,?2,?3) ON CONFLICT(id) DO UPDATE SET type=excluded.type, data=excluded.data")
    .bind(item.id, item.type || 'movie', JSON.stringify(item));
}
function stmtUpsertEpisode(d1, ep) {
  return d1.prepare("INSERT INTO app_episodes(id,content_id,data) VALUES(?1,?2,?3) ON CONFLICT(id) DO UPDATE SET content_id=excluded.content_id, data=excluded.data")
    .bind(ep.id, ep.content_id, JSON.stringify(ep));
}
function stmtUpsertUser(d1, u) {
  return d1.prepare("INSERT INTO app_users(id,data) VALUES(?1,?2) ON CONFLICT(id) DO UPDATE SET data=excluded.data")
    .bind(u.id, JSON.stringify(u));
}
function stmtBumpCounter(d1, name, id) {
  return d1.prepare("INSERT INTO app_counters(name,value) VALUES(?1,?2) ON CONFLICT(name) DO UPDATE SET value=MAX(value,excluded.value)")
    .bind(name, Number(id) || 0);
}
function stmtAllocCounter(d1, name) {
  return d1.prepare("INSERT INTO app_counters(name,value) VALUES(?1,1) ON CONFLICT(name) DO UPDATE SET value=value+1 RETURNING value")
    .bind(name);
}

// Atomic per-record statements for watchlist, user_likes, continue_watching
function stmtUpsertWatchlist(d1, item) {
  return d1.prepare("INSERT INTO app_watchlist(id,user_id,content_id,type,created_at) VALUES(?1,?2,?3,?4,?5) ON CONFLICT(user_id,content_id,type) DO UPDATE SET type=excluded.type, created_at=excluded.created_at")
    .bind(item.id, item.user_id, item.content_id, item.type, item.created_at);
}
function stmtDeleteWatchlist(d1, userId, contentId, type) {
  return d1.prepare("DELETE FROM app_watchlist WHERE user_id=?1 AND content_id=?2 AND type=?3")
    .bind(Number(userId), Number(contentId), type);
}
function stmtUpsertUserLike(d1, item) {
  return d1.prepare("INSERT INTO app_user_likes(id,user_id,content_id,type,created_at) VALUES(?1,?2,?3,?4,?5) ON CONFLICT(user_id,content_id) DO UPDATE SET type=excluded.type, created_at=excluded.created_at")
    .bind(item.id, item.user_id, item.content_id, item.type, item.created_at);
}
function stmtDeleteUserLike(d1, userId, contentId) {
  return d1.prepare("DELETE FROM app_user_likes WHERE user_id=?1 AND content_id=?2")
    .bind(Number(userId), Number(contentId));
}
function stmtUpsertContinueWatching(d1, item) {
  return d1.prepare("INSERT INTO app_continue_watching(id,user_id,tmdb_id,type,title,poster,genre,duration,progress,current_time,last_watched) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11) ON CONFLICT(user_id,tmdb_id,type) DO UPDATE SET title=excluded.title, poster=excluded.poster, genre=excluded.genre, duration=excluded.duration, progress=excluded.progress, current_time=excluded.current_time, last_watched=excluded.last_watched")
    .bind(item.id, item.user_id, item.tmdb_id, item.type, item.title, item.poster, item.genre, item.duration, item.progress, item.current_time, item.last_watched);
}
function stmtDeleteContinueWatching(d1, userId, tmdbId, type) {
  return d1.prepare("DELETE FROM app_continue_watching WHERE user_id=?1 AND tmdb_id=?2 AND type=?3")
    .bind(Number(userId), Number(tmdbId), type);
}

// Session statements (D1-backed persistent sessions)
function stmtUpsertSession(d1, sid, data, expiresAt) {
  return d1.prepare("INSERT INTO app_sessions(sid,data,expires_at) VALUES(?1,?2,?3) ON CONFLICT(sid) DO UPDATE SET data=excluded.data, expires_at=excluded.expires_at")
    .bind(sid, data, expiresAt);
}
function stmtGetSession(d1, sid) {
  return d1.prepare("SELECT data, expires_at FROM app_sessions WHERE sid=?1").bind(sid);
}
function stmtDestroySession(d1, sid) {
  return d1.prepare("DELETE FROM app_sessions WHERE sid=?1").bind(sid);
}
function stmtCleanupExpiredSessions(d1) {
  return d1.prepare("DELETE FROM app_sessions WHERE expires_at < ?1").bind(new Date().toISOString());
}

// One-time, idempotent import of full state into per-record D1 tables (used for historical Mongo import / legacy state_v1)
async function importStateToD1(d1, state) {
  const stmts = [];
  const collections = [
    ['content', 'app_content', c => [c.id, c.type || 'movie', JSON.stringify(c)]],
    ['episodes', 'app_episodes', e => [e.id, e.content_id, JSON.stringify(e)]],
    ['users', 'app_users', u => [u.id, JSON.stringify(u)]],
    ['watchlist', 'app_watchlist', w => [w.id, w.user_id, w.content_id, w.type || 'watchlist', w.created_at || new Date().toISOString()]],
    ['userLikes', 'app_user_likes', l => [l.id, l.user_id, l.content_id, l.type || 'like', l.created_at || new Date().toISOString()]],
    ['continueWatching', 'app_continue_watching', cw => [cw.id, cw.user_id, cw.tmdb_id, cw.type || 'movie', cw.title || '', cw.poster || '', cw.genre || '', cw.duration || '', cw.progress || 0, cw.current_time || 0, cw.last_watched || new Date().toISOString()]]
  ];
  for (const [key, table, toRow] of collections) {
    const arr = Array.isArray(state[key]) ? state[key] : [];
    for (const item of arr) {
      const params = toRow(item);
      const placeholders = params.map(() => '?').join(',');
      stmts.push(d1.prepare(`INSERT OR IGNORE INTO ${table} VALUES(${placeholders})`).bind(...params));
    }
  }
  const kv = {
    watchlist: state.watchlist || [], continueWatching: state.continueWatching || [],
    videoConfigs: Array.isArray(state.videoConfigs) ? state.videoConfigs : [],
    payments: state.payments || [], comments: state.comments || [], logs: state.logs || [],
    settings: Array.isArray(state.settings) ? state.settings : [],
    otp: state.otp || [], userLikes: state.userLikes || []
  };
  for (const [k, v] of Object.entries(kv)) {
    stmts.push(d1.prepare("INSERT OR IGNORE INTO app_kv(key,data) VALUES(?1,?2)").bind(k, JSON.stringify(v)));
  }
  const counters = {
    users: 'users', content: 'content', episodes: 'episodes', comments: 'comments',
    payments: 'payments', logs: 'logs', watchlist: 'watchlist', continue_watching: 'continueWatching'
  };
  for (const [counterName, stateKey] of Object.entries(counters)) {
    const arr = stateKey === 'continueWatching' ? (state.continueWatching || []) : (state[stateKey] || []);
    let max = 0;
    arr.forEach(x => { if (x && x.id && x.id > max) max = x.id; });
    if (max > 0) stmts.push(stmtBumpCounter(d1, counterName, max));
  }
  for (let i = 0; i < stmts.length; i += 40) {
    await d1.batch(stmts.slice(i, i + 40));
  }
}

async function loadFromD1() {
  const d1 = await ensureD1();
  if (!d1) return false;
  try {
    const [cRows, eRows, uRows, wlRows, ulRows, cwRows, kvRows, counterRows] = await Promise.all([
      d1.prepare("SELECT id,type,data FROM app_content").all(),
      d1.prepare("SELECT id,content_id,data FROM app_episodes").all(),
      d1.prepare("SELECT id,data FROM app_users").all(),
      d1.prepare("SELECT id,user_id,content_id,type,created_at FROM app_watchlist").all(),
      d1.prepare("SELECT id,user_id,content_id,type,created_at FROM app_user_likes").all(),
      d1.prepare("SELECT id,user_id,tmdb_id,type,title,poster,genre,duration,progress,current_time,last_watched FROM app_continue_watching").all(),
      d1.prepare("SELECT key,data FROM app_kv").all(),
      d1.prepare("SELECT name,value FROM app_counters").all(),
    ]);
    _d1HasAnyState = !!(cRows.results?.length || eRows.results?.length || uRows.results?.length || wlRows.results?.length || ulRows.results?.length || cwRows.results?.length || kvRows.results?.length);
    mem.content = (cRows.results || []).map(r => JSON.parse(r.data));
    mem.episodes = (eRows.results || []).map(r => JSON.parse(r.data));
    mem.users = (uRows.results || []).map(r => JSON.parse(r.data));
    mem.watchlist = (wlRows.results || []).map(r => ({ id: r.id, user_id: r.user_id, content_id: r.content_id, type: r.type, created_at: r.created_at }));
    mem.userLikes = (ulRows.results || []).map(r => ({ id: r.id, user_id: r.user_id, content_id: r.content_id, type: r.type, created_at: r.created_at }));
    mem.continueWatching = (cwRows.results || []).map(r => ({ id: r.id, user_id: r.user_id, tmdb_id: r.tmdb_id, type: r.type, title: r.title, poster: r.poster, genre: r.genre, duration: r.duration, progress: r.progress, current_time: r.current_time, last_watched: r.last_watched }));
    for (const r of (kvRows.results || [])) {
      const val = JSON.parse(r.data);
      if (r.key === 'videoConfigs') mem.videoConfigs = new Map(Array.isArray(val) ? val : []);
      else if (r.key === 'settings') mem.settings = new Map(Array.isArray(val) ? val : []);
      else if (Array.isArray(val)) mem[r.key] = val;
    }
    for (const r of (counterRows.results || [])) {
      if (r.name in _nextId) _nextId[r.name] = Math.max(_nextId[r.name], (Number(r.value) || 0) + 1);
    }
    if (mem.content.length || mem.episodes.length || mem.users.some(u => u && u.role === 'admin' && u.email !== 'admin@prmovies.com')) {
      _durableSourceLoaded = true;
      console.log(`[D1] Loaded per-record state: ${mem.content.length} content, ${mem.episodes.length} episodes, ${mem.users.length} users`);
      return true;
    }

    // Legacy fallback: read old single state_v1 snapshot (if any) and import it idempotently.
    const legacy = await d1.prepare("SELECT key,value FROM app_store WHERE key='state_v1'").all();
    const row = legacy.results && legacy.results[0];
    if (row && row.value) {
      const state = JSON.parse(row.value);
      if (hasMeaningfulState(state)) {
        applyStateSnapshot(state);
        await importStateToD1(d1, state);
        _durableSourceLoaded = true;
        _d1HasAnyState = true;
        console.log('[D1] Imported legacy state_v1 into per-record tables');
        return true;
      }
    }
    return false;
  } catch (e) {
    console.error('[D1] load failed:', e.message);
    return false;
  }
}

function assertDurableReady(reason) {
  if (IS_WORKERS && _initState !== INIT_STATE_APPLICATION_READY) {
    throw new Error('Durable storage not initialized (state=' + _initState + '): ' + (reason || 'write'));
  }
  if (IS_WORKERS && _initState === INIT_STATE_IMPORT_IN_PROGRESS) {
    throw new Error('Durable storage initialization in progress: partial init cannot accept writes. (' + (reason || 'write') + ')');
  }
}

async function persistCritical(reason, writeFn) {
  assertDurableReady(reason);
  const d1 = await ensureD1();
  if (IS_WORKERS) {
    if (!d1) throw new Error('D1 binding unavailable (' + (reason || 'write') + ')');
    try {
      await writeFn(d1);
      _d1HasAnyState = true;
      return true;
    } catch (e) {
      throw new Error('D1 write failed (' + (reason || 'write') + '): ' + e.message);
    }
  }
  // Local/non-worker dev: persist to D1 if bound, otherwise keep in-memory behavior.
  if (d1) {
    try { await writeFn(d1); _d1HasAnyState = true; } catch (e) { console.error('[D1] write failed:', e.message); }
  }
  return true;
}

async function allocateId(name) {
  if (!IS_WORKERS) return nextId(name);
  assertDurableReady('id allocation:' + name);
  const d1 = await ensureD1();
  if (!d1) throw new Error('D1 binding unavailable (id allocation)');
  const res = await d1.batch([stmtAllocCounter(d1, name)]);
  const id = Number(res && res[0] && res[0].results && res[0].results[0] && res[0].results[0].value);
  if (!id) throw new Error('D1 atomic ID allocation failed (' + name + ')');
  return id;
}

// Simple in-memory cache for content queries (30s)
const _cache = {};
function cacheGet(key) { const c = _cache[key]; if (!c) return null; if (Date.now() - c.ts < 30000) return c.val; delete _cache[key]; return null; }
function cacheSet(key, val) { _cache[key] = { val, ts: Date.now() }; }
function cacheClear(prefix) { for (const k of Object.keys(_cache)) { if (!prefix || k.startsWith(prefix)) delete _cache[k]; } }

function tryParse(json) { try { return JSON.parse(json); } catch { return json; } }

// Hide soft-deleted content from listings but preserve records in D1.
function filterDeleted(arr) { return arr.filter(c => !c.deleted); }
function normalizeContent(c) { return { ...c, genres: Array.isArray(c.genres) ? c.genres : tryParse(c.genres) }; }

// ensure camelCase stored objects get snake_case shapes for routes
function userFromDoc(d) {
  return {
    id: d.id ?? d.sqliteId, name: d.name || '', email: d.email || '',
    password: d.password || '', google_id: d.googleId || '',
    role: d.role || 'user', avatar: d.avatar || '',
    plan: d.plan || 'free', plan_chosen: d.planChosen ? 1 : 0,
    banned: d.banned ? 1 : 0,
    joined_at: d.joinedAt ? new Date(d.joinedAt).toISOString() : new Date().toISOString(),
    last_active: d.lastActiveAt ? new Date(d.lastActiveAt).toISOString() : new Date().toISOString(),
    watch_time: d.watchTime || 0, devices: d.devices || 1,
  };
}
function contentFromDoc(d) {
  return {
    id: d.id ?? d.sqliteId, tmdb_id: d.tmdbId, title: d.title || '',
    type: d.type || 'movie', genre: d.genre || '', genres: d.genres || [],
    year: d.year || 0, rating: d.rating || 0, vote_count: d.voteCount || 0,
    duration: d.duration || '', description: d.description || '',
    poster: d.poster || '', backdrop: d.backdrop || '',
    video_url: d.videoUrl || '', video_type: d.videoType || 'mp4',
    trailer_key: d.trailerKey || '', cast: d.cast || '', director: d.director || '',
    language: d.language || 'en', popularity: d.popularity || 0,
    release_date: d.releaseDate || '', seasons: d.seasons || 0,
    episodes_count: d.episodesCount || 0, premium: d.premium ? 1 : 0,
    badge: d.badge || '',
    created_at: d.createdAt ? new Date(d.createdAt).toISOString() : new Date().toISOString(),
    updated_at: d.updatedAt ? new Date(d.updatedAt).toISOString() : new Date().toISOString(),
  };
}

// ---- Initialization state management ----
async function getInitState(d1) {
  if (!d1) return INIT_STATE_UNINITIALIZED;
  try {
    const res = await d1.prepare("SELECT value FROM app_init_state WHERE key='init_state'").all();
    if (res.results && res.results[0]) return res.results[0].value;
  } catch (e) {
    // Table may not exist yet
  }
  return INIT_STATE_UNINITIALIZED;
}

async function setInitState(d1, state) {
  if (!d1) throw new Error('D1 binding unavailable for init state');
  try {
    await d1.prepare(
      "INSERT INTO app_init_state(key,value,updated_at) VALUES('init_state',?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at"
    ).bind(state, new Date().toISOString()).run();
  } catch (e) {
    throw new Error('Failed to write init state: ' + e.message);
  }
}

async function init() {
  let d1Loaded = false;
  // 1) Load durable local/edge state from D1 when available (Cloudflare Workers).
  try {
    d1Loaded = await loadFromD1();
  } catch (e) {
    console.error('[DB] D1 load error:', e.message);
  }

  // Read init state from D1 to determine if we've already initialized
  const d1 = await ensureD1();
  if (d1) {
    _initState = await getInitState(d1);
    console.log('[DB] Init state from D1: ' + _initState);
  }

  // 2) Load from MongoDB when available (primary external DB).
  const mongo = getMongo();
  let connected = false;
  try {
    const mdb = await mongo.getDb();
    if (mdb) connected = true;
  } catch(e) { console.error('[DB] MongoDB connection failed at init:', e.message); }

  if (connected) {
    try {
      // If D1 already has meaningful state, do not overwrite it blindly with Mongo.
      // This prevents duplicate/conflicting imports. If D1 is empty, import Mongo once and warm D1.
      const hasD1State = d1Loaded && (mem.content.length || mem.episodes.length || mem.users.some(u => !(u && u.role === 'admin' && (u.email === 'admin@prmovies.com' || u.id === 1))));
      if (!hasD1State && _initState !== INIT_STATE_APPLICATION_READY) {
        // Mark import in progress before any writes — prevents treating partial import as success.
        if (_initState === INIT_STATE_UNINITIALIZED || _initState === INIT_STATE_SCHEMA_READY) {
          await setInitState(d1, INIT_STATE_IMPORT_IN_PROGRESS);
          _initState = INIT_STATE_IMPORT_IN_PROGRESS;
        }
        await fillFromMongo();
        _durableSourceLoaded = true;
        // One-time historical import into per-record D1 tables (idempotent, read-only on Mongo).
        try {
          const d1 = await ensureD1();
          if (d1) { await importStateToD1(d1, serializeState()); _d1HasAnyState = true; }
        } catch (e) { console.error('[DB] D1 historical import failed:', e.message); }
        // Mark import verified only after successful write.
        await setInitState(d1, INIT_STATE_IMPORT_VERIFIED);
        _initState = INIT_STATE_IMPORT_VERIFIED;
      } else {
        _durableSourceLoaded = true;
        _initState = INIT_STATE_IMPORT_VERIFIED;
      }
    } catch(e) { console.error('[DB] fillFromMongo error:', e.message); }
  } else if (IS_WORKERS && !d1Loaded) {
    // Safety: do not initialize/persist an empty production state when D1 has no data
    // and Mongo is unavailable. This avoids locking in an empty DB.
    console.error('[DB] SAFETY: No durable state loaded (D1 empty/unavailable and Mongo unavailable). Refusing to persist empty state.');
    _initState = INIT_STATE_UNINITIALIZED;
    _ready = true;
    return mem;
  }

  // Mark schema ready if not already done.
  if (_initState === INIT_STATE_UNINITIALIZED) {
    await setInitState(d1, INIT_STATE_SCHEMA_READY);
    _initState = INIT_STATE_SCHEMA_READY;
  }

  // Only seed admin when application is fully ready — never on an empty Worker database.
  if (_initState === INIT_STATE_IMPORT_VERIFIED || _initState === INIT_STATE_APPLICATION_READY) {
    seedAdmin();
    _initState = INIT_STATE_APPLICATION_READY;
    await setInitState(d1, INIT_STATE_APPLICATION_READY);
  } else {
    console.error('[DB] Init state not ready for admin seeding: ' + _initState);
  }

  // Do NOT auto-persist seeded/empty state. Real mutations will persist via persistCritical().

  // Periodic safety net: push in-memory to Mongo every 3 min (Node only; Workers has no long-lived timers)
  if (!IS_WORKERS) {
    setInterval(() => { if (connected) { try { pushAllToMongo(); } catch(e) {} } }, 3 * 60 * 1000);
  }

  _ready = true;
  return mem;
}

async function fillFromMongo() {
  const mongo = getMongo();
  const mdb = await mongo.getDb();
  if (!mdb) return;

  const [users, content, eps, wl, cw, vc, pays, comments, logs, settings, likes, otp] = await Promise.all([
    mdb.collection('users').find({}).toArray(),
    mdb.collection('content').find({}).toArray(),
    mdb.collection('episodes').find({}).toArray(),
    mdb.collection('watchlist').find({}).toArray(),
    mdb.collection('continue_watching').find({}).toArray(),
    mdb.collection('video_configs').find({}).toArray(),
    mdb.collection('payments').find({}).toArray(),
    mdb.collection('comments').find({}).toArray(),
    mdb.collection('activity_logs').find({}).toArray(),
    mdb.collection('settings').find({}).toArray(),
    mdb.collection('user_likes').find({}).toArray(),
    mdb.collection('otp_codes').find({}).toArray(),
  ]);

  mem.users = users.filter(u => !u.deleted).map(userFromDoc);
  // Preserve ALL historical content docs (incl. soft-deleted) in D1; listings hide deleted via filterDeleted().
  mem.content = content.map(contentFromDoc);
  mem.episodes = eps.filter(e => !e.deleted).map(e => ({
    id: e.id ?? e.sqliteId, content_id: e.contentSqliteId, number: e.number || 1, season: e.season || 1,
    title: e.title || '', duration: e.duration || '', description: e.description || '',
    poster: e.poster || '', air_date: e.airDate || '', rating: e.rating || '', video_url: e.videoUrl || '',
    created_at: e.createdAt ? new Date(e.createdAt).toISOString() : new Date().toISOString(),
  }));
  mem.watchlist = wl.map(w => ({
    id: w.id ?? w.sqliteId, user_id: w.userId, content_id: w.contentId, type: w.type || 'watchlist',
    created_at: w.createdAt ? new Date(w.createdAt).toISOString() : new Date().toISOString(),
  }));
  mem.continueWatching = cw.filter(x => !x.deleted).map(x => ({
    id: x.id ?? x.sqliteId, user_id: x.userId, tmdb_id: x.tmdbId, type: x.type || 'movie',
    title: x.title || '', poster: x.poster || '', genre: x.genre || '',
    duration: x.duration || '', progress: x.progress || 0,
    current_time: x.currentTime || 0,
    last_watched: x.lastWatched ? new Date(x.lastWatched).toISOString() : new Date().toISOString(),
  }));
  mem.videoConfigs = new Map();
  vc.forEach(v => mem.videoConfigs.set(v.tmdbId, { tmdb_id: v.tmdbId, ...v, sources: v.sources || {} }));
  mem.payments = pays.map(p => ({
    id: p.id ?? p.sqliteId, user_id: p.userId, amount: p.amount || 0, plan: p.plan || '',
    method: p.method || 'UPI', status: p.status || 'completed',
    transaction_id: p.transactionId || '', date: p.createdAt ? new Date(p.createdAt).toISOString() : new Date().toISOString(),
  }));
  mem.comments = comments.filter(c => !c.deleted).map(c => ({
    id: c.id ?? c.sqliteId, user_id: c.userId, content_id: c.contentId, text: c.text || '',
    likes: c.likes || 0, user_name: c.userName || '',
    created_at: c.createdAt ? new Date(c.createdAt).toISOString() : new Date().toISOString(),
  }));
  mem.logs = logs.map(l => ({
    id: l.id ?? l.sqliteId, type: l.type || '', message: l.message || '', admin: l.metadata?.admin || 'System',
    timestamp: l.createdAt ? new Date(l.createdAt).toISOString() : new Date().toISOString(),
  })).sort((a, b) => (b.id || 0) - (a.id || 0)).slice(0, 200);
  mem.settings = new Map(settings.map(s => [s.key, String(s.value)]));
  mem.userLikes = likes.map(l => ({ user_id: l.userId, content_id: l.contentId, type: l.type || 'like' }));
  mem.otp = otp.map(o => ({
    id: o.id, email: o.email || '', code: o.code || '', purpose: o.purpose || 'login',
    expires_at: o.expiresAt ? new Date(o.expiresAt).toISOString() : new Date().toISOString(),
    used: o.used ? 1 : 0,
  }));

  computeNextIds();

  console.log(`[DB] Loaded from MongoDB: ${mem.users.length} users, ${mem.content.length} content, ${mem.episodes.length} episodes, ${mem.watchlist.length} watchlist, ${mem.continueWatching.length} CW, ${mem.payments.length} payments, ${mem.comments.length} comments`);
}

function computeNextIds() {
  for (const key of ['users', 'content', 'episodes', 'watchlist', 'continue_watching', 'payments', 'comments', 'logs']) {
    const arr = key === 'continue_watching' ? mem.continueWatching : mem[key];
    let max = 0;
    arr.forEach(x => { if (x.id && x.id > max) max = x.id; });
    _nextId[key] = max + 1;
  }
  const maxLike = 0;
  mem.userLikes.forEach(() => {}); // likes keyed by (user,content) no id
  mem.otp.forEach(o => { if (o.id && o.id > maxLike) {} });
}

function nextId(key) { return _nextId[key]++; }

function seedAdmin() {
  const adminEmail = (process.env.ADMIN_EMAIL || 'admin@prmovies.com').toLowerCase();
  const adminPass = process.env.ADMIN_PASSWORD || 'mohit8287819409.0';
  const existing = mem.users.find(u => u.email && u.email.toLowerCase() === adminEmail);
  if (existing || mem.users.some(u => u && u.role === 'admin')) {
    // Preserve existing admin accounts exactly as stored in production data.
    // Never inject a default-password admin when a real admin already exists.
    return;
  }
  if (IS_WORKERS && _durableSourceLoaded) return;
  const hash = bcrypt.hashSync(adminPass, 10);
  const now = new Date().toISOString();
  const admin = {
    id: nextId('users'), name: 'Admin', email: adminEmail, password: hash,
    google_id: '', role: 'admin', avatar: 'A', plan: 'premium', plan_chosen: 0,
    banned: 0, joined_at: now, last_active: now, watch_time: 0, devices: 1,
  };
  mem.users.push(admin);
  console.log('[DB] Seeded admin user');
}

// Debounced no-op save — kept for API compatibility (no local file on serverless)
let saveTimeout = null;
function save() { if (saveTimeout) return; saveTimeout = setTimeout(() => { saveTimeout = null; }, 500); }
function saveNow() {}

function getDb() { return mem; }

// ===== USERS =====
const users = {
  findById(id) { return mem.users.find(u => u.id === Number(id)) || null; },
  findByEmail(email) {
    if (!email) return null;
    return mem.users.find(u => u.email && u.email.toLowerCase() === String(email).toLowerCase()) || null;
  },
  async create({ name, email, password = '', google_id = '', role = 'user', avatar = '', plan = 'free' }) {
    if (this.findByEmail(email)) return null;
    const now = new Date().toISOString();
    const user = {
      id: nextId('users'), name, email, password, google_id, role, avatar: avatar || (name ? name.charAt(0).toUpperCase() : ''),
      plan, plan_chosen: 0, banned: 0, joined_at: now, last_active: now, watch_time: 0, devices: 1,
    };
    mem.users.push(user);
    try { await persistCritical('user.create', async db => { await stmtUpsertUser(db, user).run(); }); }
    catch (e) { 
      const idx = mem.users.indexOf(user);
      if (idx !== -1) mem.users.splice(idx, 1);
      throw e; 
    }
    if (!IS_WORKERS) { getMongo()?.syncUser(user).catch(() => {}); }
    return user;
  },
  updateLastActive(id) {
    const u = this.findById(id);
    if (!u) return;
    u.last_active = new Date().toISOString();
    (async () => {
      try { await persistCritical('user.updateLastActive', async db => { await stmtUpsertUser(db, u).run(); }); }
      catch (e) { /* non-critical */ }
    })();
    if (!IS_WORKERS) { getMongo()?.syncUser(u).catch(() => {}); }
  },
  count() { return mem.users.length; },
  premiumCount() { return mem.users.filter(u => u.plan === 'premium').length; },
  all() { return [...mem.users].sort((a, b) => b.id - a.id); },
  getAll() { return this.all(); },
  async update(id, data) {
    const u = this.findById(id);
    if (!u) return;
    const before = { ...u };
    for (const [k, v] of Object.entries(data)) {
      if (k === 'id' || v === undefined) continue;
      if (k === 'genres') continue;
      u[k] = v;
    }
    try { await persistCritical('user.update', async db => { await stmtUpsertUser(db, u).run(); }); }
    catch (e) { Object.assign(u, before); throw e; }
    if (!IS_WORKERS) { getMongo()?.syncUser(u).catch(() => {}); }
  },
  async delete(id) {
    const idx = mem.users.findIndex(u => u.id === Number(id));
    if (idx === -1) return;
    const removed = mem.users[idx];
    mem.users.splice(idx, 1);
    try {
      await persistCritical('user.delete', async db => { await db.prepare('DELETE FROM app_users WHERE id=?1').bind(Number(id)).run(); });
    } catch (e) {
      mem.users.splice(idx, 0, removed);
      throw e;
    }
    mem.watchlist = mem.watchlist.filter(w => w.user_id !== Number(id));
    mem.continueWatching = mem.continueWatching.filter(cw => cw.user_id !== Number(id));
    mem.comments = mem.comments.filter(c => c.user_id !== Number(id));
    mem.payments = mem.payments.filter(p => p.user_id !== Number(id));
    mem.userLikes = mem.userLikes.filter(l => l.user_id !== Number(id));
    if (!IS_WORKERS) { getMongo()?.deleteUser(id).catch(() => {}); }
  }
};

// ===== CONTENT =====
const content = {
  findById(id) {
    const item = mem.content.find(c => c.id === Number(id));
    if (!item) return null;
    return { ...item, genres: Array.isArray(item.genres) ? item.genres : tryParse(item.genres) };
  },
  findByTmdbId(tmdbId, type) {
    const item = mem.content.find(c => c.tmdb_id === Number(tmdbId) && c.type === type);
    if (!item) return null;
    return { ...item, genres: Array.isArray(item.genres) ? item.genres : tryParse(item.genres) };
  },
  async upsert(data) {
    let existing = this.findByTmdbId(data.tmdb_id, data.type);
    if (existing) {
      await this.update(existing.id, data);
      return existing.id;
    }
    const now = new Date().toISOString();
    const id = await allocateId('content');
    const item = {
      id, tmdb_id: data.tmdb_id, title: data.title || '', type: data.type || 'movie',
      genre: data.genre || '', genres: data.genres || [], year: data.year || 0, rating: data.rating || 0,
      vote_count: data.vote_count || 0, duration: data.duration || '', description: data.description || '',
      poster: data.poster || '', backdrop: data.backdrop || '', video_url: data.video_url || '',
      video_type: data.video_type || 'mp4', trailer_key: data.trailer_key || '', cast: data.cast || '',
      director: data.director || '', language: data.language || 'en', popularity: data.popularity || 0,
      release_date: data.release_date || '', seasons: data.seasons || 0, episodes_count: data.episodes_count || 0,
      premium: data.premium ? 1 : 0, badge: data.badge || '', created_at: now, updated_at: now,
    };
    await persistCritical('content.upsert', async db => {
      await db.batch([stmtBumpCounter(db, 'content', id), stmtUpsertContent(db, item)]);
    });
    mem.content.push(item);
    cacheClear('content');
    if (!IS_WORKERS) {
      const mongo = getMongo();
      const mdb = mongo ? await mongo.getDb().catch(() => null) : null;
      if (mdb) await mdb.collection('content').updateOne(
        { sqliteId: item.id }, { $set: { ...contentToDoc(item) }, $setOnInsert: { createdAt: new Date() } }, { upsert: true }
      ).catch(() => {});
    }
    return item.id;
  },
  search(query, limit = 20) {
    const q = String(query || '').toLowerCase();
    return filterDeleted(mem.content)
      .filter(c => !q || c.title?.toLowerCase().includes(q) || c.genre?.toLowerCase().includes(q) || c.cast?.toLowerCase().includes(q) || c.description?.toLowerCase().includes(q))
      .sort((a, b) => (b.rating || 0) - (a.rating || 0) || (b.popularity || 0) - (a.popularity || 0))
      .slice(0, limit)
      .map(normalizeContent);
  },
  list(type, { genre, sort, page = 1, limit = 30 } = {}) {
    let items = type ? filterDeleted(mem.content.filter(c => c.type === type)) : filterDeleted([...mem.content]);
    if (genre) items = items.filter(c => c.genre === genre);
    if (sort === 'rating') items.sort((a, b) => (b.rating || 0) - (a.rating || 0));
    else if (sort === 'year') items.sort((a, b) => (b.year || 0) - (a.year || 0));
    else if (sort === 'az') items.sort((a, b) => String(a.title || '').localeCompare(String(b.title || '')));
    else if (sort === 'new') items.sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0));
    else items.sort((a, b) => (b.popularity || 0) - (a.popularity || 0));
    const total = items.length;
    const start = (page - 1) * limit;
    const pageItems = items.slice(start, start + limit).map(c => ({ ...c, genres: Array.isArray(c.genres) ? c.genres : tryParse(c.genres) }));
    return { items: pageItems, total, page, pages: Math.ceil(total / limit) };
  },
  genres(type) { return [...new Set(mem.content.filter(c => c.genre && c.type === type).map(c => c.genre))]; },
  count(type) { return type ? filterDeleted(mem.content.filter(c => c.type === type)).length : filterDeleted(mem.content).length; },
  async delete(id) {
    const idx = mem.content.findIndex(c => c.id === Number(id));
    if (idx === -1) return;
    const removed = mem.content[idx];
    const removedEpisodes = mem.episodes.filter(e => e.content_id === Number(id));
    const removedWatchlist = mem.watchlist.filter(w => w.content_id === Number(id));
    const removedComments = mem.comments.filter(c => c.content_id === Number(id));
    const removedLikes = mem.userLikes.filter(l => l.content_id === Number(id));
    mem.content.splice(idx, 1);
    mem.episodes = mem.episodes.filter(e => e.content_id !== Number(id));
    mem.watchlist = mem.watchlist.filter(w => w.content_id !== Number(id));
    mem.comments = mem.comments.filter(c => c.content_id !== Number(id));
    mem.userLikes = mem.userLikes.filter(l => l.content_id !== Number(id));
    cacheClear('content');
    try {
      await persistCritical('content.delete', async db => {
        await db.batch([
          db.prepare("DELETE FROM app_content WHERE id=?1").bind(Number(id)),
          db.prepare("DELETE FROM app_episodes WHERE content_id=?1").bind(Number(id)),
        ]);
      });
    } catch (e) {
      mem.content.splice(idx, 0, removed);
      mem.episodes.push(...removedEpisodes);
      mem.watchlist.push(...removedWatchlist);
      mem.comments.push(...removedComments);
      mem.userLikes.push(...removedLikes);
      cacheClear('content');
      throw e;
    }
    if (!IS_WORKERS) {
      const mongo = getMongo();
      if (mongo) await mongo.deleteContent(id).catch(() => {});
    }
  },
  all() {
    const cached = cacheGet('content:all');
    if (cached) return cached;
    const items = filterDeleted(mem.content.slice()).sort((a, b) => b.id - a.id).map(normalizeContent);
    cacheSet('content:all', items);
    return items;
  },
  getAll() { return this.all(); },
  getByType(type) {
    const cacheKey = 'content:type:' + type;
    const cached = cacheGet(cacheKey);
    if (cached) return cached;
    const items = filterDeleted(mem.content.filter(c => c.type === type)).sort((a, b) => b.id - a.id).map(normalizeContent);
    cacheSet(cacheKey, items);
    return items;
  },
  async create(data) {
    const now = new Date().toISOString();
    const id = await allocateId('content');
    const item = {
      id, tmdb_id: data.tmdb_id || null, title: data.title || '', type: data.type || 'movie',
      genre: data.genre || '', genres: data.genres || [], year: data.year || 0, rating: data.rating || 0,
      vote_count: data.vote_count || 0, duration: data.duration || '', description: data.description || '',
      poster: data.poster || '', backdrop: data.backdrop || '', video_url: data.video_url || '',
      video_type: data.video_type || 'mp4', trailer_key: data.trailer_key || '', cast: data.cast || '',
      director: data.director || '', language: data.language || 'en', popularity: data.popularity || 0,
      release_date: data.release_date || '', seasons: data.seasons || 0, episodes_count: data.episodes_count || 0,
      premium: data.premium ? 1 : 0, badge: data.badge || '', created_at: now, updated_at: now,
      subtitle_tracks: Array.isArray(data.subtitle_tracks) ? data.subtitle_tracks : [],
    };
    await persistCritical('content.create', async db => {
      await db.batch([stmtBumpCounter(db, 'content', id), stmtUpsertContent(db, item)]);
    });
    mem.content.push(item);
    cacheClear('content');
    if (!IS_WORKERS) {
      const mongo = getMongo();
      if (mongo) await mongo.syncContent(item).catch(() => {});
    }
    return item.id;
  },
  async update(id, data) {
    const src = mem.content.find(c => c.id === Number(id));
    if (!src) return;
    const before = { ...src };
    for (const [k, v] of Object.entries(data)) {
      if (k === 'id' || v === undefined) continue;
      if (k === 'genres') { src.genres = Array.isArray(v) ? v : []; continue; }
      src[k] = v;
    }
    src.updated_at = new Date().toISOString();
    cacheClear('content');
    try {
      await persistCritical('content.update', async db => {
        await stmtUpsertContent(db, src).run();
      });
    } catch (e) {
      Object.assign(src, before);
      cacheClear('content');
      throw e;
    }
    if (!IS_WORKERS) {
      const mongo = getMongo();
      if (mongo) await mongo.syncContent(src).catch(() => {});
    }
  }
};

function contentToDoc(c) {
  return {
    sqliteId: c.id, tmdbId: c.tmdb_id, title: c.title, type: c.type, genre: c.genre || '',
    genres: c.genres || [], year: c.year || 0, rating: c.rating || 0, voteCount: c.vote_count || 0,
    duration: c.duration || '', description: c.description || '', poster: c.poster || '',
    backdrop: c.backdrop || '', videoUrl: c.video_url || '', videoType: c.video_type || 'mp4',
    trailerKey: c.trailer_key || '', cast: c.cast || '', director: c.director || '',
    language: c.language || 'en', popularity: c.popularity || 0, releaseDate: c.release_date || '',
    seasons: c.seasons || 0, episodesCount: c.episodes_count || 0, premium: !!c.premium,
    badge: c.badge || '', updatedAt: new Date(),
  };
}

// ===== EPISODES =====
const episodes = {
  findByContent(contentId) {
    return mem.episodes.filter(e => e.content_id === Number(contentId)).sort((a, b) => (a.season - b.season) || (a.number - b.number));
  },
  find(contentId, season, number) {
    return mem.episodes.find(e => e.content_id === Number(contentId) && e.season === Number(season) && e.number === Number(number)) || null;
  },
  all() { return mem.episodes.slice(); },
  async upsert(contentId, data) {
    let ep = this.find(contentId, data.season, data.number);
    let before = null;
    let created = false;
    let allocatedId = null;
    if (ep) {
      before = { ...ep };
      ['title', 'duration', 'description', 'poster', 'air_date', 'rating', 'video_url'].forEach(k => { if (data[k] !== undefined) ep[k] = data[k]; });
    } else {
      allocatedId = await allocateId('episodes');
      ep = {
        id: allocatedId, content_id: Number(contentId), number: data.number, season: data.season || 1,
        title: data.title || '', duration: data.duration || '', description: data.description || '',
        poster: data.poster || '', air_date: data.air_date || '', rating: data.rating || '', video_url: data.video_url || '',
        created_at: new Date().toISOString(),
      };
      created = true;
    }
    try {
      await persistCritical('episode.upsert', async db => {
        const stmts = [stmtUpsertEpisode(db, ep)];
        if (created) stmts.unshift(stmtBumpCounter(db, 'episodes', ep.id));
        await db.batch(stmts);
      });
      if (created) mem.episodes.push(ep);
    } catch (e) {
      if (created && allocatedId !== null && _nextId.episodes > allocatedId) _nextId.episodes = allocatedId;
      throw e;
    }
    if (!IS_WORKERS) {
      const mongo = getMongo();
      if (mongo) mongo.syncEpisode(ep, contentId).catch(() => {});
    }
    return ep;
  },
  findById(id) {
    return mem.episodes.find(e => e.id === Number(id)) || null;
  },
  async delete(id) {
    const idx = mem.episodes.findIndex(e => e.id === Number(id));
    if (idx === -1) return;
    const removed = mem.episodes[idx];
    mem.episodes.splice(idx, 1);
    try {
      await persistCritical('episode.delete', async db => {
        await db.prepare("DELETE FROM app_episodes WHERE id=?1").bind(Number(id)).run();
      });
    } catch (e) {
      mem.episodes.splice(idx, 0, removed);
      throw e;
    }
  }
};

// ===== WATCHLIST =====
const watchlist = {
  async get(userId, type = 'watchlist') {
    const d1 = await ensureD1();
    if (!d1) {
      // Fallback to memory when D1 unavailable
      const ids = mem.watchlist.filter(w => w.user_id === Number(userId) && w.type === type)
        .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
        .map(w => w.content_id);
      return mem.content.filter(c => ids.includes(c.id))
        .sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id))
        .map(c => ({ ...c, genres: Array.isArray(c.genres) ? c.genres : tryParse(c.genres) }));
    }
    const rows = await d1.prepare("SELECT content_id FROM app_watchlist WHERE user_id=?1 AND type=?2 ORDER BY created_at DESC").bind(Number(userId), type).all();
    const ids = (rows.results || []).map(r => r.content_id);
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => '?').join(',');
    const items = await d1.prepare(`SELECT id,type,data FROM app_content WHERE id IN (${placeholders})`).bind(...ids).all();
    const contentMap = new Map((items.results || []).map(r => { const c = JSON.parse(r.data); return [c.id, { ...c, genres: Array.isArray(c.genres) ? c.genres : tryParse(c.genres) }]; }));
    return ids.filter(id => contentMap.has(id)).map(id => contentMap.get(id));
  },
  async add(userId, contentId, type = 'watchlist') {
    if (await this.has(userId, contentId, type)) return;
    const id = await allocateId('watchlist');
    const now = new Date().toISOString();
    const d1 = await ensureD1();
    if (!d1) throw new Error('D1 binding unavailable (watchlist.add)');
    try {
      await d1.batch([stmtUpsertWatchlist(d1, { id, user_id: Number(userId), content_id: Number(contentId), type, created_at: now })]);
    } catch (e) {
      throw new Error('D1 write failed (watchlist.add): ' + e.message);
    }
    mem.watchlist.push({ id, user_id: Number(userId), content_id: Number(contentId), type, created_at: now });
    if (!IS_WORKERS) { getMongo()?.syncWatchlist(Number(userId), Number(contentId), type, 'add').catch(() => {}); }
  },
  async remove(userId, contentId, type = 'watchlist') {
    const existed = await this.has(userId, contentId, type);
    if (!existed) return;
    const d1 = await ensureD1();
    if (!d1) throw new Error('D1 binding unavailable (watchlist.remove)');
    try {
      await d1.batch([stmtDeleteWatchlist(d1, Number(userId), Number(contentId), type)]);
    } catch (e) {
      throw new Error('D1 write failed (watchlist.remove): ' + e.message);
    }
    mem.watchlist = mem.watchlist.filter(w => !(w.user_id === Number(userId) && w.content_id === Number(contentId) && w.type === type));
    if (!IS_WORKERS && existed) { getMongo()?.syncWatchlist(Number(userId), Number(contentId), type, 'remove').catch(() => {}); }
  },
  async has(userId, contentId, type = 'watchlist') {
    const d1 = await ensureD1();
    if (!d1) {
      return mem.watchlist.some(w => w.user_id === Number(userId) && w.content_id === Number(contentId) && w.type === type);
    }
    const row = await d1.prepare("SELECT id FROM app_watchlist WHERE user_id=?1 AND content_id=?2 AND type=?3").bind(Number(userId), Number(contentId), type).all();
    return !!(row.results && row.results.length > 0);
  },
  async count(userId, type) {
    const d1 = await ensureD1();
    if (!d1) {
      return mem.watchlist.filter(w => w.user_id === Number(userId) && w.type === type).length;
    }
    const row = await d1.prepare("SELECT COUNT(*) AS n FROM app_watchlist WHERE user_id=?1 AND type=?2").bind(Number(userId), type).all();
    return Number((row.results && row.results[0] && row.results[0].n) || 0);
  }
};

// ===== CONTINUE WATCHING =====
const continueWatching = {
  async get(userId) {
    const d1 = await ensureD1();
    if (!d1) {
      const rows = mem.continueWatching.filter(cw => cw.user_id === Number(userId))
        .sort((a, b) => new Date(b.last_watched) - new Date(a.last_watched));
      const seen = new Set();
      return rows.filter(row => {
        const key = row.tmdb_id + ':' + row.type;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      }).slice(0, 10);
    }
    const rows = await d1.prepare("SELECT id,user_id,tmdb_id,type,title,poster,genre,duration,progress,current_time,last_watched FROM app_continue_watching WHERE user_id=?1 ORDER BY last_watched DESC").bind(Number(userId)).all();
    const items = (rows.results || []).map(r => ({
      id: r.id, user_id: r.user_id, tmdb_id: r.tmdb_id, type: r.type, title: r.title, poster: r.poster, genre: r.genre, duration: r.duration, progress: r.progress, current_time: r.current_time, last_watched: r.last_watched
    }));
    const seen = new Set();
    return items.filter(row => {
      const key = row.tmdb_id + ':' + row.type;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).slice(0, 10);
  },
  async upsert(userId, tmdbId, type, title, poster, genre, duration, progress) {
    const d1 = await ensureD1();
    if (!d1) throw new Error('D1 binding unavailable (continueWatching.upsert)');
    let existing = null;
    try {
      const row = await d1.prepare("SELECT id FROM app_continue_watching WHERE user_id=?1 AND tmdb_id=?2 AND type=?3").bind(Number(userId), Number(tmdbId), type).all();
      existing = row.results && row.results[0] ? row.results[0].id : null;
    } catch (e) {
      throw new Error('D1 read failed (continueWatching.upsert): ' + e.message);
    }
    const now = new Date().toISOString();
    const item = {
      id: existing || await allocateId('continue_watching'),
      user_id: Number(userId),
      tmdb_id: Number(tmdbId),
      type,
      title: title || '',
      poster: poster || '',
      genre: genre || '',
      duration: duration || '',
      progress: progress || 0,
      current_time: 0,
      last_watched: now
    };
    try {
      await d1.batch([stmtUpsertContinueWatching(d1, item)]);
    } catch (e) {
      throw new Error('D1 write failed (continueWatching.upsert): ' + e.message);
    }
    // Update in-memory cache
    const idx = mem.continueWatching.findIndex(x => x.user_id === Number(userId) && x.tmdb_id === Number(tmdbId) && x.type === type);
    if (idx !== -1) mem.continueWatching[idx] = { ...item };
    else mem.continueWatching.push({ ...item });
    if (!IS_WORKERS) { getMongo()?.syncContinueWatching(Number(userId), { tmdb_id: Number(tmdbId), type, title: item.title, poster: item.poster, genre: item.genre, duration: item.duration, progress: item.progress }, 'upsert').catch(() => {}); }
    return item;
  },
  async remove(userId, tmdbId) {
    const d1 = await ensureD1();
    if (!d1) throw new Error('D1 binding unavailable (continueWatching.remove)');
    try {
      await d1.batch([stmtDeleteContinueWatching(d1, Number(userId), Number(tmdbId), 'movie'), stmtDeleteContinueWatching(d1, Number(userId), Number(tmdbId), 'series'), stmtDeleteContinueWatching(d1, Number(userId), Number(tmdbId), 'anime')]);
    } catch (e) {
      throw new Error('D1 write failed (continueWatching.remove): ' + e.message);
    }
    mem.continueWatching = mem.continueWatching.filter(cw => !(cw.user_id === Number(userId) && cw.tmdb_id === Number(tmdbId)));
    if (!IS_WORKERS) { getMongo()?.syncContinueWatching(Number(userId), { tmdb_id: Number(tmdbId) }, 'remove').catch(() => {}); }
  }
};

// ===== VIDEO CONFIGS =====
const videoConfigs = {
  get(tmdbId) {
    const row = mem.videoConfigs.get(Number(tmdbId));
    if (!row) return null;
    return { ...row, sources: row.sources || {} };
  },
  getAll() {
    const map = {};
    mem.videoConfigs.forEach((row, key) => { map[row.tmdb_id != null ? row.tmdb_id : key] = { ...row, sources: row.sources || {} }; });
    return map;
  },
  set(tmdbId, data) {
    mem.videoConfigs.set(Number(tmdbId), { tmdb_id: Number(tmdbId), ...data, sources: data.sources || {} });
    if (IS_WORKERS) return;
    (async () => {
      try {
        const db2 = await getMongo()?.getDb();
        if (db2) await db2.collection('video_configs').updateOne({ tmdbId: Number(tmdbId) }, { $set: { tmdbId: Number(tmdbId), ...data, sources: data.sources || {}, updatedAt: new Date() }, $setOnInsert: { createdAt: new Date() } }, { upsert: true });
      } catch(e) {}
    })();
  },
  remove(tmdbId) {
    mem.videoConfigs.delete(Number(tmdbId));
    if (IS_WORKERS) return;
    (async () => {
      try {
        const db2 = await getMongo()?.getDb();
        if (db2) await db2.collection('video_configs').deleteOne({ tmdbId: Number(tmdbId) });
      } catch(e) {}
    })();
  }
};

// ===== PAYMENTS =====
const payments = {
  add(userId, amount, plan, method = 'UPI', status = 'completed') {
    const txId = 'TXN' + Date.now().toString(36).toUpperCase();
    mem.payments.push({ id: nextId('payments'), user_id: Number(userId), amount, plan, method, status, transaction_id: txId, date: new Date().toISOString() });
    if (!IS_WORKERS) { getMongo()?.syncPayment({ user_id: Number(userId), amount, plan, method, status, transaction_id: txId }).catch(() => {}); }
  },
  all() {
    const pay = mem.payments.slice().sort((a, b) => b.id - a.id);
    return pay.map(p => {
      const u = users.findById(p.user_id);
      return { ...p, user_name: u ? u.name : '' };
    });
  },
  getAll() { return this.all(); },
  total() {
    return mem.payments.filter(p => p.status === 'completed').reduce((s, p) => s + (Number(p.amount) || 0), 0);
  }
};

// ===== COMMENTS =====
const comments = {
  getByContent(contentId) {
    return mem.comments.filter(c => c.content_id === Number(contentId))
      .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
      .map(c => {
        const u = users.findById(c.user_id);
        return { ...c, user_name: c.user_name || (u ? u.name : '') };
      });
  },
  add(userId, contentId, text) {
    const item = { id: nextId('comments'), user_id: Number(userId), content_id: Number(contentId), text: String(text || ''), likes: 0, created_at: new Date().toISOString() };
    mem.comments.push(item);
    const u = users.findById(userId);
    item.user_name = u ? u.name : '';
    if (!IS_WORKERS) { getMongo()?.syncComment(item).catch(() => {}); }
    return item;
  },
  findById(id) {
    const c = mem.comments.find(x => x.id === Number(id));
    if (!c) return null;
    const u = users.findById(c.user_id);
    return { ...c, user_name: c.user_name || (u ? u.name : '') };
  },
  like(id) {
    const c = mem.comments.find(x => x.id === Number(id));
    if (!c) return;
    c.likes = (c.likes || 0) + 1;
    const u = users.findById(c.user_id);
    const item = { ...c, user_name: c.user_name || (u ? u.name : '') };
    if (!IS_WORKERS) { getMongo()?.syncComment(item).catch(() => {}); }
  },
  delete(id, userId) {
    const before = mem.comments.length;
    mem.comments = mem.comments.filter(c => !(c.id === Number(id) && c.user_id === Number(userId)));
    if (!IS_WORKERS && mem.comments.length !== before) { getMongo()?.deleteComment(id).catch(() => {}); }
  },
  count(contentId) { return mem.comments.filter(c => c.content_id === Number(contentId)).length; }
};

// ===== ACTIVITY LOGS =====
const logs = {
  add(type, message, admin = 'System') {
    mem.logs.unshift({ id: nextId('logs'), type, message, admin, timestamp: new Date().toISOString() });
    if (mem.logs.length > 200) mem.logs.length = 200;
    if (!IS_WORKERS) { getMongo()?.logActivity(type, message, null, { admin }).catch(() => {}); }
  },
  all(limit = 100) { return mem.logs.slice(0, limit); },
  getAll() { return this.all(); },
  get(limit = 100) { return this.all(limit); },
  getByType(type, limit = 100) { return mem.logs.filter(l => l.type === type).slice(0, limit); }
};

// ===== SETTINGS =====
const settings = {
  get(key) { const v = mem.settings.get(key); return v === undefined ? null : v; },
  set(key, value) {
    const sv = String(value);
    mem.settings.set(key, sv);
    (async () => {
      try {
        const db2 = await getMongo()?.getDb();
        if (db2) await db2.collection('settings').updateOne({ key }, { $set: { key, value: sv, updatedAt: new Date() } }, { upsert: true });
      } catch(e) {}
    })();
  },
  all() { const obj = {}; mem.settings.forEach((v, k) => { obj[k] = v; }); return obj; }
};

// ===== OTP =====
const otp = {
  create(email, purpose = 'login') {
    const code = String(Math.floor(100000 + Math.random() * 900000));
    const expires = new Date(Date.now() + 10 * 60 * 1000).toISOString();
    mem.otp = mem.otp.filter(o => !(o.email === email && o.purpose === purpose && !o.used));
    mem.otp.push({ id: nextId('logs') + 999999, email, code, purpose, expires_at: expires, used: 0 });
    (async () => {
      try {
        const db2 = await getMongo()?.getDb();
        if (db2) { await db2.collection('otp_codes').deleteMany({ email, purpose }); await db2.collection('otp_codes').insertOne({ email, code, purpose, expiresAt: new Date(expires), used: false }); }
      } catch(e) {}
    })();
    return code;
  },
  verify(email, code, purpose = 'login') {
    const idx = mem.otp.findIndex(o => o.email === email && o.code === code && o.purpose === purpose && !o.used);
    if (idx === -1) return false;
    if (new Date(mem.otp[idx].expires_at) < new Date()) return false;
    mem.otp[idx].used = 1;
    (async () => {
      try {
        const db2 = await getMongo()?.getDb();
        if (db2) await db2.collection('otp_codes').updateOne({ email, code, purpose }, { $set: { used: true } });
      } catch(e) {}
    })();
    return true;
  },
  cleanup() {
    mem.otp = mem.otp.filter(o => !(new Date(o.expires_at) < new Date() || o.used));
    (async () => {
      try {
        const db2 = await getMongo()?.getDb();
        if (db2) await db2.collection('otp_codes').deleteMany({ $or: [{ expiresAt: { $lt: new Date() } }, { used: true }] });
      } catch(e) {}
    })();
  }
};

// ===== USER LIKES =====
const userLikes = {
  async get(userId, contentId) {
    const d1 = await ensureD1();
    if (!d1) {
      const l = mem.userLikes.find(x => x.user_id === Number(userId) && x.content_id === Number(contentId));
      return l ? l.type : null;
    }
    const row = await d1.prepare("SELECT type FROM app_user_likes WHERE user_id=?1 AND content_id=?2").bind(Number(userId), Number(contentId)).all();
    return (row.results && row.results[0]) ? row.results[0].type : null;
  },
  async getCounts(contentId) {
    const d1 = await ensureD1();
    if (!d1) {
      const arr = mem.userLikes.filter(x => x.content_id === Number(contentId));
      return { likes: arr.filter(x => x.type === 'like').length, dislikes: arr.filter(x => x.type === 'dislike').length };
    }
    const likesRow = await d1.prepare("SELECT COUNT(*) AS n FROM app_user_likes WHERE content_id=?1 AND type='like'").bind(Number(contentId)).all();
    const dislikeRow = await d1.prepare("SELECT COUNT(*) AS n FROM app_user_likes WHERE content_id=?1 AND type='dislike'").bind(Number(contentId)).all();
    return {
      likes: Number((likesRow.results && likesRow.results[0] && likesRow.results[0].n) || 0),
      dislikes: Number((dislikeRow.results && dislikeRow.results[0] && dislikeRow.results[0].n) || 0)
    };
  },
  async toggle(userId, contentId, type) {
    const d1 = await ensureD1();
    if (!d1) throw new Error('D1 binding unavailable (userLikes.toggle)');
    const existing = await this.get(userId, contentId);
    if (existing === type) {
      // Remove the like
      try {
        await d1.batch([stmtDeleteUserLike(d1, Number(userId), Number(contentId))]);
      } catch (e) {
        throw new Error('D1 write failed (userLikes.toggle remove): ' + e.message);
      }
      mem.userLikes = mem.userLikes.filter(x => !(x.user_id === Number(userId) && x.content_id === Number(contentId)));
      if (!IS_WORKERS) { getMongo()?.deleteUserLike(Number(userId), Number(contentId)).catch(() => {}); }
    } else {
      // Upsert the like
      const id = await allocateId('userLikes');
      const now = new Date().toISOString();
      const item = { id, user_id: Number(userId), content_id: Number(contentId), type, created_at: now };
      try {
        await d1.batch([stmtUpsertUserLike(d1, item)]);
      } catch (e) {
        throw new Error('D1 write failed (userLikes.toggle add): ' + e.message);
      }
      mem.userLikes = mem.userLikes.filter(x => !(x.user_id === Number(userId) && x.content_id === Number(contentId)));
      mem.userLikes.push({ ...item });
      if (!IS_WORKERS) { getMongo()?.syncUserLike({ user_id: Number(userId), content_id: Number(contentId), type }).catch(() => {}); }
    }
    return this.getCounts(contentId);
  }
};

// ===== PUSH ALL (safety net) =====
async function pushAllToMongo() {
  const mongo = getMongo();
  if (!mongo) return;
  try {
    if (mem.content.length) await mongo.fullSyncContent(mem.content);
    if (mem.users.length) await mongo.fullSyncUsers(mem.users);
    if (mem.episodes.length) await mongo.fullSyncEpisodes(mem.episodes);
    if (mem.watchlist.length) await mongo.fullSyncWatchlist(mem.watchlist);
    if (mem.continueWatching.length) await mongo.fullSyncContinueWatching(mem.continueWatching);
    console.log('[DB] Periodic full push to MongoDB complete');
  } catch(e) { console.error('[DB] pushAllToMongo error:', e.message); }
}

module.exports = {
  init, getDb, save, saveNow, getMongo,
  users, content, episodes, watchlist, continueWatching,
  videoConfigs, payments, comments, logs, settings, otp, userLikes,
};
