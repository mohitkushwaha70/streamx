/* Focused regression test: Admin Quick Upload renders real HTML, never raw EJS source. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');

const ROOT = path.join(__dirname, '..');
const UPLOAD_VIEW = path.join(ROOT, 'views', 'admin', 'upload.ejs');
let passed = 0;
let failed = 0;

function check(name, fn) {
  try { fn(); console.log('PASS:', name); passed++; }
  catch (e) { console.error('FAIL:', name, '-', e.message); failed++; }
}

/* 1. Encoding check across all EJS templates (UTF-16LE corruption root cause) */
function walkViews(dir) {
  let out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out = out.concat(walkViews(p));
    else if (e.name.endsWith('.ejs')) out.push(p);
  }
  return out;
}
for (const file of walkViews(path.join(ROOT, 'views'))) {
  check('UTF-8 encoding: ' + path.relative(ROOT, file), () => {
    const b = fs.readFileSync(file);
    assert(!b.includes(0), 'contains NUL bytes (UTF-16 corruption)');
    assert(!(b[0] === 0xff && b[1] === 0xfe), 'UTF-16LE BOM present');
    assert(!(b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf), 'UTF-8 BOM present');
  });
}

/* 2. Authenticated Express render of GET /admin/upload and POST /admin/upload */
const created = [{ id: 1, title: 'Existing Sample', type: 'movie', genre: 'Action', rating: 7, premium: 0, poster: '', video_url: 'https://example.com/sample.mp4' }];
const stubDb = {
  content: {
    getAll: () => created.slice(),
    create: async (obj) => { created.push(Object.assign({ id: created.length + 1 }, obj)); return created[created.length - 1]; },
    findById: (id) => created.find(c => c.id === Number(id)) || null,
    update: async () => {},
    delete: async () => {}
  },
  logs: { add: () => {} }
};
const dbModulePath = require.resolve('../services/database');
require.cache[dbModulePath] = { id: dbModulePath, filename: dbModulePath, loaded: true, exports: stubDb };

const app = express();
app.engine('ejs', require('ejs').__express);
app.set('view engine', 'ejs');
app.set('views', path.join(ROOT, 'views'));
app.use(express.urlencoded({ extended: true }));
app.use((req, res, next) => {
  req.session = { user: { id: 1, role: 'admin', name: 'Test Admin' } };
  res.locals.user = req.session.user;
  res.locals.success = req.session.success;
  res.locals.error = req.session.error;
  res.locals.displayTitle = t => t;
  next();
});
app.use('/admin', require('../routes/admin'));

const server = app.listen(0, async () => {
  const port = server.address().port;
  function request(method, pathname, form) {
    return new Promise((resolve, reject) => {
      const body = form ? new URLSearchParams(form).toString() : null;
      const req = http.request({ host: '127.0.0.1', port, method, path: pathname,
        headers: body ? { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) } : {} },
        res => {
          let data = '';
          res.setEncoding('utf8');
          res.on('data', c => data += c);
          res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
        });
      req.on('error', reject);
      if (body) req.write(body);
      req.end();
    });
  }
  try {
    const r = await request('GET', '/admin/upload');
    check('GET /admin/upload status 200', () => assert.strictEqual(r.status, 200));
    check('Content-Type is text/html', () => assert(/text\/html/.test(r.headers['content-type'] || '')));
    check('Body starts with <!DOCTYPE html>', () => assert(r.body.trimStart().startsWith('<!DOCTYPE html>')));
    check('No NUL bytes in response', () => assert(!r.body.includes('\0')));
    check('No raw EJS tags in response', () => {
      assert(!r.body.includes('<%'), 'raw <% found');
      assert(!r.body.includes('<%-'), 'raw <%- found');
      assert(!r.body.includes('&lt;%'), 'escaped &lt;% found');
    });
    check('Original Quick Upload UI present', () => {
      for (const marker of ['upload-card-wrapper', 'id="quickUpload"', 'id="videoUrlInput"',
        'id="uploadBtn"', 'id="filePreview"', 'id="detectedTitle"', 'id="contentType"',
        'id="contentGenre"', 'id="premiumToggle"', '/admin/api/clean-title',
        'Website Content', '<style>', '</style>', '<script>', '</script>']) {
        assert(r.body.includes(marker), 'missing marker: ' + marker);
      }
    });
    check('No bulk upload/import references in page', () => {
      assert(!/bulk[-_ ]?(import|upload|hf)/i.test(r.body), 'bulk reference found');
    });

    const bad = await request('POST', '/admin/upload', { title: 'Bad', videoUrl: 'javascript:alert(1)' });
    check('POST rejects non-http URL', () => assert.strictEqual(bad.status, 302));
    check('POST invalid URL did not persist', () => assert.strictEqual(created.length, 1));

    const ok = await request('POST', '/admin/upload', {
      title: 'Authorized Sample', videoUrl: 'https://huggingface.co/datasets/test/resolve/main/sample.mkv',
      genre: 'Action', type: 'movie', videoType: 'auto', premium: 'on'
    });
    check('POST HF link accepted and persisted', () => {
      assert.strictEqual(ok.status, 302);
      assert.strictEqual(created.length, 2);
      assert.strictEqual(created[1].video_type, 'mkv');
      assert.strictEqual(created[1].premium, 1);
    });

    const after = await request('GET', '/admin/upload');
    check('Website Content table shows uploaded item', () => assert(after.body.includes('Authorized Sample')));
  } catch (e) {
    console.error('FAIL: request sequence -', e.message);
    failed++;
  } finally {
    server.close();
    console.log(`\nRESULT: PASS=${passed} FAIL=${failed}`);
    process.exit(failed ? 1 : 0);
  }
});
