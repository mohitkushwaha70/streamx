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

// ---- Durable persistence (Cloudflare D1) ----
// D1 is already bound in wrangler.jsonc as DB. We use a small KV table so we can
// persist without destructive schema migrations. This prevents data loss when
// MongoDB is unavailable in Workers or when isolates restart.
const D1_STATE_KEYS = ['users', 'content', 'episodes', 'watchlist', 'continueWatching', 'videoConfigs', 'payments', 'comments', 'logs', 'settings', 'otp', 'userLikes', '_nextId'];
let _d1Ready = false;
let _d1InitPromise = null;
let _durableSourceLoaded = false; // true when D1 meaningful state loaded OR Mongo loaded successfully
let _d1HasAnyState = false;
let _stateMeta = { mongoImported: false, mongoImportPending: false };

function getD1() {
  try {
    const envBridge = require('./env-bridge.cjs');
    const db = envBridge.DB || (typeof globalThis !== 'undefined' && globalThis.__env && globalThis.__env.DB);
    if (db && typeof db.prepare === 'function') return db;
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
      await d1.prepare("CREATE TABLE IF NOT EXISTS app_store (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)").run();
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

function serializeState() {
  const out = { _meta: { ..._stateMeta, savedAt: new Date().toISOString() } };
  for (const k of D1_STATE_KEYS) {
    if (k === '_nextId') out[k] = _nextId;
    else if (k === 'videoConfigs') out[k] = Array.from(mem.videoConfigs.entries());
    else if (k === 'settings') out[k] = Array.from(mem.settings.entries());
    else out[k] = mem[k];
  }
  return out;
}

function hasMeaningfulState(state) {
  if (!state || typeof state !== 'object') return false;
  const contentCount = Array.isArray(state.content) ? state.content.length : 0;
  const episodeCount = Array.isArray(state.episodes) ? state.episodes.length : 0;
  const users = Array.isArray(state.users) ? state.users : [];
  const nonSeedUsers = users.filter(u => !(u && u.role === 'admin' && (u.email === 'admin@prmovies.com' || u.id === 1)));
  return contentCount > 0 || episodeCount > 0 || nonSeedUsers.length > 0;
}

async function loadFromD1() {
  const d1 = await ensureD1();
  if (!d1) return false;
  try {
    const rows = await d1.prepare("SELECT key, value FROM app_store WHERE key IN ('state_v1')").all();
    const row = rows && rows.results && rows.results[0];
    if (!row || !row.value) return false;
    _d1HasAnyState = true;
    const state = JSON.parse(row.value);
    if (!state || typeof state !== 'object') return false;
    if (state._meta && typeof state._meta === 'object') {
      _stateMeta = { mongoImported: !!state._meta.mongoImported, mongoImportPending: !!state._meta.mongoImportPending };
    }
    if (!hasMeaningfulState(state)) {
      console.warn('[D1] Found app_store state but it has no meaningful content; ignoring to avoid blocking Mongo import');
      return false;
    }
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
    _durableSourceLoaded = true;
    console.log('[D1] Loaded persisted state');
    return true;
  } catch (e) {
    console.error('[D1] load failed:', e.message);
    return false;
  }
}

async function persistToD1() {
  const d1 = await ensureD1();
  if (!d1) return false;
  if (IS_WORKERS && !_durableSourceLoaded && !_d1HasAnyState) {
    // Safety: never create the first D1 state from an empty/unverified runtime.
    // D1 and Mongo reads remain available; writes fail loudly instead of silently losing data.
    throw new Error('Durable storage not initialized: historical Mongo data unavailable and D1 has no verified state. Upload blocked for data safety.');
  }
  const now = new Date().toISOString();
  const value = JSON.stringify(serializeState());
  await d1.prepare("INSERT INTO app_store(key,value,updated_at) VALUES(?1,?2,?3) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at")
    .bind('state_v1', value, now).run();
  _d1HasAnyState = true;
  return true;
}

async function persistCritical(reason) {
  const errors = [];
  let d1ok = false;
  try { d1ok = await persistToD1(); } catch (e) { errors.push('D1: ' + e.message); }
  // Best-effort Mongo sync as secondary durable store when configured.
  try {
    const mongo = getMongo();
    if (mongo && typeof mongo.getDb === 'function') {
      const mdb = await mongo.getDb();
      if (mdb) {
        // no-op here; individual sync calls already attempted. Full sync is handled by init safety net.
      }
    }
  } catch (e) {
    // do not fail D1-persisted writes because Mongo is unavailable
  }
  if (!d1ok) {
    const mongo = getMongo();
    let mongoOk = false;
    try { mongoOk = !!(mongo && await mongo.getDb()); } catch (e) {}
    if (!mongoOk) {
      if (IS_WORKERS) {
        throw new Error('Durable save failed (' + (reason || 'write') + ')' + (errors.length ? ': ' + errors.join('; ') : ''));
      }
      // Local/non-worker dev fallback: keep in-memory behavior when no durable store is configured.
      console.warn('[DB] No durable store configured for', reason || 'write', '- using in-memory only');
    }
  }
  return true;
}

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

// Simple in-memory cache for content queries (30s)
const _cache = {};
function cacheGet(key) { const c = _cache[key]; if (!c) return null; if (Date.now() - c.ts < 30000) return c.val; delete _cache[key]; return null; }
function cacheSet(key, val) { _cache[key] = { val, ts: Date.now() }; }
function cacheClear(prefix) { for (const k of Object.keys(_cache)) { if (!prefix || k.startsWith(prefix)) delete _cache[k]; } }

function tryParse(json) { try { return JSON.parse(json); } catch { return json; } }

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

async function init() {
  let d1Loaded = false;
  // 1) Load durable local/edge state from D1 when available (Cloudflare Workers).
  try {
    d1Loaded = await loadFromD1();
  } catch (e) {
    console.error('[DB] D1 load error:', e.message);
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
      if (!hasD1State) {
        await fillFromMongo();
        _durableSourceLoaded = true;
        // Warm D1 with Mongo state for durable Workers reads (non-destructive).
        try { await persistToD1(); _d1HasAnyState = true; } catch (e) { console.error('[DB] D1 warmup failed:', e.message); }
      } else {
        _durableSourceLoaded = true;
      }
    } catch(e) { console.error('[DB] fillFromMongo error:', e.message); }
  } else if (IS_WORKERS && !d1Loaded) {
    // Safety: do not initialize/persist an empty production state when D1 has no data
    // and Mongo is unavailable. This avoids locking in an empty DB.
    console.error('[DB] SAFETY: No durable state loaded (D1 empty/unavailable and Mongo unavailable). Refusing to persist empty state.');
  }

  seedAdmin();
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
  mem.content = content.filter(c => !c.deleted).map(contentFromDoc);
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
  if (existing) {
    // Preserve existing admin accounts exactly as stored in production data.
    return;
  }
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
  create({ name, email, password = '', google_id = '', role = 'user', avatar = '', plan = 'free' }) {
    if (this.findByEmail(email)) return null;
    const now = new Date().toISOString();
    const user = {
      id: nextId('users'), name, email, password, google_id, role, avatar: avatar || (name ? name.charAt(0).toUpperCase() : ''),
      plan, plan_chosen: 0, banned: 0, joined_at: now, last_active: now, watch_time: 0, devices: 1,
    };
    mem.users.push(user);
    getMongo()?.syncUser(user).catch(() => {});
    return user;
  },
  updateLastActive(id) {
    const u = this.findById(id);
    if (!u) return;
    u.last_active = new Date().toISOString();
    getMongo()?.syncUser(u).catch(() => {});
  },
  count() { return mem.users.length; },
  premiumCount() { return mem.users.filter(u => u.plan === 'premium').length; },
  all() { return [...mem.users].sort((a, b) => b.id - a.id); },
  getAll() { return this.all(); },
  update(id, data) {
    const u = this.findById(id);
    if (!u) return;
    for (const [k, v] of Object.entries(data)) {
      if (k === 'id' || v === undefined) continue;
      if (k === 'genres') continue;
      u[k] = v;
    }
    getMongo()?.syncUser(u).catch(() => {});
  },
  delete(id) {
    const idx = mem.users.findIndex(u => u.id === Number(id));
    if (idx === -1) return;
    mem.users.splice(idx, 1);
    mem.watchlist = mem.watchlist.filter(w => w.user_id !== Number(id));
    mem.continueWatching = mem.continueWatching.filter(cw => cw.user_id !== Number(id));
    mem.comments = mem.comments.filter(c => c.user_id !== Number(id));
    mem.payments = mem.payments.filter(p => p.user_id !== Number(id));
    mem.userLikes = mem.userLikes.filter(l => l.user_id !== Number(id));
    getMongo()?.deleteUser(id).catch(() => {});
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
    const item = {
      id: nextId('content'), tmdb_id: data.tmdb_id, title: data.title || '', type: data.type || 'movie',
      genre: data.genre || '', genres: data.genres || [], year: data.year || 0, rating: data.rating || 0,
      vote_count: data.vote_count || 0, duration: data.duration || '', description: data.description || '',
      poster: data.poster || '', backdrop: data.backdrop || '', video_url: data.video_url || '',
      video_type: data.video_type || 'mp4', trailer_key: data.trailer_key || '', cast: data.cast || '',
      director: data.director || '', language: data.language || 'en', popularity: data.popularity || 0,
      release_date: data.release_date || '', seasons: data.seasons || 0, episodes_count: data.episodes_count || 0,
      premium: data.premium ? 1 : 0, badge: data.badge || '', created_at: now, updated_at: now,
    };
    mem.content.push(item);
    cacheClear('content');
    const mongo = getMongo();
    const mdb = mongo ? await mongo.getDb().catch(() => null) : null;
    if (mdb) await mdb.collection('content').updateOne(
      { sqliteId: item.id }, { $set: { ...contentToDoc(item) }, $setOnInsert: { createdAt: new Date() } }, { upsert: true }
    ).catch(() => {});
    return item.id;
  },
  search(query, limit = 20) {
    const q = String(query || '').toLowerCase();
    return mem.content
      .filter(c => !q || c.title?.toLowerCase().includes(q) || c.genre?.toLowerCase().includes(q) || c.cast?.toLowerCase().includes(q) || c.description?.toLowerCase().includes(q))
      .sort((a, b) => (b.rating || 0) - (a.rating || 0) || (b.popularity || 0) - (a.popularity || 0))
      .slice(0, limit)
      .map(c => ({ ...c, genres: Array.isArray(c.genres) ? c.genres : tryParse(c.genres) }));
  },
  list(type, { genre, sort, page = 1, limit = 30 } = {}) {
    let items = type ? mem.content.filter(c => c.type === type) : [...mem.content];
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
  count(type) { return type ? mem.content.filter(c => c.type === type).length : mem.content.length; },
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
      await persistCritical('content.delete');
    } catch (e) {
      mem.content.splice(idx, 0, removed);
      mem.episodes.push(...removedEpisodes);
      mem.watchlist.push(...removedWatchlist);
      mem.comments.push(...removedComments);
      mem.userLikes.push(...removedLikes);
      cacheClear('content');
      throw e;
    }
    const mongo = getMongo();
    if (mongo) await mongo.deleteContent(id).catch(() => {});
  },
  all() {
    const cached = cacheGet('content:all');
    if (cached) return cached;
    const items = mem.content.slice().sort((a, b) => b.id - a.id).map(c => ({ ...c, genres: Array.isArray(c.genres) ? c.genres : tryParse(c.genres) }));
    cacheSet('content:all', items);
    return items;
  },
  getAll() { return this.all(); },
  getByType(type) {
    const cacheKey = 'content:type:' + type;
    const cached = cacheGet(cacheKey);
    if (cached) return cached;
    const items = mem.content.filter(c => c.type === type).sort((a, b) => b.id - a.id).map(c => ({ ...c, genres: Array.isArray(c.genres) ? c.genres : tryParse(c.genres) }));
    cacheSet(cacheKey, items);
    return items;
  },
  async create(data) {
    const now = new Date().toISOString();
    const item = {
      id: nextId('content'), tmdb_id: data.tmdb_id || null, title: data.title || '', type: data.type || 'movie',
      genre: data.genre || '', genres: data.genres || [], year: data.year || 0, rating: data.rating || 0,
      vote_count: data.vote_count || 0, duration: data.duration || '', description: data.description || '',
      poster: data.poster || '', backdrop: data.backdrop || '', video_url: data.video_url || '',
      video_type: data.video_type || 'mp4', trailer_key: data.trailer_key || '', cast: data.cast || '',
      director: data.director || '', language: data.language || 'en', popularity: data.popularity || 0,
      release_date: data.release_date || '', seasons: data.seasons || 0, episodes_count: data.episodes_count || 0,
      premium: data.premium ? 1 : 0, badge: data.badge || '', created_at: now, updated_at: now,
    };
    mem.content.push(item);
    cacheClear('content');
    try {
      await persistCritical('content.create');
    } catch (e) {
      // Roll back in-memory insert so admin does not see fake-saved content.
      mem.content = mem.content.filter(c => c.id !== item.id);
      cacheClear('content');
      throw e;
    }
    const mongo = getMongo();
    if (mongo) await mongo.syncContent(item).catch(() => {});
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
      await persistCritical('content.update');
    } catch (e) {
      Object.assign(src, before);
      cacheClear('content');
      throw e;
    }
    const mongo = getMongo();
    if (mongo) await mongo.syncContent(src).catch(() => {});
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
  async upsert(contentId, data) {
    let ep = this.find(contentId, data.season, data.number);
    let before = null;
    let created = false;
    if (ep) {
      before = { ...ep };
      ['title', 'duration', 'description', 'poster', 'air_date', 'rating', 'video_url'].forEach(k => { if (data[k] !== undefined) ep[k] = data[k]; });
    } else {
      ep = {
        id: nextId('episodes'), content_id: Number(contentId), number: data.number, season: data.season || 1,
        title: data.title || '', duration: data.duration || '', description: data.description || '',
        poster: data.poster || '', air_date: data.air_date || '', rating: data.rating || '', video_url: data.video_url || '',
        created_at: new Date().toISOString(),
      };
      mem.episodes.push(ep);
      created = true;
    }
    try {
      await persistCritical('episode.upsert');
    } catch (e) {
      if (created) mem.episodes = mem.episodes.filter(x => x.id !== ep.id);
      else if (before) Object.assign(ep, before);
      throw e;
    }
    const mongo = getMongo();
    if (mongo) mongo.syncEpisode(ep, contentId).catch(() => {});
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
      await persistCritical('episode.delete');
    } catch (e) {
      mem.episodes.splice(idx, 0, removed);
      throw e;
    }
  }
};

