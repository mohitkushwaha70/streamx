// Bounded-memory media pipeline: safe streaming download, signature/MIME checks,
// FFprobe metadata, optional FFmpeg transcoding, remote verification, and real browser playback check.
const fs = require('fs');
const fsp = require('fs').promises;
const crypto = require('crypto');
const { Readable, Transform, pipeline } = require('stream');
const { promisify } = require('util');
const { spawn } = require('child_process');
const { getConfig } = require('./config');
const { assertPublicUrl, fileFingerprint } = require('./security');

const pipelineAsync = promisify(pipeline);
const ALLOWED_MAGIC = new Set(['mp4', 'matroska', 'avi', 'mov']); // hls/xml/html are rejected for direct-file import

async function checkDiskSpace(dir, minFreeBytes) {
  try {
    await fsp.mkdir(dir, { recursive: true });
    if (typeof fsp.statfs !== 'function') return true;
    const st = await fsp.statfs(dir);
    return Number(st.bavail) * Number(st.bsize) >= minFreeBytes;
  } catch (e) {
    return false;
  }
}

async function captureFirstBytes(filePath, length = 512) {
  const fh = await fsp.open(filePath, 'r');
  try {
    const buf = Buffer.alloc(length);
    const { bytesRead } = await fh.read(buf, 0, length, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

function makeProgressTransform({ maxBytes, bandwidthBps, onProgress, signal }) {
  let bytes = 0;
  let start = Date.now();
  let lastReport = start;
  let lastBytes = 0;
  const hash = crypto.createHash('sha256');
  let firstChunk = Buffer.alloc(0);

  const transform = new Transform({
    highWaterMark: 256 * 1024,
    transform(chunk, enc, cb) {
      if (signal && signal.aborted) return cb(new Error('ABORTED'));
      bytes += chunk.length;
      if (bytes > maxBytes) {
        return cb(Object.assign(new Error('Video exceeds MAX_VIDEO_SIZE'), { code: 'VIDEO_TOO_LARGE' }));
      }
      if (firstChunk.length < 512) {
        firstChunk = Buffer.concat([firstChunk, chunk]).subarray(0, 512);
        const magic = fileFingerprint(firstChunk);
        if (!ALLOWED_MAGIC.has(magic)) {
          return cb(Object.assign(new Error('Unsupported or invalid video file signature: ' + magic), { code: 'INVALID_FILE_SIGNATURE' }));
        }
      }
      hash.update(chunk);
      const report = () => {
        const now = Date.now();
        const elapsed = Math.max(1, now - lastReport);
        const speedBps = Math.round(((bytes - lastBytes) * 1000) / elapsed);
        if (typeof onProgress === 'function') onProgress({ bytes, speedBps });
        lastReport = now;
        lastBytes = bytes;
      };
      if (bandwidthBps > 0) {
        const expectedMs = (bytes / bandwidthBps) * 1000;
        const waitMs = Math.max(0, expectedMs - (Date.now() - start));
        if (waitMs > 5) {
          setTimeout(() => { report(); cb(null, chunk); }, Math.min(waitMs, 2000));
          return;
        }
      }
      if (Date.now() - lastReport >= 500) report();
      cb(null, chunk);
    },
    flush(cb) {
      if (signal && signal.aborted) return cb(new Error('ABORTED'));
      if (typeof onProgress === 'function') onProgress({ bytes, speedBps: 0, done: true });
      cb();
    }
  });
  transform.getResult = () => ({
    size: bytes,
    sha256: hash.digest('hex'),
    magic: fileFingerprint(firstChunk),
    elapsedMs: Date.now() - start
  });
  return transform;
}

async function fetchSafe(url, options = {}) {
  const cfg = getConfig();
  const urlGuard = options.urlGuard || assertPublicUrl;
  const doFetch = options.fetchImpl || fetch;
  let current = String(url || '');
  const redirects = [];
  for (let hop = 0; hop <= cfg.MAX_REDIRECTS; hop++) {
    await urlGuard(current);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), options.timeoutMs || cfg.REQUEST_TIMEOUT_MS);
    if (options.signal) {
      if (options.signal.aborted) { clearTimeout(timeout); throw new Error('ABORTED'); }
      options.signal.addEventListener('abort', () => controller.abort(), { once: true });
    }
    try {
      const res = await doFetch(current, {
        method: options.method || 'GET',
        headers: options.headers || {},
        redirect: 'manual',
        signal: controller.signal
      });
      if ([301, 302, 303, 307, 308].includes(res.status)) {
        const loc = res.headers.get('location');
        if (!loc) throw Object.assign(new Error('Redirect without Location header'), { code: 'INVALID_REDIRECT' });
        try { res.body && res.body.cancel().catch(() => {}); } catch (e) {}
        redirects.push(new URL(loc, current).toString());
        current = new URL(loc, current).toString();
        continue;
      }
      clearTimeout(timeout);
      return { response: res, finalUrl: current, redirects };
    } catch (e) {
      clearTimeout(timeout);
      if (e.name === 'AbortError' && !(options.signal && options.signal.aborted)) {
        throw Object.assign(new Error('Source request timed out'), { code: 'TIMEOUT' });
      }
      if (e.code === 'SSRF_BLOCKED' || e.code === 'INVALID_URL' || e.code === 'DNS_FAILURE') throw e;
      if (options.signal && options.signal.aborted) throw new Error('ABORTED');
      throw Object.assign(new Error('Network error: ' + e.message), { code: 'NETWORK_ERROR' });
    }
  }
  throw Object.assign(new Error('Too many redirects'), { code: 'TOO_MANY_REDIRECTS' });
}

function isAllowedMime(mime) {
  const m = String(mime || '').toLowerCase().split(';')[0].trim();
  if (!m || m === 'application/octet-stream' || m === 'binary/octet-stream' || m === 'application/mp4') return true;
  return m.startsWith('video/') || m === 'application/x-mpegurl';
}

async function downloadSource({ sourceUrl, destPath, maxBytes, bandwidthBps, onProgress, signal, expectedSize = 0, urlGuard, fetchImpl }) {
  const cfg = getConfig();
  const { response, redirects } = await fetchSafe(sourceUrl, { method: 'GET', signal, urlGuard, fetchImpl });
  if (!response.ok) {
    throw Object.assign(new Error(`Source returned HTTP ${response.status}`), {
      code: response.status === 404 ? 'SOURCE_NOT_FOUND' : response.status === 403 ? 'SOURCE_FORBIDDEN' : 'SOURCE_HTTP_ERROR'
    });
  }
  const contentType = response.headers.get('content-type') || '';
  if (!isAllowedMime(contentType)) {
    throw Object.assign(new Error('Rejected non-video MIME type: ' + contentType.slice(0, 80)), { code: 'INVALID_MIME' });
  }
  const declared = Number(response.headers.get('content-length') || 0) || expectedSize || 0;
  if (declared > (maxBytes || cfg.MAX_VIDEO_SIZE)) {
    throw Object.assign(new Error('Declared Content-Length exceeds MAX_VIDEO_SIZE'), { code: 'VIDEO_TOO_LARGE' });
  }
  if (!response.body) throw Object.assign(new Error('Empty response body'), { code: 'EMPTY_SOURCE' });

  await fsp.mkdir(require('path').dirname(destPath), { recursive: true });
  const transform = makeProgressTransform({
    maxBytes: maxBytes || cfg.MAX_VIDEO_SIZE,
    bandwidthBps: bandwidthBps === undefined ? cfg.BANDWIDTH_BPS : bandwidthBps,
    onProgress, signal
  });
  const out = fs.createWriteStream(destPath);
  try {
    await pipelineAsync(Readable.fromWeb(response.body), transform, out);
  } catch (e) {
    await fsp.unlink(destPath).catch(() => {});
    throw e;
  }
  return {
    ...transform.getResult(),
    contentType,
    declaredSize: declared,
    indeterminate: declared <= 0,
    redirects: redirects.length
  };
}

function runCommand(cmd, args, { timeoutMs = 120000, signal, maxStderr = 4096 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(Object.assign(new Error(cmd + ' timed out'), { code: 'TIMEOUT' })); }, timeoutMs);
    if (signal) {
      if (signal.aborted) { clearTimeout(timer); child.kill('SIGKILL'); return reject(new Error('ABORTED')); }
      signal.addEventListener('abort', () => { clearTimeout(timer); child.kill('SIGKILL'); }, { once: true });
    }
    child.stdout.on('data', d => { if (stdout.length < 1024 * 1024) stdout += d.toString(); });
    child.stderr.on('data', d => { stderr = (stderr + d.toString()).slice(-maxStderr); });
    child.on('error', err => {
      clearTimeout(timer);
      reject(Object.assign(new Error(`${cmd} unavailable: ${err.message}`), { code: cmd.toUpperCase() + '_UNAVAILABLE' }));
    });
    child.on('close', code => {
      clearTimeout(timer);
      if (code === 0) resolve({ stdout, stderr });
      else reject(Object.assign(new Error(`${cmd} exited with code ${code}: ${stderr.slice(-400)}`), { code: cmd.toUpperCase() + '_FAILED' }));
    });
  });
}

