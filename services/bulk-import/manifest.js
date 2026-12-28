// Parse and validate bulk import manifests (multiline URLs, CSV, TXT, staged local files).
// Each row is validated independently; one bad row never rejects the batch.
const { normalizeSourceUrl, sourceUrlKey, parseCsv, safeStorageSegment } = require('./security');
const { getConfig, CONTENT_TYPES } = require('./config');
const metadata = require('../metadata');

const CSV_ALIASES = {
  title: ['title', 'name', 'movie', 'video_title', 'video title'],
  source_url: ['source_url', 'sourceurl', 'url', 'video_url', 'videourl', 'link', 'file_url'],
  content_type: ['content_type', 'contenttype', 'type', 'category_type'],
  poster_url: ['poster_url', 'posterurl', 'poster', 'thumbnail', 'image'],
  category: ['category', 'genre', 'genres'],
  language: ['language', 'lang'],
  season: ['season', 'season_number', 'season number'],
  episode: ['episode', 'episode_number', 'episode number'],
  episode_title: ['episode_title', 'episode title'],
  series_title: ['series_title', 'series title', 'show_title'],
  license_reference: ['license_reference', 'licensereference', 'authorization', 'authorization_reference', 'license', 'rights'],
  description: ['description', 'overview', 'synopsis'],
  banner: ['banner', 'backdrop'],
  size_bytes: ['size_bytes', 'size', 'known_size', 'file_size'],
  year: ['year', 'release_year'],
  rating: ['rating', 'score'],
  source_id: ['source_id', 'sourceid', 'external_id']
};

function pick(row, key) {
  const aliases = CSV_ALIASES[key] || [key];
  for (const alias of aliases) {
    if (row[alias] !== undefined && String(row[alias]).trim() !== '') return String(row[alias]).trim();
  }
  return '';
}

function normalizeHeaders(headers) {
  return headers.map(h => String(h || '').trim().toLowerCase().replace(/[\s-]+/g, '_'));
}

function toObject(headers, cells, lineNo) {
  const obj = {};
  const norm = normalizeHeaders(headers);
  // Also keep raw aliases with spaces stripped
  for (let i = 0; i < norm.length; i++) {
    const key = norm[i];
    obj[key] = cells[i] !== undefined ? String(cells[i]).trim() : '';
    obj[key.replace(/_/g, '')] = obj[key];
    obj[key.replace(/_/g, ' ')] = obj[key];
  }
  obj.__line = lineNo;
  return obj;
}

function clampContentType(value, fallback) {
  const v = String(value || '').trim().toLowerCase();
  if (!v) return fallback || 'movie';
  const map = {
    film: 'movie', movies: 'movie', movie: 'movie', original: 'original', originals: 'original',
    series: 'series', show: 'series', tv: 'series', webseries: 'series',
    anime: 'anime', epis: 'episode', episode: 'episode', ep: 'episode'
  };
  return map[v] || (CONTENT_TYPES.includes(v) ? v : (fallback || 'movie'));
}