// ===== WATCHLIST =====
const watchlist = {
  get(userId, type = 'watchlist') {
    const ids = mem.watchlist.filter(w => w.user_id === Number(userId) && w.type === type)
      .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
      .map(w => w.content_id);
    return mem.content.filter(c => ids.includes(c.id))
      .sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id))
      .map(c => ({ ...c, genres: Array.isArray(c.genres) ? c.genres : tryParse(c.genres) }));
  },
  add(userId, contentId, type = 'watchlist') {
    if (this.has(userId, contentId, type)) return;
    mem.watchlist.push({ id: nextId('watchlist'), user_id: Number(userId), content_id: Number(contentId), type, created_at: new Date().toISOString() });
    getMongo()?.syncWatchlist(Number(userId), Number(contentId), type, 'add').catch(() => {});
  },
  remove(userId, contentId, type = 'watchlist') {
    const before = mem.watchlist.length;
    mem.watchlist = mem.watchlist.filter(w => !(w.user_id === Number(userId) && w.content_id === Number(contentId) && w.type === type));
    if (mem.watchlist.length !== before) getMongo()?.syncWatchlist(Number(userId), Number(contentId), type, 'remove').catch(() => {});
  },
  has(userId, contentId, type = 'watchlist') {
    return mem.watchlist.some(w => w.user_id === Number(userId) && w.content_id === Number(contentId) && w.type === type);
  },
  count(userId, type) {
    return mem.watchlist.filter(w => w.user_id === Number(userId) && w.type === type).length;
  }
};

