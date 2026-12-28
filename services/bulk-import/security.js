// Security helpers for bulk import: SSRF protection, safe CSV parsing/export,
// path safety, and secret redaction.
const dns = require('dns').promises;
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const { getConfig } = require('./config');

const BLOCKED_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.localdomain', '.home.arpa'];
const BLOCKED_HOSTNAMES = new Set([
  'localhost', 'metadata', 'metadata.google.internal', 'instance-data', 'instance-data.ec2.internal'
]);

function isPrivateIpv4(ip) {
  const p = ip.split('.').map(Number);
  if (p.length !== 4 || p.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = p;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51) return true;
  if (a === 203 && b === 0) return true;
  return false;
}

function isPrivateIpv6(ip) {
  const lower = ip.toLowerCase().split('%')[0];
  if (lower.includes('.')) {
    // IPv4-mapped / IPv4-compatible
    const tail = lower.split(':').pop();
    if (isPrivateIpv4(tail)) return true;
  }
  if (lower === '::' || lower === '::1') return true;
  if (/^f[cd][0-9a-f]{2}:/.test(lower)) return true; // fc00::/7 unique local
  if (/^fe[89ab][0-9a-f]:/.test(lower)) return true; // fe80::/10 link-local
  if (/^ff[0-9a-f]{2}:/.test(lower)) return true; // multicast
  if (/^2001:db8:/.test(lower)) return true; // documentation
  return false;
}

function isPrivateIp(ip) {
  const v = net.isIP(ip);
  if (v === 4) return isPrivateIpv4(ip);
  if (v === 6) return isPrivateIpv6(ip);
  return true;
}

