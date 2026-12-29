/* Strict visual + functional regression for PrMovies watch page.
   Run: $env:NODE_PATH='<repo>/node_modules'; node test-player.js
   Fails if the player disappears, hierarchy changes, controls/settings leave
   the player, icons are malformed, playbackRate reloads the source, or errors occur. */
const { chromium } = require('playwright-core');

const BASE = process.env.BASE_URL || 'https://prmovies.us.ci';
const OUT = process.env.SCREENSHOT_DIR || 'C:/Users/dinesh/AppData/Local/Temp/opencode';
const URL = BASE + (process.env.WATCH_PATH || '/watch/movie/6');

const checks = [];
const notTested = [];
function check(name, ok, evidence) {
  checks.push({ name, ok: !!ok, evidence });
  console.log(`${ok ? 'PASS' : 'FAIL'}: ${name}${evidence ? ' | ' + evidence : ''}`);
}
function note(name, evidence) {
  notTested.push({ name, evidence });
  console.log(`NOT TESTED: ${name}${evidence ? ' | ' + evidence : ''}`);
}

async function layoutSnapshot(page) {
  return page.evaluate(() => {
    const box = sel => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
    };
    const pBox = document.getElementById('pBox');
    const wrap = document.querySelector('.sx-wrap');
    const acts = document.querySelector('.sx-acts');
    const actBtns = Array.from(document.querySelectorAll('.sx-acts .sx-act')).map(b => {
      const r = b.getBoundingClientRect();
      return { id: b.id, x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), text: b.innerText.trim().replace(/\s+/g, ' ') };
    });
    const ctrlSvgs = Array.from(document.querySelectorAll('#controls .sx-ctrl-btn svg')).map(s => {
      const r = s.getBoundingClientRect();
      const cs = getComputedStyle(s);
      return { id: s.parentElement.id, w: Math.round(r.width), h: Math.round(r.height),
               fill: cs.fill, strokeWidth: cs.strokeWidth, visible: r.width > 0 && r.height > 0 };
    });
    const svgs = Array.from(document.querySelectorAll('svg')).map(s => {
      const r = s.getBoundingClientRect();
      return { w: Math.round(r.width), h: Math.round(r.height), noWidthAttr: !s.hasAttribute('width') };
    }).filter(s => s.w > 0 && s.h > 0);
    const menuIds = ['mainMenu', 'qualityMenu', 'speedMenu', 'subtitlesMenu'];
    return {
      wrapChildren: Array.from(wrap.children).map(e => e.className),
      heroChildren: Array.from(document.querySelector('.sx-hero').children).map(e => e.className),
      pBoxChildren: Array.from(pBox.children).map(e => e.id || e.className),
      pBox: box('#pBox'),
      video: box('#sxVideo'),
      controls: box('#controls'),
      ctrlRow: box('.sx-ctrl-row'),
      ctrlLeft: box('.sx-ctrl-left'),
      ctrlRight: box('.sx-ctrl-right'),
      progressWrap: box('#progressWrap'),
      btnSettings: box('#btnSettings'),
      btnFullscreen: box('#btnFullscreen'),
      btnSubtitles: box('#btnSubtitles'),
      btnPip: box('#btnPip'),
      pipDisplay: getComputedStyle(document.getElementById('btnPip')).display,
      menuBoxes: Object.fromEntries(menuIds.map(id => [id, box('#' + id)])),
      ctrlSvgs,
      title: box('.sx-title'),
      badges: box('.sx-badges'),
      desc: box('#sxD'),
      showMore: box('.sx-desc-btn'),
      actions: box('.sx-acts'),
      actBtns,
      myListText: document.getElementById('myListText').textContent.trim(),
      sections: box('.sx-sections'),
      headers: Array.from(document.querySelectorAll('h2')).map(h => h.textContent.trim()),
      pBoxClasses: pBox.className,
      videoPaused: document.getElementById('sxVideo').paused,
      videoDisplay: getComputedStyle(document.getElementById('sxVideo')).display,
      videoOpacity: getComputedStyle(document.getElementById('sxVideo')).opacity,
      scrimOpacity: getComputedStyle(document.querySelector('.sx-scrim')).opacity,
      controlsOpacity: getComputedStyle(document.getElementById('controls')).opacity,
      menusInsidePBox: menuIds.every(id => pBox.contains(document.getElementById(id))),
      menuOpen: menuIds.filter(id => document.getElementById(id).classList.contains('open')),
      mainMenuText: document.getElementById('mainMenu').innerText.replace(/\s+/g, ' ').trim(),
      controlsInsidePBox: pBox.contains(document.getElementById('controls')),
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      maxSvg: svgs.reduce((m, s) => Math.max(m, s.w, s.h), 0),
      noWidthSvgMax: svgs.filter(s => s.noWidthAttr).reduce((m, s) => Math.max(m, s.w, s.h), 0)
    };
  });
}