// ===== CONTINUE WATCHING =====
const continueWatching = {
  get(userId) {
    const rows = mem.continueWatching.filter(cw => cw.user_id === Number(userId))
      .sort((a, b) => new Date(b.last_watched) - new Date(a.last_watched));
    const seen = new Set();
    return rows.filter(row => {
      const key = row.tmdb_id + ':' + row.type;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).slice(0, 10);
  },
  upsert(userId, tmdbId, type, title, poster, genre, duration, progress) {
    let cw = mem.continueWatching.find(x => x.user_id === Number(userId) && x.tmdb_id === Number(tmdbId) && x.type === type);
    const now = new Date().toISOString();
    if (cw) {
      cw.title = title || ''; cw.poster = poster || ''; cw.genre = genre || '';
      cw.duration = duration || ''; cw.progress = progress || 0; cw.last_watched = now;
    } else {
      cw = { id: nextId('continue_watching'), user_id: Number(userId), tmdb_id: Number(tmdbId), type, title: title || '', poster: poster || '', genre: genre || '', duration: duration || '', progress: progress || 0, last_watched: now, current_time: 0 };
      mem.continueWatching.push(cw);
    }
    getMongo()?.syncContinueWatching(Number(userId), { tmdb_id: Number(tmdbId), type, title, poster, genre, duration, progress }, 'upsert').catch(() => {});
  },
  remove(userId, tmdbId) {
    const before = mem.continueWatching.length;
    mem.continueWatching = mem.continueWatching.filter(cw => !(cw.user_id === Number(userId) && cw.tmdb_id === Number(tmdbId)));
    if (mem.continueWatching.length !== before) getMongo()?.syncContinueWatching(Number(userId), { tmdb_id: Number(tmdbId) }, 'remove').catch(() => {});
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
    getMongo()?.syncPayment({ user_id: Number(userId), amount, plan, method, status, transaction_id: txId }).catch(() => {});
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
    getMongo()?.syncComment(item).catch(() => {});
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
    getMongo()?.syncComment(item).catch(() => {});
  },
  delete(id, userId) {
    const before = mem.comments.length;
    mem.comments = mem.comments.filter(c => !(c.id === Number(id) && c.user_id === Number(userId)));
    if (mem.comments.length !== before) getMongo()?.deleteComment(id).catch(() => {});
  },
  count(contentId) { return mem.comments.filter(c => c.content_id === Number(contentId)).length; }
};

// ===== ACTIVITY LOGS =====
const logs = {
  add(type, message, admin = 'System') {
    mem.logs.unshift({ id: nextId('logs'), type, message, admin, timestamp: new Date().toISOString() });
    if (mem.logs.length > 200) mem.logs.length = 200;
    getMongo()?.logActivity(type, message, null, { admin }).catch(() => {});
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
  get(userId, contentId) {
    const l = mem.userLikes.find(x => x.user_id === Number(userId) && x.content_id === Number(contentId));
    return l ? l.type : null;
  },
  getCounts(contentId) {
    const arr = mem.userLikes.filter(x => x.content_id === Number(contentId));
    return { likes: arr.filter(x => x.type === 'like').length, dislikes: arr.filter(x => x.type === 'dislike').length };
  },
  toggle(userId, contentId, type) {
    const idx = mem.userLikes.findIndex(x => x.user_id === Number(userId) && x.content_id === Number(contentId));
    if (idx !== -1 && mem.userLikes[idx].type === type) {
      mem.userLikes.splice(idx, 1);
      getMongo()?.deleteUserLike(Number(userId), Number(contentId)).catch(() => {});
    } else {
      if (idx !== -1) mem.userLikes.splice(idx, 1);
      mem.userLikes.push({ user_id: Number(userId), content_id: Number(contentId), type });
      getMongo()?.syncUserLike({ user_id: Number(userId), content_id: Number(contentId), type }).catch(() => {});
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
