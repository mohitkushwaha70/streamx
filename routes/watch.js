const express = require('express');
const router = express.Router();
const db = require('../services/database');

const HF_OUR_DATASET = 'mohit8287kushwaha/Mohit8287kushwahaStreamxvedios';

function cleanUrl(url) {
  if (!url) return '';
  try {
    url = url.replace(/["'`]/g, '').trim();
    const u = new URL(url);
    u.searchParams.delete('download');
    return u.toString();
  } catch(e) {
    return url.replace(/["'`]/g, '').replace(/[?&]download=true/g, '').replace(/\?&/g, '?').replace(/[?&]$/, '').trim();
  }
}

function isOursDataset(url) {
  return url.includes(HF_OUR_DATASET);
}

function toProxyUrl(url) {
  if (!url) return url;
  url = cleanUrl(url);
  if (!url.includes('huggingface.co')) return url;

  if (isOursDataset(url)) {
    let match = url.match(/\/resolve\/main\/(.+)/);
    if (!match) match = url.match(/\/resolve\/(.+)/);
    if (match) return `/stream/${decodeURIComponent(match[1])}`;
    return url;
  }

  return `/stream/hf/${encodeURIComponent(url)}`;
}

router.get('/:type/:id', async (req, res) => {
  const isAdmin = req.session.user ? req.session.user.role === 'admin' : false;

  const { type, id } = req.params;
  const itemId = parseInt(id);
  const ep = parseInt(req.query.ep) || 1;
  const season = parseInt(req.query.season) || 1;

  let item = db.content.findById(itemId);
  if (!item && type) item = db.content.findByTmdbId(itemId, type);
  if (!item) return res.redirect('/');

  if (!isAdmin && item.premium && req.session.user && req.session.user.plan !== 'premium') {
    req.session.error = 'This is premium content. Upgrade to Premium to watch!';
    return res.redirect('/pricing');
  }

  // Check video URL from content record
  let videoUrl = cleanUrl(item.video_url || '');

  // Also check video_configs table (may have been set via admin)
  const videoCfg = db.videoConfigs.get(item.tmdb_id);
  if (videoCfg && videoCfg.sources) {
    const sources = Object.values(videoCfg.sources);
    if (sources.length > 0) {
      videoUrl = toProxyUrl(sources[0]) || videoUrl;
    }
  }

  // Do NOT proxy HuggingFace URLs through Cloudflare Workers.
// Cloudflare Workers blocks outbound fetches returning video/mp4 content type.
// Pass the direct URL (download=true already stripped by cleanUrl) so the
// browser can follow HF's redirect to the CDN which has CORS * and inline disposition.
  if (videoUrl && videoUrl.includes('huggingface.co')) {
    // Keep direct URL - already cleaned by cleanUrl() above
  }

  // Update item with resolved video URL
  item.videoUrl = videoUrl;

  // Track continue watching
  if (req.session.user) {
    const cwType = item.type === 'anime' ? 'anime' : item.type === 'series' ? 'series' : 'movie';
    try {
      await db.continueWatching.upsert(
        req.session.user.id, item.tmdb_id || item.id, cwType,
        item.title, item.poster, item.genre, item.duration || (item.seasons ? item.seasons + ' Seasons' : ''),
        0
      );
    } catch (e) {
      // Non-fatal: continue watching tracking failure should not block playback
    }
  }

  // Load episodes for series
  let episodes = [];
  let currentEpisode = null;
  if (item.type === 'series' || item.type === 'anime') {
    episodes = db.episodes.findByContent(item.id);
    // Clean episode video URLs - strip download=true, keep direct HuggingFace URLs (no proxy on Workers)
    episodes.forEach(e => {
      e.videoUrl = cleanUrl(e.video_url || '');
      // Keep direct HF URL - no proxy on Workers
    });
    currentEpisode = episodes.find(e => e.number === ep) || episodes[0] || null;
    if (currentEpisode) {
      // Use episode video URL if available
      if (currentEpisode.videoUrl) {
        item.videoUrl = currentEpisode.videoUrl;
      }
    }
  }

  // Related content
  const related = db.content.list(item.type, { genre: item.genre, limit: 8 }).items.filter(m => m.id !== item.id);

  // Trending across all types
  const trending = db.content.getAll().sort((a, b) => b.rating - a.rating).slice(0, 8);

  const shareUrl = `${req.protocol}://${req.get('host')}/watch/${item.type}/${item.id}`;

  const userStatus = {};
  if (req.session.user) {
    try {
      userStatus.inWatchlist = await db.watchlist.has(req.session.user.id, item.id, 'watchlist');
      const likeCounts = await db.userLikes.getCounts(item.id);
      userStatus.likes = likeCounts.likes;
      userStatus.dislikes = likeCounts.dislikes;
      userStatus.userLike = await db.userLikes.get(req.session.user.id, item.id);
    } catch (e) {
      userStatus.inWatchlist = false;
      userStatus.likes = 0;
      userStatus.dislikes = 0;
      userStatus.userLike = null;
    }
  }

  // Pass subtitle tracks to player
  const subtitleTracks = Array.isArray(item.subtitle_tracks) ? item.subtitle_tracks : [];

  res.render('player', {
    item, type: item.type, related, episodes, currentEpisode, ep, trending,
    totalSeasons: item.seasons || 1, currentSeason: season, shareUrl,
    streaming: {}, userStatus, subtitleTracks
  });
});

module.exports = router;
