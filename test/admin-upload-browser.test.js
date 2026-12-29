/* Real browser verification of restored Admin Quick Upload page. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const express = require('express');
const { chromium } = require('playwright-core');

const ROOT = path.join(__dirname, '..');
const SHOT_DIR = path.join(ROOT, 'test', 'screenshots');
fs.mkdirSync(SHOT_DIR, { recursive: true });

const created = [{ id: 1, title: 'Existing Sample', type: 'movie', genre: 'Action', rating: 7, premium: 0, poster: '' }];
const stubDb = {
  content: { getAll: () => created.slice(), create: async (o) => { created.push(Object.assign({ id: created.length + 1 }, o)); } },
  logs: { add: () => {} }
};
const dbPath = require.resolve('../services/database');
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: stubDb };

const app = express();
app.engine('ejs', require('ejs').__express);
app.set('view engine', 'ejs');
app.set('views', path.join(ROOT, 'views'));
app.use(express.static(path.join(ROOT, 'public')));
app.use(express.urlencoded({ extended: true }));
app.get('/events', (req, res) => { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.write('\n'); });
const sessionStore = { user: { id: 1, role: 'admin', name: 'Test Admin' } };
app.use((req, res, next) => {
  req.session = sessionStore;
  res.locals.user = sessionStore.user;
  res.locals.success = sessionStore.success;
  res.locals.error = sessionStore.error;
  delete sessionStore.success;
  delete sessionStore.error;
  res.locals.displayTitle = t => t;
  next();
});
app.use('/admin', require('../routes/admin'));

let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) { console.log('PASS:', name); passed++; }
  else { console.error('FAIL:', name, detail || ''); failed++; }
}

(async () => {
  const server = await new Promise(resolve => {
    const s = app.listen(0, () => resolve(s));
  });
  const url = `http://127.0.0.1:${server.address().port}/admin/upload`;
  const browser = await chromium.launch({ headless: true });
  try {
    for (const viewport of [{ width: 1440, height: 900 }, { width: 768, height: 900 }, { width: 390, height: 844 }, { width: 360, height: 780 }]) {
      const ctx = await browser.newContext({ viewport });
      const page = await ctx.newPage();
      const errors = [];
      page.on('pageerror', e => errors.push(String(e)));
      page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
      await page.goto(url, { waitUntil: 'networkidle' });

      const text = await page.evaluate(() => document.body.innerText);
      check(`[${viewport.width}] no raw EJS/CSS source in visible text`,
        !text.includes('<%') && !text.includes('@keyframes') && !text.includes('.upload-card-wrapper {'));
      check(`[${viewport.width}] upload header visible`, await page.locator('.upload-card-header h3').innerText() === 'Upload Video');
      check(`[${viewport.width}] CSS applied (#0B1220 background)`,
        await page.evaluate(() => getComputedStyle(document.querySelector('.upload-page')).backgroundColor) === 'rgb(11, 18, 32)');
      check(`[${viewport.width}] glass card rendered`,
        await page.locator('.upload-card').evaluate(el => getComputedStyle(el).backdropFilter || getComputedStyle(el).webkitBackdropFilter).then(v => /blur/.test(v)));
      check(`[${viewport.width}] no horizontal overflow`,
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
        await page.evaluate(() => document.documentElement.scrollWidth + ' vs ' + window.innerWidth));
      check(`[${viewport.width}] Website Content table visible`, await page.locator('.upload-table-card h3').isVisible());
      check(`[${viewport.width}] console clean`, errors.length === 0, errors.join(' | '));

      if (viewport.width === 1440 || viewport.width === 390) {
        const shot = path.join(SHOT_DIR, `admin-upload-${viewport.width}.png`);
        await page.screenshot({ path: shot, fullPage: true });
        console.log('SCREENSHOT:', shot);
      }

      if (viewport.width === 1440) {
        // Metadata detection via /admin/api/clean-title
        const metaPromise = page.waitForResponse(r => r.url().includes('/admin/api/clean-title'));
        await page.fill('#videoUrlInput', 'https://huggingface.co/datasets/demo/resolve/main/authorized_sample_2025.mp4');
        await metaPromise;
        await page.waitForSelector('#filePreview', { state: 'visible' });
        check('[browser] file preview visible', await page.locator('#filePreview').isVisible());
        check('[browser] detected title populated', (await page.locator('#detectedTitle').innerText()).length > 0);
        check('[browser] hidden title set', (await page.inputValue('#hiddenTitle')).length > 0);

        // Controls
        await page.selectOption('#contentType', 'series');
        check('[browser] type select updates hidden field', await page.inputValue('#hiddenType') === 'series');
        await page.selectOption('#contentGenre', 'Thriller');
        check('[browser] genre select updates hidden field', await page.inputValue('#hiddenGenre') === 'Thriller');
        const before = await page.isChecked('#premiumCheck');
        await page.click('#premiumToggle');
        check('[browser] premium toggle works', await page.isChecked('#premiumCheck') === !before);

        // Loading state on submit (capture synchronously right after submit event)
        const stateAtSubmit = await page.evaluate(() => new Promise(resolve => {
          document.getElementById('quickUpload').addEventListener('submit', () => {
            setTimeout(() => resolve({
              loading: document.getElementById('uploadBtn').classList.contains('loading'),
              disabled: document.getElementById('uploadBtn').disabled
            }), 0);
          }, { once: true });
          document.getElementById('uploadBtn').click();
        }));
        check('[browser] upload button loading state active', stateAtSubmit.loading && stateAtSubmit.disabled, JSON.stringify(stateAtSubmit));
        await page.waitForNavigation({ waitUntil: 'networkidle' });
        check('[browser] success alert shown after upload', await page.locator('.upload-alert-success').isVisible());
        check('[browser] uploaded item appears in Website Content table',
          (await page.locator('.upload-table-card').innerText()).includes('Authorized Sample'));
      }
      await ctx.close();
    }
  } finally {
    await browser.close();
    server.close();
  }
  console.log(`\nRESULT: PASS=${passed} FAIL=${failed}`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('ERROR:', e); process.exit(1); });