function parseFraction(str) {
  if (!str) return 0;
  const parts = String(str).split('/');
  const num = Number(parts[0]);
  const den = parts.length > 1 ? Number(parts[1]) : 1;
  if (!Number.isFinite(num) || !Number.isFinite(den) || den === 0) return 0;
  return Math.round((num / den) * 1000) / 1000;
}

async function probeFile(filePath) {
  const cfg = getConfig();
  let result;
  try {
    result = await runCommand(cfg.FFPROBE_PATH, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', filePath], { timeoutMs: 120000 });
  } catch (e) {
    return null;
  }
  let data;
  try { data = JSON.parse(result.stdout); } catch (e) { return null; }
  const streams = Array.isArray(data.streams) ? data.streams : [];
  const fmt = data.format || {};
  const video = streams.find(s => s.codec_type === 'video');
  const audio = streams.filter(s => s.codec_type === 'audio');
  const subs = streams.filter(s => s.codec_type === 'subtitle');
  if (!video) return null;
  const width = Number(video.width) || 0;
  const height = Number(video.height) || 0;
  const duration = Number(fmt.duration || video.duration) || 0;
  const bitrate = Number(fmt.bit_rate) || Number(video.bit_rate) || 0;
  const fps = parseFraction(video.avg_frame_rate) || parseFraction(video.r_frame_rate);
  const container = String(fmt.format_name || '').split(',')[0];
  return {
    filename: require('path').basename(filePath),
    size: Number(fmt.size) || 0,
    duration,
    width,
    height,
    resolution: width && height ? `${width}x${height}` : '',
    fps,
    videoCodec: video.codec_name || '',
    audioCodec: audio.length ? audio[0].codec_name : '',
    container,
    bitrate,
    audioTracks: audio.length,
    subtitleTracks: subs.length,
    audioLanguages: audio.map(a => a.tags && a.tags.language).filter(Boolean),
    subtitleLanguages: subs.map(s => s.tags && s.tags.language).filter(Boolean),
    browserCompatible: isBrowserCompatible({ container, videoCodec: video.codec_name || '', audioCodec: audio.length ? audio[0].codec_name : '' })
  };
}

function isBrowserCompatible({ container, videoCodec, audioCodec }) {
  const c = String(container || '').toLowerCase();
  const isMp4Family = c.includes('mp4') || c.includes('mov');
  const v = String(videoCodec || '').toLowerCase();
  const a = String(audioCodec || '').toLowerCase();
  const audioOk = !a || ['aac', 'mp3', 'opus', 'ac3', 'eac3'].includes(a);
  return isMp4Family && v === 'h264' && audioOk;
}

async function transcodeToMp4({ inputPath, outputPath, signal }) {
  const cfg = getConfig();
  const args = [
    '-nostdin', '-hide_banner', '-loglevel', 'error',
    '-i', inputPath, '-map', '0:v:0', '-map', '0:a?', '-map', '0:s?',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '128k', '-c:s', 'mov_text',
    '-movflags', '+faststart', '-y', outputPath
  ];
  await runCommand(cfg.FFMPEG_PATH, args, { timeoutMs: 3600000, signal });
  const st = await fsp.stat(outputPath);
  return { size: st.size, container: 'mp4', videoCodec: 'h264', audioCodec: 'aac', faststart: true };
}

async function verifyRemoteObject({ url, expectedSize, signal, urlGuard, fetchImpl }) {
  let res = await fetchSafe(url, { method: 'HEAD', signal, timeoutMs: 30000, urlGuard, fetchImpl });
  let response = res.response;
  if (response.status === 405 || response.status === 501) {
    res = await fetchSafe(url, { method: 'GET', headers: { Range: 'bytes=0-0' }, signal, timeoutMs: 30000, urlGuard, fetchImpl });
    response = res.response;
    try { response.body && response.body.cancel().catch(() => {}); } catch (e) {}
  }
  const status = response.status;
  const acceptRanges = /bytes/i.test(response.headers.get('accept-ranges') || '');
  let size = Number(response.headers.get('content-length') || 0) || 0;
  const cr = response.headers.get('content-range') || '';
  const crMatch = cr.match(/\/(\d+)\s*$/);
  if (crMatch) size = Number(crMatch[1]);
  const ok = status === 200 || status === 206;
  const sizeMatches = !expectedSize || !size || size === expectedSize;
  return {
    ok: ok && sizeMatches,
    status,
    size,
    acceptsRange: acceptRanges || status === 206,
    sizeMatches,
    finalUrl: res.finalUrl
  };
}

async function verifyBrowserPlayback({ url, chromiumPath, signal }) {
  const cfg = getConfig();
  let chromium;
  try { ({ chromium } = require('playwright-core')); } catch (e) {
    throw Object.assign(new Error('playwright-core not installed'), { code: 'BROWSER_UNAVAILABLE' });
  }
  const exe = chromiumPath || cfg.CHROMIUM_PATH || chromium.executablePath();
  if (!exe || !fs.existsSync(exe)) {
    throw Object.assign(new Error('Chromium binary not found'), { code: 'BROWSER_UNAVAILABLE' });
  }
  const browser = await chromium.launch({ executablePath: exe, headless: true, args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage();
    await page.goto('about:blank');
    const result = await page.evaluate(async (src) => {
      const v = document.createElement('video');
      v.preload = 'auto';
      v.muted = true;
      v.src = src;
      document.body.appendChild(v);
      const wait = (ev, ms) => new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('timeout waiting for ' + ev)), ms);
        v.addEventListener(ev, () => { clearTimeout(t); resolve(); }, { once: true });
        v.addEventListener('error', () => { clearTimeout(t); reject(new Error('media error ' + (v.error && v.error.code))); }, { once: true });
      });
      await wait('loadedmetadata', 30000);
      const meta = { readyState: v.readyState, width: v.videoWidth, height: v.videoHeight, duration: v.duration };
      if (v.readyState < 2) await wait('loadeddata', 20000);
      const seekTarget = Math.min(2, Math.max(0, (v.duration || 10) / 4));
      if (v.duration > 0) {
        v.currentTime = seekTarget;
        await wait('seeked', 20000);
      }
      return { ...meta, afterSeekReadyState: v.readyState, currentTime: v.currentTime, seekTarget };
    }, url);
    if (!result.width || !result.height || !result.duration || result.afterSeekReadyState < 2) {
      throw Object.assign(new Error('Browser playback verification failed: ' + JSON.stringify(result)), { code: 'BROWSER_PLAYBACK_FAILED' });
    }
    return result;
  } finally {
    await browser.close().catch(() => {});
  }
}

async function cleanupTemp(paths) {
  for (const p of paths || []) {
    if (!p) continue;
    try { await fsp.unlink(p); } catch (e) {}
  }
}

async function probeCapabilities() {
  const cfg = getConfig();
  const out = { ffprobe: false, ffmpeg: false };
  for (const [key, cmd] of [['ffprobe', cfg.FFPROBE_PATH], ['ffmpeg', cfg.FFMPEG_PATH]]) {
    try { await runCommand(cmd, ['-version'], { timeoutMs: 5000 }); out[key] = true; } catch (e) {}
  }
  return out;
}

module.exports = {
  checkDiskSpace, captureFirstBytes, downloadSource, fetchSafe,
  probeFile, isBrowserCompatible, transcodeToMp4, verifyRemoteObject,
  verifyBrowserPlayback, cleanupTemp, probeCapabilities, runCommand
};
