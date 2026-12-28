// Auto-publishing of verified videos to the authoritative D1 content store.
// On Cloudflare Workers (D1) the standalone Render worker publishes through an
// authenticated internal API on the web app; in a single-process Node environment
// it can publish directly via services/database.js.
const { changeEmitter } = require('../../data/sample');
const { getConfig } = require('./config');
const { redactSecrets } = require('./security');

function formatDuration(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  if (!s) return '';
  const h = Math.floor(s / 3600);
  const m = Math.round((s % 3600) / 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

function cleanTitle(title, fallback) {
  const t = String(title || '').replace(/\.(mp4|mkv|webm|mov|avi)(\?.*)?$/i, '').replace(/[?&]download=true/gi, '').trim();
  return t || fallback || 'Untitled Video';
}

async function applyPublish(payload, db, options = {}) {
  if (!payload || !payload.playbackUrl || !payload.metadata || !(Number(payload.metadata.duration) > 0)) {
    throw Object.assign(new Error('Refusing to publish unverified or broken video'), { code: 'UNVERIFIED_MEDIA' });
  }
  if (Number(payload.contentId) === 10) {
    throw Object.assign(new Error('Content ID 10 is protected and cannot be modified by bulk import'), { code: 'CONTENT_PROTECTED' });
  }
  const m = payload.metadata;
  const contentType = ['movie', 'series', 'anime', 'original', 'episode'].includes(payload.contentType) ? payload.contentType : 'movie';
  const listingType = contentType === 'anime' ? 'anime' : contentType === 'series' ? 'series' : 'movie';
  const title = cleanTitle(payload.title);
  const duration = formatDuration(m.duration);
  const poster = String(payload.posterUrl || '').trim();
  const banner = String(payload.bannerUrl || '').trim();
  const language = String(payload.language || '').trim();
  const genre = String(payload.category || '').trim();
  const description = String(payload.description || '').trim();
  const year = Number(payload.year) || 0;
  const rating = Number(payload.rating) || 0;
  const policy = String(payload.duplicatePolicy || 'skip');

  // Series / Anime episode relationship
  if (contentType === 'episode' || payload.seriesTitle) {
    const seriesTitle = cleanTitle(payload.seriesTitle || title);
    let parent = payload.contentId ? db.content.findById(payload.contentId) : null;
    if (!parent || parent.type !== listingType) {
      parent = db.content.getAll().find(c => c.type === listingType && String(c.title).trim().toLowerCase() === seriesTitle.toLowerCase());
    }
    let parentId;
    if (parent) {
      if (Number(parent.id) === 10) {
        throw Object.assign(new Error('Content ID 10 is protected and cannot be modified by bulk import'), { code: 'CONTENT_PROTECTED' });
      }
      parentId = parent.id;
      const epPatch = { video_url: payload.playbackUrl, duration };
      if (poster) epPatch.poster = poster;
      if (description) epPatch.description = description;
      await db.content.update(parentId, epPatch);
    } else {
      parentId = await db.content.create({
        title: seriesTitle, type: listingType, genre, year, rating,
        poster, backdrop: banner, description, language: language || 'en',
        seasons: Number(payload.season) || 1, video_url: '', video_type: 'mp4'
      });
    }
    const season = Number(payload.season) || 1;
    const number = Number(payload.episode) || 1;
    const ep = await db.episodes.upsert(parentId, {
      season, number,
      title: cleanTitle(payload.episodeTitle || title),
      video_url: payload.playbackUrl,
      duration,
      poster,
      description,
      air_date: year ? String(year) : ''
    });
    if (typeof db.logs?.add === 'function') db.logs.add('content', `Bulk imported episode ${season}x${number}: ${ep.title}`, 'Bulk Import');
    changeEmitter.emit('change', { type: listingType });
    return { contentId: parentId, episodeId: ep.id, action: 'episode_published', listingType };
  }

  // Content ID specified (replace / re-import of authorized existing content)
  if (payload.contentId) {
    const existing = db.content.findById(payload.contentId);
    if (existing) {
      const patch = { video_url: payload.playbackUrl, video_type: 'mp4', duration };
      if (poster && (!existing.poster || policy === 'replace')) patch.poster = poster;
      if (banner && (!existing.backdrop || policy === 'replace')) patch.backdrop = banner;
      if (description && (!existing.description || policy === 'replace')) patch.description = description;
      if (genre && (!existing.genre || policy === 'replace')) patch.genre = genre;
      if (language && (!existing.language || existing.language === 'en')) patch.language = language;
      if (year && !existing.year) patch.year = year;
      if (rating && !existing.rating) patch.rating = rating;
      await db.content.update(existing.id, patch);
      if (typeof db.logs?.add === 'function') db.logs.add('content', `Bulk import updated: ${existing.title}`, 'Bulk Import');
      changeEmitter.emit('change', { type: existing.type || listingType });
      return { contentId: existing.id, action: 'updated', listingType: existing.type || listingType };
    }
  }

  // Idempotency: avoid duplicate listing record on title+type match
  const sameTitle = db.content.getAll().find(c =>
    c.type === listingType && String(c.title).trim().toLowerCase() === title.toLowerCase()
  );
  if (sameTitle) {
    if (policy !== 'replace') {
      return { contentId: sameTitle.id, action: 'existing_preserved', listingType };
    }
    await db.content.update(sameTitle.id, {
      video_url: payload.playbackUrl, video_type: 'mp4', duration,
      ...(poster ? { poster } : {}), ...(banner ? { backdrop: banner } : {})
    });
    changeEmitter.emit('change', { type: listingType });
    return { contentId: sameTitle.id, action: 'updated', listingType };
  }

  const id = await db.content.create({
    title, type: listingType, genre, year, rating,
    poster, backdrop: banner, description,
    video_url: payload.playbackUrl, video_type: 'mp4',
    language: language || 'en', duration
  });
  if (typeof db.logs?.add === 'function') db.logs.add('content', `Bulk imported & published: ${title}`, 'Bulk Import');
  changeEmitter.emit('change', { type: listingType });
  return { contentId: id, action: 'created', listingType };
}

function createPublisher(options = {}) {
  const cfg = getConfig();
  const mode = options.mode || (options.publishUrl || cfg.BULK_PUBLISH_URL ? 'internal-api' : 'local-db');
  const publishUrl = options.publishUrl || cfg.BULK_PUBLISH_URL || '';
  const secret = options.secret || cfg.BULK_WORKER_SECRET || '';
  const db = options.db || require('../database');

  async function publish(payload) {
    if (mode === 'local-db') {
      return applyPublish(payload, db, options);
    }
    if (!publishUrl || !secret || secret.length < 16) {
      throw Object.assign(new Error('Internal publish requires BULK_PUBLISH_URL and BULK_WORKER_SECRET (>=16 chars)'), { code: 'PUBLISH_NOT_CONFIGURED' });
    }
    const url = new URL('/api/admin/bulk-imports/internal/publish', publishUrl).toString();
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Bulk-Worker-Secret': secret
      },
      body: JSON.stringify(payload),
      signal: options.signal || undefined
    });
    const text = await res.text();
    if (!res.ok) {
      throw Object.assign(new Error('Internal publish HTTP ' + res.status + ': ' + redactSecrets(text.slice(0, 200))), {
        code: res.status === 401 || res.status === 403 ? 'PUBLISH_AUTH_FAILED' : 'PUBLISH_FAILED'
      });
    }
    try { return JSON.parse(text); } catch (e) { return { action: 'published' }; }
  }

  return { mode, applyPublish: (payload) => applyPublish(payload, db, options), publish };
}

module.exports = { createPublisher, applyPublish, formatDuration, cleanTitle };