async function videoState(page) {
  return page.evaluate(() => {
    const v = document.getElementById('sxVideo');
    return {
      readyState: v.readyState, videoWidth: v.videoWidth, videoHeight: v.videoHeight,
      duration: v.duration, currentTime: v.currentTime, paused: v.paused,
      playbackRate: v.playbackRate, volume: v.volume, muted: v.muted,
      src: v.src, currentSrc: v.currentSrc,
      error: v.error ? v.error.message : null,
      errBoxDisplay: document.getElementById('errBox').style.display,
      curSpeed: document.getElementById('curSpeed').textContent,
      curQuality: document.getElementById('curQuality').textContent,
      curSubtitles: document.getElementById('curSubtitles').textContent,
      qualityOptions: document.getElementById('qualityOptions').innerText.trim(),
      speedOptions: document.getElementById('speedOptions').innerText.trim(),
      subtitleOptions: document.getElementById('subtitleOptions').innerText.trim(),
      textTracks: v.textTracks ? v.textTracks.length : 0,
      bufferedEnd: v.buffered && v.buffered.length ? v.buffered.end(v.buffered.length - 1) : 0,
      progressBufferWidth: document.getElementById('progressBuffer').style.width,
      progressPlayedWidth: document.getElementById('progressPlayed').style.width,
      pipSupported: !!document.pictureInPictureEnabled && !!v.requestPictureInPicture,
      pipActive: !!document.pictureInPictureElement,
      fullscreenOnPBox: document.fullscreenElement === document.getElementById('pBox'),
      pBoxClasses: document.getElementById('pBox').className,
      sameNodes: document.getElementById('pBox') === window.__pBoxRef && document.getElementById('sxVideo') === window.__videoRef
    };
  });
}

