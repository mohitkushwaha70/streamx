const express = require('express');
const router = express.Router();
const db = require('../services/database');

function isAjax(req) {
  return req.xhr || (req.headers.accept && req.headers.accept.indexOf('json') !== -1);
}

function safeReferer(req, fallback) {
  const ref = req.get('Referrer') || req.get('Referer');
  if (ref && ref.startsWith('/') && !ref.startsWith('//')) return ref;
  return fallback;
}

router.get('/', async (req, res) => {
  if (!req.session.user) return res.redirect('/auth/login');
  const uid = req.session.user.id;
  try {
    const watchlistItems = await db.watchlist.get(uid, 'watchlist');
    const favoriteItems = await db.watchlist.get(uid, 'favorite');
    const savedItems = await db.watchlist.get(uid, 'saved');
    res.render('watchlist', { watchlist: watchlistItems, favorites: favoriteItems, savedItems, tab: 'watchlist' });
  } catch (e) {
    req.session.error = 'Failed to load watchlist: ' + e.message;
    res.redirect('/');
  }
});

router.post('/add', async (req, res) => {
  if (!req.session.user) return isAjax(req) ? res.status(401).json({error:'Login required'}) : res.redirect('/auth/login');
  const { id } = req.body;
  try {
    await db.watchlist.add(req.session.user.id, parseInt(id), 'watchlist');
    if (isAjax(req)) return res.json({ok:true, inList:true});
    res.redirect(safeReferer(req, '/watchlist'));
  } catch (e) {
    if (isAjax(req)) return res.status(500).json({error: e.message});
    req.session.error = 'Failed to add to watchlist: ' + e.message;
    res.redirect(safeReferer(req, '/watchlist'));
  }
});

router.post('/remove', async (req, res) => {
  if (!req.session.user) return isAjax(req) ? res.status(401).json({error:'Login required'}) : res.redirect('/auth/login');
  const { id } = req.body;
  try {
    await db.watchlist.remove(req.session.user.id, parseInt(id), 'watchlist');
    if (isAjax(req)) return res.json({ok:true, inList:false});
    res.redirect(safeReferer(req, '/watchlist'));
  } catch (e) {
    if (isAjax(req)) return res.status(500).json({error: e.message});
    req.session.error = 'Failed to remove from watchlist: ' + e.message;
    res.redirect(safeReferer(req, '/watchlist'));
  }
});

router.post('/favorite/add', async (req, res) => {
  if (!req.session.user) return isAjax(req) ? res.status(401).json({error:'Login required'}) : res.redirect('/auth/login');
  const { id } = req.body;
  try {
    await db.watchlist.add(req.session.user.id, parseInt(id), 'favorite');
    if (isAjax(req)) return res.json({ok:true});
    res.redirect(safeReferer(req, '/watchlist'));
  } catch (e) {
    if (isAjax(req)) return res.status(500).json({error: e.message});
    req.session.error = 'Failed to add favorite: ' + e.message;
    res.redirect(safeReferer(req, '/watchlist'));
  }
});

router.post('/favorite/remove', async (req, res) => {
  if (!req.session.user) return isAjax(req) ? res.status(401).json({error:'Login required'}) : res.redirect('/auth/login');
  const { id } = req.body;
  try {
    await db.watchlist.remove(req.session.user.id, parseInt(id), 'favorite');
    if (isAjax(req)) return res.json({ok:true});
    res.redirect(safeReferer(req, '/watchlist'));
  } catch (e) {
    if (isAjax(req)) return res.status(500).json({error: e.message});
    req.session.error = 'Failed to remove favorite: ' + e.message;
    res.redirect(safeReferer(req, '/watchlist'));
  }
});

router.post('/saved/add', async (req, res) => {
  if (!req.session.user) return isAjax(req) ? res.status(401).json({error:'Login required'}) : res.redirect('/auth/login');
  const { id } = req.body;
  try {
    await db.watchlist.add(req.session.user.id, parseInt(id), 'saved');
    if (isAjax(req)) return res.json({ok:true});
    res.redirect(safeReferer(req, '/watchlist'));
  } catch (e) {
    if (isAjax(req)) return res.status(500).json({error: e.message});
    req.session.error = 'Failed to add saved: ' + e.message;
    res.redirect(safeReferer(req, '/watchlist'));
  }
});

router.post('/saved/remove', async (req, res) => {
  if (!req.session.user) return isAjax(req) ? res.status(401).json({error:'Login required'}) : res.redirect('/auth/login');
  const { id } = req.body;
  try {
    await db.watchlist.remove(req.session.user.id, parseInt(id), 'saved');
    if (isAjax(req)) return res.json({ok:true});
    res.redirect(safeReferer(req, '/watchlist'));
  } catch (e) {
    if (isAjax(req)) return res.status(500).json({error: e.message});
    req.session.error = 'Failed to remove saved: ' + e.message;
    res.redirect(safeReferer(req, '/watchlist'));
  }
});

router.post('/continue/remove', async (req, res) => {
  if (!req.session.user) return isAjax(req) ? res.status(401).json({error:'Login required'}) : res.redirect('/auth/login');
  const { id } = req.body;
  try {
    await db.continueWatching.remove(req.session.user.id, parseInt(id));
    if (isAjax(req)) return res.json({ok:true});
    res.redirect(safeReferer(req, '/'));
  } catch (e) {
    if (isAjax(req)) return res.status(500).json({error: e.message});
    req.session.error = 'Failed to remove continue watching: ' + e.message;
    res.redirect(safeReferer(req, '/'));
  }
});

module.exports = router;
