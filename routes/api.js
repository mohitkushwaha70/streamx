const express = require('express');
const router = express.Router();
const db = require('../services/database');

router.get('/content', (req, res) => {
  const type = req.query.type || '';
  const limit = parseInt(req.query.limit) || 10;
  const exclude = parseInt(req.query.exclude) || 0;
  const sort = req.query.sort || 'recent';

  let opts = { limit, sort: sort === 'rating' ? 'rating' : sort === 'recent' ? 'new' : undefined };
  if (type) opts.genre = undefined;

  const result = db.content.list(type || null, opts);
  let items = result.items;
  if (exclude) items = items.filter(i => i.id !== exclude);

  res.json({ items, total: result.total });
});

router.get('/content/all', (req, res) => {
  const items = db.content.getAll();
  res.json({ items });
});

router.get('/continue-watching', async (req, res) => {
  if (!req.session || !req.session.user) {
    return res.json({ items: [] });
  }
  try {
    const items = await db.continueWatching.get(req.session.user.id);
    res.json({ items });
  } catch (e) {
    res.status(500).json({ error: 'Failed to load continue watching: ' + e.message });
  }
});

router.post('/continue-watching', async (req, res) => {
  if (!req.session || !req.session.user) {
    return res.json({ ok: false });
  }
  const { contentId, type, progress, currentTime } = req.body;
  if (!contentId) return res.json({ ok: false });

  const item = db.content.findById(contentId);
  if (!item) return res.json({ ok: false });

  try {
    await db.continueWatching.upsert(
      req.session.user.id,
      item.tmdb_id || item.id,
      type || item.type,
      item.title,
      item.poster,
      item.genre,
      item.duration || '',
      progress || 0
    );
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

router.delete('/continue-watching/:contentId', async (req, res) => {
  if (!req.session || !req.session.user) {
    return res.status(401).json({ error: 'Login required' });
  }
  const contentId = parseInt(req.params.contentId);
  if (!contentId) return res.status(400).json({ error: 'Invalid content ID' });

  try {
    await db.continueWatching.remove(req.session.user.id, contentId);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ===== COMMENTS =====
router.get('/comments/:contentId', (req, res) => {
  const contentId = parseInt(req.params.contentId);
  if (!contentId) return res.json({ comments: [] });
  const comments = db.comments.getByContent(contentId);
  res.json({ comments });
});

router.post('/comments', (req, res) => {
  if (!req.session || !req.session.user) {
    return res.status(401).json({ error: 'Login required' });
  }
  const { contentId, text } = req.body;
  if (!contentId || !text || !text.trim()) {
    return res.status(400).json({ error: 'Comment text required' });
  }
  const comment = db.comments.add(req.session.user.id, parseInt(contentId), text.trim());
  res.json({ comment });
});

router.post('/comments/:id/like', (req, res) => {
  if (!req.session || !req.session.user) {
    return res.status(401).json({ error: 'Login required' });
  }
  const id = parseInt(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid' });
  db.comments.like(id);
  res.json({ ok: true });
});

router.delete('/comments/:id', (req, res) => {
  if (!req.session || !req.session.user) {
    return res.status(401).json({ error: 'Login required' });
  }
  const id = parseInt(req.params.id);
  db.comments.delete(id, req.session.user.id);
  res.json({ ok: true });
});

router.get('/likes/:contentId', async (req, res) => {
  const contentId = parseInt(req.params.contentId);
  if (!contentId) return res.status(400).json({ error: 'Invalid' });
  try {
    const counts = await db.userLikes.getCounts(contentId);
    let userLike = null;
    if (req.session && req.session.user) {
      userLike = await db.userLikes.get(req.session.user.id, contentId);
    }
    res.json({ ...counts, userLike });
  } catch (e) {
    res.status(500).json({ error: 'Failed to load likes: ' + e.message });
  }
});

router.post('/like-toggle', async (req, res) => {
  if (!req.session || !req.session.user) {
    return res.status(401).json({ error: 'Login required' });
  }
  const { contentId, type } = req.body;
  if (!contentId || !['like', 'dislike'].includes(type)) {
    return res.status(400).json({ error: 'Invalid' });
  }
  try {
    const counts = await db.userLikes.toggle(req.session.user.id, contentId, type);
    const userLike = await db.userLikes.get(req.session.user.id, contentId);
    res.json({ ...counts, userLike });
  } catch (e) {
    res.status(500).json({ error: 'Failed to toggle like: ' + e.message });
  }
});

module.exports = router;