function normalizeSourceUrl(raw) {
  if (typeof raw !== 'string') return '';
  let s = raw.trim().replace(/^["'`]+|["'`]+$/g, '').trim();
  if (!s) return '';
  // Remove trailing CSV noise / whitespace
  s = s.replace(/\s+$/, '');
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    u.hash = '';
    u.username = '';
    u.password = '';
    // Strip tracking/download params that do not identify the asset
    for (const key of ['download', 'dl', 'utm_source', 'utm_medium', 'utm_campaign', 'fbclid', 'gclid']) {
      u.searchParams.delete(key);
    }
    u.hostname = u.hostname.toLowerCase();
    return u.toString();
  } catch (e) {
    return '';
  }
}

function sourceUrlKey(raw) {
  const norm = normalizeSourceUrl(raw);
  if (!norm) return '';
  try {
    const u = new URL(norm);
    let pathname = decodeURIComponent(u.pathname).replace(/\/+$/, '').toLowerCase();
    // HF resolve URLs may be /datasets/.../resolve/main/...; keep path + sorted query
    const sortedQuery = Array.from(u.searchParams.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}=${v}`).join('&');
    return `${u.hostname}${pathname}${sortedQuery ? '?' + sortedQuery : ''}`;
  } catch (e) {
    return norm.toLowerCase();
  }
}

async function assertPublicUrl(raw, options = {}) {
  const urlStr = normalizeSourceUrl(raw);
  if (!urlStr) {
    const err = new Error('Invalid or unsupported URL scheme (only http/https allowed)');
    err.code = 'INVALID_URL';
    throw err;
  }
  const u = new URL(urlStr);
  const host = u.hostname.toLowerCase();
  if (BLOCKED_HOSTNAMES.has(host) || BLOCKED_HOST_SUFFIXES.some(s => host.endsWith(s))) {
    const err = new Error('Blocked destination host');
    err.code = 'SSRF_BLOCKED';
    throw err;
  }
  const literalIp = net.isIP(host);
  if (literalIp) {
    if (isPrivateIp(host)) {
      const err = new Error('Blocked private/loopback network address');
      err.code = 'SSRF_BLOCKED';
      throw err;
    }
    return urlStr;
  }
  if (options.allowUnresolved === true) return urlStr;
  let addresses;
  try {
    addresses = await dns.lookup(host, { all: true, verbatim: true });
  } catch (e) {
    const err = new Error('Destination hostname could not be resolved');
    err.code = 'DNS_FAILURE';
    throw err;
  }
  if (!addresses || addresses.length === 0) {
    const err = new Error('Destination hostname has no addresses');
    err.code = 'DNS_FAILURE';
    throw err;
  }
  for (const a of addresses) {
    if (isPrivateIp(a.address)) {
      const err = new Error('Destination resolves to a private/loopback network address');
      err.code = 'SSRF_BLOCKED';
      throw err;
    }
  }
  return urlStr;
}

// RFC 4180 CSV parser, bounded input size, no eval, no prototype pollution.
function parseCsv(text, maxBytes = 5 * 1024 * 1024) {
  if (typeof text !== 'string') return [];
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    const err = new Error('CSV manifest exceeds maximum allowed size');
    err.code = 'MANIFEST_TOO_LARGE';
    throw err;
  }
  let src = text.replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += ch;
    } else {
      if (ch === '"' && field === '') inQuotes = true;
      else if (ch === ',') { row.push(field); field = ''; }
      else if (ch === '\n' || ch === '\r') {
        if (ch === '\r' && src[i + 1] === '\n') i++;
        row.push(field); field = '';
        if (row.some(cell => cell.trim() !== '')) rows.push(row);
        row = [];
      } else field += ch;
    }
  }
  if (inQuotes) {
    const err = new Error('Malformed CSV: unterminated quoted field');
    err.code = 'CSV_MALFORMED';
    throw err;
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    if (row.some(cell => cell.trim() !== '')) rows.push(row);
  }
  return rows;
}

function csvCell(value) {
  let s = value === null || value === undefined ? '' : String(value);
  // Prevent spreadsheet formula injection on export
  if (/^[\s]*[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s.trim())) {
    s = "'" + s;
  }
  if (/[",\r\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
  return s;
}

function toCsv(headers, rows) {
  return [headers.map(csvCell).join(',')].concat(
    rows.map(r => r.map(csvCell).join(','))
  ).join('\r\n') + '\r\n';
}

function safeStorageSegment(value, maxLen = 80) {
  let s = String(value || 'video')
    .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase()
    .slice(0, maxLen);
  if (!s || s === '.' || s === '..') s = 'video';
  if (s.includes('..')) s = s.replace(/\.\.+/g, '.');
  return s;
}

function safeRepoPath(relativePath) {
  const p = String(relativePath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const parts = p.split('/').filter(Boolean);
  if (parts.length === 0 || parts.some(x => x === '.' || x === '..' || x.startsWith('.git'))) return '';
  return parts.join('/');
}

function assertInsideDir(baseDir, targetPath) {
  const base = path.resolve(baseDir);
  const target = path.resolve(targetPath);
  if (target !== base && !target.startsWith(base + path.sep)) {
    const err = new Error('Path traversal detected');
    err.code = 'PATH_TRAVERSAL';
    throw err;
  }
  return target;
}

function redactSecrets(input, extraSecrets = []) {
  let s = typeof input === 'string' ? input : JSON.stringify(input) || '';
  const secrets = [...extraSecrets];
  for (const key of ['HF_TOKEN', 'MONGODB_URI', 'DATABASE_URL', 'MONGO_URL', 'SESSION_SECRET', 'ADMIN_PASSWORD', 'RAZORPAY_KEY_SECRET', 'SMTP_PASS']) {
    const v = getConfig()[key] || process.env[key];
    if (v && v.length > 3) secrets.push(v);
  }
  for (const secret of secrets) {
    if (secret && secret.length > 3) s = s.split(secret).join('[REDACTED]');
  }
  s = s.replace(/hf_[A-Za-z0-9]{16,}/g, '[REDACTED]')
       .replace(/mongodb(?:\+srv)?:\/\/[^\s"'<>]+/gi, '[REDACTED]')
       .replace(/(authorization["']?\s*[:=]\s*["']?)(Bearer\s+)?[A-Za-z0-9._-]{16,}/gi, '$1[REDACTED]');
  return s;
}

function safeLog(obj) {
  try {
    return JSON.parse(redactSecrets(JSON.stringify(obj)));
  } catch (e) {
    return { message: redactSecrets(String(obj)) };
  }
}

function fileFingerprint(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || []);
  if (b.length >= 12 && b.subarray(4, 8).toString('ascii') === 'ftyp') return 'mp4';
  if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'matroska';
  if (b.length >= 12 && b.subarray(0, 4).toString('ascii') === 'RIFF' && b.subarray(8, 12).toString('ascii') === 'AVI ') return 'avi';
  if (b.length >= 8 && b.subarray(4, 8).toString('ascii') === 'ftyp' && b.subarray(8, 12).toString('ascii') === 'qt  ') return 'mov';
  if (b.length >= 7 && b.subarray(0, 7).toString('ascii').toUpperCase() === '#EXTM3U') return 'hls';
  if (b.length >= 5 && b.subarray(0, 5).toString('ascii').toUpperCase() === '<?XML') return 'xml';
  if (b.length >= 5 && (b.subarray(0, 5).toString('ascii').startsWith('<!DOC') || b.subarray(0, 4).toString('ascii').toLowerCase() === '<html')) return 'html';
  return 'unknown';
}

function randomId(prefix = 'id') {
  return `${prefix}_${crypto.randomBytes(8).toString('hex')}${Date.now().toString(36)}`;
}

module.exports = {
  isPrivateIp, isPrivateIpv4, isPrivateIpv6,
  normalizeSourceUrl, sourceUrlKey, assertPublicUrl,
  parseCsv, csvCell, toCsv,
  safeStorageSegment, safeRepoPath, assertInsideDir,
  redactSecrets, safeLog, fileFingerprint, randomId
};