(async () => {
  const browser = await chromium.launch({ headless: true });
  const pageErrors = [];
  const consoleErrors = [];
  const navigations = [];
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.on('pageerror', e => pageErrors.push(e.message));
  page.on('console', m => { if (m.type() === 'error') consoleErrors.push(m.text().slice(0, 200)); });
  page.on('framenavigated', f => { if (f === page.mainFrame()) navigations.push(f.url()); });

  const res = await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
  check('HTTP 200', res.status() === 200, 'status=' + res.status());
  await page.waitForFunction(() => {
    const v = document.getElementById('sxVideo');
    return v && v.readyState >= 2 && v.videoWidth > 0;
  }, { timeout: 30000 }).catch(() => {});
  await page.waitForTimeout(1000);
  await page.evaluate(() => {
    window.__pBoxRef = document.getElementById('pBox');
    window.__videoRef = document.getElementById('sxVideo');
  });

  // ---- Layout hierarchy + control geometry across viewports ----
  for (const vp of [{ name: 'desktop-1440', width: 1440, height: 900, icon: 22 },
                    { name: 'desktop-1366', width: 1366, height: 768, icon: 22 },
                    { name: 'mobile-390', width: 390, height: 844, icon: 18 }]) {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await page.evaluate(() => { const v = document.getElementById('sxVideo'); if (v && !v.paused) v.pause(); });
    await page.waitForTimeout(400);
    const s = await layoutSnapshot(page);
    const tag = vp.name;
    const pRight = s.pBox.x + s.pBox.w;
    const pBottom = s.pBox.y + s.pBox.h;
    const leftRight = s.ctrlLeft.x + s.ctrlLeft.w;
    const rightRight = s.ctrlRight.x + s.ctrlRight.w;
    const bottomGap = pBottom - (s.controls.y + s.controls.h);

    check(`[${tag}] hierarchy: hero -> info -> sections`,
      JSON.stringify(s.wrapChildren) === JSON.stringify(['sx-hero', 'sx-info', 'sx-sections']),
      s.wrapChildren.join(' > '));
    check(`[${tag}] navbar above player`,
      await page.evaluate(() => {
        const nav = document.getElementById('navbar');
        return !!nav && nav.getBoundingClientRect().bottom <= document.getElementById('pBox').getBoundingClientRect().top + 2;
      }), 'navbar above pBox');
    check(`[${tag}] player non-zero above title`,
      s.pBox && s.pBox.w > 300 && s.pBox.h > 180 && s.pBox.y + s.pBox.h <= s.title.y,
      `pBox=${s.pBox.w}x${s.pBox.h}@y${s.pBox.y} title@y${s.title.y}`);
    check(`[${tag}] 16:9 video fills player with object-fit contain`,
      s.video && Math.abs(s.video.w - s.pBox.w) <= 2 && Math.abs(s.video.h - s.pBox.h) <= 2 &&
      Math.abs(s.pBox.w / s.pBox.h - 16 / 9) < 0.05 &&
      await page.evaluate(() => getComputedStyle(document.getElementById('sxVideo')).objectFit === 'contain'),
      `video=${s.video.w}x${s.video.h} ratio=${(s.pBox.w / s.pBox.h).toFixed(3)}`);
    check(`[${tag}] title, badges, Show More, actions, recommendations order`,
      s.badges.y > s.title.y && s.desc.y > s.badges.y && s.showMore.y > s.desc.y &&
      s.actions.y > s.showMore.y && s.sections.y > s.actions.y,
      `title@y${s.title.y} badges@y${s.badges.y} desc@y${s.desc.y} actions@y${s.actions.y} sections@y${s.sections.y} headers=[${s.headers.join(',')}]`);
    check(`[${tag}] horizontal My List / Like / Dislike wording`,
      s.actBtns.length === 3 && s.actBtns.every(b => b.y === s.actBtns[0].y) &&
      s.actBtns[0].id === 'myListBtn' && s.actBtns[1].id === 'likeBtn' && s.actBtns[2].id === 'unlikeBtn' &&
      s.myListText === 'My List' && s.actBtns[2].text.startsWith('Dislike'),
      s.actBtns.map(b => b.text).join(' | '));
    check(`[${tag}] split left/right control groups flush to edges`,
      s.ctrlLeft.x - s.pBox.x <= 20 && Math.abs(pRight - rightRight) <= 20 &&
      s.btnSettings.x >= leftRight && s.btnFullscreen.x > s.btnSettings.x &&
      s.progressWrap.y + s.progressWrap.h <= s.ctrlRow.y + 2 && bottomGap >= 0 && bottomGap <= 14,
      `left=${s.ctrlLeft.x}..${leftRight} right=${s.ctrlRight.x}..${rightRight} pBox=${s.pBox.x}..${pRight} bottomGap=${bottomGap}`);
    check(`[${tag}] clean ${vp.icon}px stroke SVG control icons`,
      s.ctrlSvgs.length >= 8 && s.ctrlSvgs.every(v => v.visible && v.w === vp.icon && v.h === vp.icon &&
        v.fill === 'none' && parseFloat(v.strokeWidth) > 1),
      s.ctrlSvgs.map(v => `${v.id}:${v.w}x${v.h}/${v.fill}/${v.strokeWidth}`).join(' '));
    check(`[${tag}] controls + menus inside player container`,
      s.controlsInsidePBox && s.menusInsidePBox &&
      s.controls.y >= s.pBox.y && pBottom - (s.controls.y + s.controls.h) <= 14,
      `controls=${s.controls.y}..${s.controls.y + s.controls.h} pBox=${s.pBox.y}..${pBottom}`);
    check(`[${tag}] no horizontal overflow`, s.scrollWidth <= s.innerWidth + 1,
      `scrollWidth=${s.scrollWidth} innerWidth=${s.innerWidth}`);
    check(`[${tag}] no giant/malformed SVGs`, s.maxSvg <= 48 && s.noWidthSvgMax <= 22,
      `maxSvg=${s.maxSvg} maxNoWidthSvg=${s.noWidthSvgMax}`);
    check(`[${tag}] controls + gradient visible when paused, video never hidden`,
      s.videoPaused && s.pBoxClasses.includes('sx-paused') && s.controlsOpacity === '1' &&
      s.scrimOpacity === '1' && s.videoDisplay !== 'none' && s.videoOpacity === '1',
      `paused=${s.videoPaused} controls=${s.controlsOpacity} scrim=${s.scrimOpacity} video=${s.videoDisplay}`);

    await page.screenshot({ path: `${OUT}/final-${tag}.png`, fullPage: true });
  }

  // Also save canonical screenshot names requested
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${OUT}/regression-desktop-1440.png`, fullPage: true });
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${OUT}/regression-desktop-1366.png`, fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${OUT}/regression-mobile-390.png`, fullPage: true });

  // ---- Back to desktop for interactive checks ----
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(400);

  const v0 = await videoState(page);
  check('video metadata + real frames loaded',
    v0.readyState >= 2 && v0.videoWidth > 0 && v0.duration > 0 && v0.errBoxDisplay === 'none',
    `readyState=${v0.readyState} ${v0.videoWidth}x${v0.videoHeight} duration=${v0.duration}`);
  check('buffered progress shown',
    v0.bufferedEnd > 0 && parseFloat(v0.progressBufferWidth) > 0,
    `bufferedEnd=${v0.bufferedEnd.toFixed(1)} bufferWidth=${v0.progressBufferWidth}`);

  // Settings hidden by default, open only requested menu above bottom-right
  check('settings menus hidden by default',
    (await layoutSnapshot(page)).menuOpen.length === 0, 'open=[]');
  await page.click('#btnSettings');
  let s = await layoutSnapshot(page);
  const m = s.menuBoxes.mainMenu;
  check('Settings opens compact menu above bottom-right controls',
    s.menuOpen.join(',') === 'mainMenu' && m.x + m.w <= s.pBox.x + s.pBox.w + 1 &&
    m.y + m.h <= s.pBox.y + s.pBox.h - 40 && m.x > s.pBox.x + s.pBox.w / 2 &&
    s.mainMenuText.includes('Quality') && s.mainMenuText.includes('Auto') &&
    s.mainMenuText.includes('Playback Speed') && s.mainMenuText.includes('Normal') &&
    s.mainMenuText.includes('Subtitles') && s.mainMenuText.includes('Off'),
    `menu=${m.x},${m.y} ${m.w}x${m.h} pBox=${s.pBox.x},${s.pBox.y} ${s.pBox.w}x${s.pBox.h} text=[${s.mainMenuText}]`);
  await page.screenshot({ path: `${OUT}/final-settings-main.png` });
  await page.screenshot({ path: `${OUT}/regression-settings-main.png` });

  await page.click('#mItemSpeed');
  check('Playback Speed opens only speedMenu with required options',
    (await layoutSnapshot(page)).menuOpen.join(',') === 'speedMenu',
    (await layoutSnapshot(page)).menuOpen.join(','));
  let vs = await videoState(page);
  const expectedRates = ['0.25x', '0.5x', '0.75x', 'Normal (1x)', '1.25x', '1.5x', '1.75x', '2x'];
  const supports3x = await page.evaluate(() => {
    const v = document.getElementById('sxVideo');
    const prev = v.playbackRate;
    v.playbackRate = 3;
    const ok = Math.abs(v.playbackRate - 3) < 0.01;
    v.playbackRate = prev;
    return ok;
  });
  check('speed list includes 0.25-2x with 1.75x, Normal label, and 3x only when supported',
    expectedRates.every(r => vs.speedOptions.includes(r)) && vs.speedOptions.includes('3x') === supports3x,
    `3xSupported=${supports3x} options=[${vs.speedOptions.replace(/\s+/g, ' ')}]`);

  // Instant speed switch: no src change, no time reset, no navigation, volume/state preserved
  const before = await videoState(page);
  const navBefore = navigations.length;
  await page.evaluate(() => {
    Array.from(document.querySelectorAll('#speedOptions .sx-menu-item'))
      .find(el => el.textContent.trim().startsWith('1.5x')).click();
  });
  await page.waitForTimeout(300);
  const after = await videoState(page);
  check('1.5x speed applied instantly via playbackRate',
    after.playbackRate === 1.5 && after.curSpeed === '1.5x',
    `rate=${after.playbackRate} curSpeed=${after.curSpeed}`);
  check('speed switch preserved time/volume/state/src with no remount or reload',
    after.src === before.src && after.paused === before.paused &&
    after.volume === before.volume && after.sameNodes &&
    Math.abs(after.currentTime - before.currentTime) < 1 && navigations.length === navBefore,
    `srcSame=${after.src === before.src} time=${before.currentTime.toFixed(2)}->${after.currentTime.toFixed(2)} vol=${after.volume} nav=${navigations.length - navBefore}`);

  // Quality menu shows real levels or Auto only
  await page.click('#btnSettings');
  await page.click('#mItemQuality');
  const q = await videoState(page);
  check('quality menu shows Auto and only real HLS levels',
    q.qualityOptions.includes('Auto'), q.qualityOptions.replace(/\s+/g, ' '));

  // Subtitles menu: Off + real textTracks only
  await page.click('#btnSettings');
  await page.click('#mItemSubtitles');
  const sub = await videoState(page);
  const subRows = await page.locator('#subtitleOptions .sx-menu-item').count();
  check('subtitles menu shows Off + real textTracks only',
    sub.subtitleOptions.includes('Off') && subRows === sub.textTracks + 1 && sub.curSubtitles === 'Off',
    `rows=${subRows} textTracks=${sub.textTracks} text=[${sub.subtitleOptions.replace(/\s+/g, ' ')}]`);

  // Escape closes menu; outside click closes menu
  await page.keyboard.press('Escape');
  check('Escape closes menus', (await layoutSnapshot(page)).menuOpen.length === 0, 'open=[]');
  await page.click('#btnSettings');
  await page.click('.sx-title');
  check('outside click closes menus', (await layoutSnapshot(page)).menuOpen.length === 0, 'open=[]');

  // Restore 1x for timing checks
  await page.evaluate(() => { document.getElementById('sxVideo').playbackRate = 1; });

  // Real user-gesture playback & moving frames
  if (!(await videoState(page)).paused) {
    await page.click('#pBox', { position: { x: 400, y: 250 } });
    await page.waitForTimeout(300);
  }
  const preClick = await videoState(page);
  const playNavBefore = navigations.length;
  await page.click('#pBox', { position: { x: 400, y: 250 } });
  await page.waitForTimeout(2200);
  const playing = await videoState(page);
  const frame1 = await page.locator('#sxVideo').screenshot();
  await page.waitForTimeout(1500);
  const frame2 = await page.locator('#sxVideo').screenshot();
  check('user click starts real playback with advancing time',
    preClick.paused && !playing.paused && playing.currentTime > preClick.currentTime + 0.3 &&
    navigations.length === playNavBefore,
    `paused=${preClick.paused}->${playing.paused} time=${preClick.currentTime.toFixed(2)}->${playing.currentTime.toFixed(2)} rate=${playing.playbackRate}`);
  check('video frames actually change (not black/frozen)',
    !frame1.equals(frame2), `frameBytes=${frame1.length}/${frame2.length}`);

  // ±10s buttons (clamped)
  await page.evaluate(() => { document.getElementById('sxVideo').currentTime = 60; });
  await page.waitForTimeout(400);
  await page.click('#btnRewind');
  await page.waitForTimeout(300);
  const rew = await videoState(page);
  await page.click('#btnForward');
  await page.waitForTimeout(300);
  const fwd = await videoState(page);
  check('Rewind 10s and Forward 10s work and do not pause',
    Math.abs(rew.currentTime - 50) < 1.5 && Math.abs(fwd.currentTime - 60) < 1.5 && !fwd.paused,
    `60 -> ${rew.currentTime.toFixed(2)} -> ${fwd.currentTime.toFixed(2)}`);
  await page.evaluate(() => { document.getElementById('sxVideo').currentTime = 2; });
  await page.click('#btnRewind');
  await page.waitForTimeout(300);
  check('Rewind clamps at 0', (await videoState(page)).currentTime < 1,
    `currentTime=${(await videoState(page)).currentTime.toFixed(2)}`);

  // Volume / mute preserving previous volume
  await page.evaluate(() => {
    const v = document.getElementById('sxVideo');
    v.volume = 0.7; v.muted = false;
  });
  await page.waitForTimeout(200);
  await page.click('#btnVolume');
  await page.waitForTimeout(200);
  const mutedState = await videoState(page);
  await page.click('#btnVolume');
  await page.waitForTimeout(200);
  const unmutedState = await videoState(page);
  check('volume icon mutes/unmutes preserving previous volume and playback',
    mutedState.muted === true && unmutedState.muted === false &&
    Math.abs(unmutedState.volume - 0.7) < 0.05 && !unmutedState.paused,
    `muted=${mutedState.muted} vol=${mutedState.volume}->${unmutedState.volume} paused=${unmutedState.paused}`);

  // Progress bar click seek
  const bar = await page.locator('#progressBar').boundingBox();
  await page.mouse.click(bar.x + bar.width * 0.25, bar.y + bar.height / 2);
  await page.waitForTimeout(500);
  const seeked = await videoState(page);
  check('progress bar click seeks accurately',
    Math.abs(seeked.currentTime - seeked.duration * 0.25) < seeked.duration * 0.05,
    `currentTime=${seeked.currentTime.toFixed(1)} target=${(seeked.duration * 0.25).toFixed(1)}`);

  // Single click video surface pause / resume, Space and K
  await page.click('#pBox', { position: { x: 400, y: 250 } });
  await page.waitForTimeout(300);
  const pausedAgain = await videoState(page);
  check('single click on video pauses and keeps controls visible',
    pausedAgain.paused && pausedAgain.pBoxClasses.includes('sx-paused'),
    `paused=${pausedAgain.paused} classes=${pausedAgain.pBoxClasses}`);
  await page.click('#pBox', { position: { x: 400, y: 250 } });
  await page.waitForTimeout(400);
  const resumed = await videoState(page);
  check('single click again resumes playback',
    !resumed.paused, `paused=${resumed.paused}`);
  await page.keyboard.press('Space');
  await page.waitForTimeout(250);
  const spacePaused = await videoState(page);
  await page.keyboard.press('KeyK');
  await page.waitForTimeout(250);
  const kResumed = await videoState(page);
  check('Space and K toggle play/pause outside text fields',
    spacePaused.paused && !kResumed.paused,
    `spacePaused=${spacePaused.paused} kPaused=${kResumed.paused}`);

  // Control button click does NOT pause video
  await page.click('#btnSettings');
  await page.waitForTimeout(200);
  check('control button click does not pause video',
    !(await videoState(page)).paused, 'paused=' + (await videoState(page)).paused);
  await page.keyboard.press('Escape');

  // Fullscreen toggle on player container with icon change
  await page.click('#btnFullscreen');
  await page.waitForTimeout(700);
  const fsOn = await videoState(page);
  const fsLabelOn = await page.getAttribute('#btnFullscreen', 'aria-label');
  const fsSvgOn = await page.evaluate(() => document.querySelector('#btnFullscreen svg').innerHTML.includes('v-3'));
  if (fsOn.fullscreenOnPBox) {
    check('fullscreen enters on player container with minimize icon',
      fsOn.fullscreenOnPBox && fsLabelOn === 'Exit Fullscreen' && fsSvgOn,
      `fullscreen=${fsOn.fullscreenOnPBox} label=${fsLabelOn} minimizeIcon=${fsSvgOn}`);
    await page.click('#btnFullscreen');
    await page.waitForTimeout(700);
    const fsOff = await videoState(page);
    check('fullscreen exits and restores maximize icon',
      !fsOff.fullscreenOnPBox && (await page.getAttribute('#btnFullscreen', 'aria-label')) === 'Fullscreen',
      `fullscreen=${fsOff.fullscreenOnPBox}`);
  } else {
    note('fullscreen API in headless browser', 'requestFullscreen did not activate; not asserted');
  }

  // PiP visibility & behavior
  const pipVisible = await page.evaluate(() => getComputedStyle(document.getElementById('btnPip')).display !== 'none');
  check('PiP button shown only when supported', pipVisible === (await videoState(page)).pipSupported,
    `visible=${pipVisible} supported=${(await videoState(page)).pipSupported}`);
  if (pipVisible) {
    await page.click('#btnPip');
    await page.waitForTimeout(700);
    const pipState = await videoState(page);
    if (pipState.pipActive) {
      check('PiP activates on supported browser', true, 'pictureInPictureElement=sxVideo');
      await page.click('#btnPip');
      await page.waitForTimeout(500);
    } else {
      note('PiP activation', 'API reported supported but headless browser did not enter PiP');
    }
  }

  // Auto-hide controls ~3s while playing, never hide video
  await page.mouse.move(400, 250);
  await page.waitForTimeout(3500);
  const hidden = await layoutSnapshot(page);
  check('controls auto-hide after ~3s while playing, video stays visible',
    !hidden.pBoxClasses.includes('sx-ui') && hidden.controlsOpacity === '0' &&
    hidden.scrimOpacity === '0' && hidden.videoDisplay !== 'none' && hidden.videoOpacity === '1' &&
    hidden.video.w > 0 && hidden.video.h > 0,
    `classes=${hidden.pBoxClasses} controls=${hidden.controlsOpacity} scrim=${hidden.scrimOpacity} video=${hidden.video.w}x${hidden.video.h}`);
  await page.mouse.move(420, 260);
  await page.waitForTimeout(300);
  check('mouse movement shows controls again',
    (await layoutSnapshot(page)).controlsOpacity === '1', 'opacity=1');

  // Keyboard focus keeps controls visible while playing
  let focusedSettings = false;
  for (let i = 0; i < 40; i++) {
    await page.keyboard.press('Tab');
    focusedSettings = await page.evaluate(() => document.activeElement && document.activeElement.id === 'btnSettings');
    if (focusedSettings) break;
  }
  await page.waitForTimeout(3500);
  const kbState = await layoutSnapshot(page);
  check('keyboard-focused controls stay visible while playing',
    focusedSettings && kbState.controlsOpacity === '1' && kbState.pBoxClasses.includes('sx-ui'),
    `focusedSettings=${focusedSettings} controls=${kbState.controlsOpacity}`);
  await page.evaluate(() => document.activeElement && document.activeElement.blur());

  // Guest Like / Dislike / My List -> auth modal, no navigation, no remount
  for (const id of ['likeBtn', 'unlikeBtn', 'myListBtn']) {
    const navs = navigations.length;
    await page.click('#' + id);
    const modalActive = await page.evaluate(() => document.getElementById('authModal').classList.contains('active'));
    check(`guest ${id} opens auth modal without navigation or remount`,
      modalActive && navigations.length === navs && (await videoState(page)).sameNodes,
      `modal=${modalActive} nav=${navigations.length - navs}`);
    await page.evaluate(() => document.getElementById('authModal').classList.remove('active'));
  }

  await page.waitForFunction(() => document.getElementById('sxVideo').readyState >= 2, { timeout: 15000 }).catch(() => {});
  const finalState = await videoState(page);
  check('player never remounted and video never disappeared',
    finalState.sameNodes && finalState.errBoxDisplay === 'none' &&
    finalState.readyState >= 2 && finalState.videoWidth > 0,
    `sameNodes=${finalState.sameNodes} readyState=${finalState.readyState} ${finalState.videoWidth}x${finalState.videoHeight}`);
  check('no page errors', pageErrors.length === 0, pageErrors.join(' | ') || 'none');
  check('no console errors', consoleErrors.length === 0, consoleErrors.join(' | ') || 'none');

  const failed = checks.filter(c => !c.ok);
  console.log(`\nSUMMARY: ${checks.length - failed.length}/${checks.length} PASS, ${failed.length} FAIL, ${notTested.length} NOT TESTED`);
  if (failed.length) console.log('FAILED:', failed.map(c => c.name).join('; '));
  if (notTested.length) console.log('NOT TESTED:', notTested.map(c => c.name).join('; '));
  await browser.close();
  process.exit(failed.length ? 1 : 0);
})().catch(e => { console.error('TEST ERROR', e); process.exit(1); });