function positiveInt(value) {
  const n = parseInt(String(value || ''), 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function deriveTitle(url) {
  try {
    const u = new URL(url);
    const base = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || '');
    return metadata.cleanVideoTitle(base || u.hostname);
  } catch (e) {
    return '';
  }
}

function makeEntry(raw, defaults, lineNo, sourceKind) {
  const cfg = getConfig();
  const obj = raw && typeof raw === 'object' ? raw : {};
  const titleFromObj = pick(obj, 'title');
  const sourceRaw = pick(obj, 'source_url') || (typeof raw === 'string' ? raw : '');
  const sourceUrl = normalizeSourceUrl(sourceRaw);
  const sourceType = sourceKind === 'local' ? 'local' : 'url';
  const contentType = clampContentType(pick(obj, 'content_type') || (sourceKind === 'line' ? '' : ''), defaults.contentType);
  const licenseReference = pick(obj, 'license_reference') || defaults.licenseReference || '';
  const knownSizeRaw = pick(obj, 'size_bytes');
  const knownSize = /^\d+$/.test(knownSizeRaw) ? Number(knownSizeRaw) : null;
  const autoTitle = titleFromObj || (defaults.autoMetadata && sourceUrl ? deriveTitle(sourceUrl) : '');

  const entry = {
    rowNumber: lineNo,
    sourceType,
    sourceUrl,
    sourceKey: sourceUrl ? sourceUrlKey(sourceUrl) : '',
    sourceId: pick(obj, 'source_id'),
    title: autoTitle,
    contentType,
    posterUrl: pick(obj, 'poster_url'),
    bannerUrl: pick(obj, 'banner'),
    category: pick(obj, 'category'),
    language: pick(obj, 'language') || defaults.language || '',
    season: positiveInt(pick(obj, 'season')),
    episode: positiveInt(pick(obj, 'episode')),
    episodeTitle: pick(obj, 'episode_title'),
    seriesTitle: pick(obj, 'series_title'),
    description: pick(obj, 'description'),
    year: positiveInt(pick(obj, 'year')),
    rating: Number(pick(obj, 'rating')) || 0,
    licenseReference,
    knownSize,
    stagedToken: pick(obj, 'staged_token') || '',
    valid: true,
    issues: [],
    warnings: [],
    duplicate: null,
    accessible: null
  };

  if (!sourceUrl && sourceType !== 'local') {
    entry.valid = false;
    entry.issues.push('Invalid or missing source URL (http/https only)');
  }
  if (sourceUrl && !sourceUrl.toLowerCase().match(/\.(mp4|m4v|mov|webm|mkv|avi|m2ts|ts)(\?|$|#)/i)) {
    entry.warnings.push('Source extension is not a recognized direct video file; worker will verify signature/MIME');
  }
  if (knownSize !== null && knownSize > cfg.MAX_VIDEO_SIZE) {
    entry.valid = false;
    entry.issues.push('Declared size exceeds MAX_VIDEO_SIZE');
  }
  if (!licenseReference.trim()) {
    entry.valid = false;
    entry.issues.push('Missing authorization / license reference');
  }
  if (!entry.title) {
    entry.warnings.push('Missing title (will be derived from source when auto metadata is enabled)');
  }
  if (!entry.posterUrl) entry.warnings.push('Missing poster URL');
  if ((contentType === 'episode' || contentType === 'series' || contentType === 'anime') && (!entry.season || !entry.episode)) {
    entry.warnings.push('Season/episode number not provided');
  }
  return entry;
}

function parseManifest(payload, defaults = {}) {
  const cfg = getConfig();
  const def = {
    contentType: clampContentType(defaults.contentType, 'movie'),
    language: defaults.language || '',
    licenseReference: String(defaults.licenseReference || '').trim(),
    autoMetadata: defaults.autoMetadata !== false,
    defaultCategory: String(defaults.category || '').trim(),
  };
  const entries = [];
  const format = String(payload.format || 'auto').toLowerCase();

  // Staged local files (uploaded via /stage-files, references by token)
  if (Array.isArray(payload.stagedFiles)) {
    for (const sf of payload.stagedFiles) {
      const token = typeof sf === 'string' ? sf : sf && sf.token;
      if (!token) continue;
      entries.push(makeEntry({
        staged_token: token,
        title: typeof sf === 'object' ? sf.title || '' : '',
        source_url: typeof sf === 'object' ? sf.originalName || '' : '',
        license_reference: typeof sf === 'object' ? sf.licenseReference || '' : '',
        content_type: typeof sf === 'object' ? sf.contentType || '' : '',
        poster_url: typeof sf === 'object' ? sf.posterUrl || '' : ''
      }, def, entries.length + 1, 'local'));
    }
  }

  // CSV manifest
  if (format === 'csv' || (format === 'auto' && typeof payload.csvText === 'string' && payload.csvText.trim())) {
    const rows = parseCsv(String(payload.csvText || ''));
    if (rows.length > 0) {
      const headers = normalizeHeaders(rows[0]);
      const hasHeader = headers.some(h => CSV_ALIASES.source_url.includes(h) || CSV_ALIASES.title.includes(h));
      const body = hasHeader ? rows.slice(1) : rows;
      body.forEach((cells, idx) => {
        const rowObj = hasHeader ? toObject(rows[0], cells, idx + 2) : { source_url: cells[0], title: cells[1] || '' };
        if (!pick(rowObj, 'source_url') && !hasHeader) return;
        entries.push(makeEntry(rowObj, def, hasHeader ? idx + 2 : idx + 1, 'csv'));
      });
    }
  }

  // Multiline URL / TXT input
  const text = String(payload.text || '').trim();
  if (text) {
    const lines = text.split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#'));
    lines.forEach((line, idx) => {
      // Support "URL | Title | license-ref" and "URL , Title , license-ref" TXT formats
      const parts = line.includes('|') ? line.split('|').map(s => s.trim())
        : (line.includes(',') && !line.startsWith('http') ? line.split(',').map(s => s.trim()) : [line]);
      const source = parts[0];
      if (!/^https?:\/\//i.test(source)) {
        // A plain line that is not a URL is an invalid row (reported individually)
        entries.push(makeEntry({ source_url: source, title: parts[1] || '', license_reference: parts[2] || '' }, def, entries.length + 1, 'txt'));
        return;
      }
      entries.push(makeEntry({
        source_url: source,
        title: parts[1] || '',
        license_reference: parts[2] || '',
        content_type: parts[3] || '',
        poster_url: parts[4] || ''
      }, def, entries.length + 1, 'txt'));
    });
  }

  // Apply defaults for category / content type where missing
  for (const e of entries) {
    if (!e.category && def.defaultCategory) e.category = def.defaultCategory;
    if (e.contentType === 'movie' && defaults.contentType && defaults.contentType !== 'mixed') {
      e.contentType = clampContentType(defaults.contentType, 'movie');
    }
  }
  return { entries, format };
}

function detectDuplicates(entries, existingJobKeys = new Map(), existingContent = [], policy = 'skip') {
  const seen = new Map();
  const contentKeys = new Map();
  for (const c of existingContent) {
    if (c.video_url) contentKeys.set(sourceUrlKey(c.video_url), c);
    if (c.title) contentKeys.set(`title:${String(c.title).trim().toLowerCase()}|${c.type}`, c);
  }
  const results = [];
  for (const e of entries) {
    let dup = null;
    if (e.sourceKey && seen.has(e.sourceKey)) {
      const first = seen.get(e.sourceKey);
      dup = { reason: 'DUPLICATE_IN_BATCH', existingRow: first.rowNumber, action: policy };
    } else if (e.sourceKey && existingJobKeys.has(e.sourceKey)) {
      const job = existingJobKeys.get(e.sourceKey);
      dup = { reason: 'DUPLICATE_IN_QUEUE', existingJobId: job.jobId, existingStatus: job.status, action: policy };
    } else if (e.sourceKey && contentKeys.has(e.sourceKey)) {
      dup = { reason: 'EXISTING_CONTENT_URL', contentId: contentKeys.get(e.sourceKey).id, action: policy };
    } else if (e.title && contentKeys.has(`title:${e.title.trim().toLowerCase()}|${e.contentType === 'original' ? 'movie' : e.contentType}`)) {
      dup = { reason: 'EXISTING_CONTENT_TITLE', contentId: contentKeys.get(`title:${e.title.trim().toLowerCase()}|${e.contentType === 'original' ? 'movie' : e.contentType}`).id, action: policy };
    }
    if (dup) {
      e.duplicate = dup;
      if (policy === 'skip') { e.valid = false; e.issues.push('Duplicate: ' + dup.reason); }
      else e.warnings.push('Duplicate: ' + dup.reason + ' (action: ' + policy + ')');
    } else if (e.sourceKey) {
      seen.set(e.sourceKey, e);
    }
    results.push(e);
  }
  return results;
}

function summarize(entries) {
  const counts = {
    total: entries.length,
    valid: 0, invalid: 0, duplicates: 0, missingMetadata: 0,
    missingAuthorization: 0, knownSizeEntries: 0, totalKnownBytes: 0,
    byContentType: {}
  };
  for (const e of entries) {
    if (e.valid) counts.valid++; else counts.invalid++;
    if (e.duplicate) counts.duplicates++;
    if (!e.title || !e.posterUrl) counts.missingMetadata++;
    if (e.issues.some(i => i.includes('authorization'))) counts.missingAuthorization++;
    if (e.knownSize) { counts.knownSizeEntries++; counts.totalKnownBytes += e.knownSize; }
    const t = e.contentType || 'unknown';
    counts.byContentType[t] = (counts.byContentType[t] || 0) + 1;
  }
  return counts;
}

function destinationPath(entry, jobId) {
  const folder = entry.contentType === 'episode' ? 'episodes'
    : entry.contentType === 'series' ? 'series'
    : entry.contentType === 'anime' ? 'anime'
    : 'movies';
  const base = safeStorageSegment(entry.title || entry.sourceUrl || 'video', 60);
  return `prmovies/${folder}/${base}-${String(jobId).replace(/[^a-zA-Z0-9_-]/g, '')}.mp4`;
}

module.exports = { parseManifest, detectDuplicates, summarize, deriveTitle, clampContentType, destinationPath, CSV_ALIASES };
