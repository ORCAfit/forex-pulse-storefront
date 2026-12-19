'use strict';
// Installable app (PWA, owner order 2026-12-19): manifest + service
// worker + homepage install UI. Temp DB and a spawned server on a
// local port only — no real services, no production data.
const fs = require('fs'); const os = require('os'); const path = require('path');
const net = require('net');
const { spawn } = require('child_process');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-pwa-'));
process.env.DATABASE_PATH = path.join(dir, 'test.db');
const test = require('node:test'); const assert = require('node:assert/strict');
const pwa = require('../src/pwa');
const views = require('../src/views');

const BANNER_TEXT = 'Get the Forex Pulse app for your phone or computer — tap to install';
const BUTTON_TEXT = 'Install the 4xPulse app';

test('manifest carries the app identity, display mode and brand colors', () => {
  const m = pwa.MANIFEST;
  assert.equal(m.name, 'Forex Pulse');
  assert.equal(m.short_name, '4xPulse');
  assert.equal(m.start_url, '/');
  assert.equal(m.display, 'standalone');
  assert.equal(m.theme_color, '#0b1220');
  assert.equal(m.background_color, '#0b1220');
  const bySize = Object.fromEntries(m.icons.map((i) => [i.sizes, i]));
  assert.ok(bySize['192x192'], '192 icon present');
  assert.ok(bySize['512x512'], '512 icon present');
  assert.ok(m.icons.some((i) => i.purpose === 'maskable' && i.sizes === '512x512'), 'maskable 512 present');
  // Icon artwork ships as base64 PNG data in src/pwa-icons.js (served
  // by the /icons/:file route) — verify each manifest icon decodes to
  // a real PNG of exactly the declared size, plus the apple touch icon.
  const iconData = require('../src/pwa-icons');
  const expectDims = { 'icon-192.png': 192, 'icon-512.png': 512, 'icon-maskable-512.png': 512, 'apple-touch-icon.png': 180 };
  for (const icon of m.icons) {
    assert.equal(icon.type, 'image/png');
    const file = icon.src.split('/').pop();
    assert.ok(iconData[file], file + ' has icon data');
  }
  for (const [file, dim] of Object.entries(expectDims)) {
    const buf = Buffer.from(iconData[file], 'base64');
    assert.deepEqual([...buf.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47], file + ' is a PNG');
    assert.equal(buf.readUInt32BE(16), dim, file + ' width');
    assert.equal(buf.readUInt32BE(20), dim, file + ' height');
  }
});

test('service worker: pages and API are network-only, never cached', () => {
  const sw = pwa.SERVICE_WORKER_SOURCE;
  assert.match(sw, /4xpulse-static-v\d+/, 'versioned cache name');
  // API requests return before any respondWith/cache handling.
  const apiAt = sw.indexOf("url.pathname.indexOf('/api/') === 0");
  assert.ok(apiAt > -1, 'API branch present');
  assert.ok(apiAt < sw.indexOf('caches.match(request)'), 'API branch runs before cache lookups');
  // Navigations are network-first with the offline page as fallback.
  assert.ok(sw.includes("request.mode === 'navigate'"), 'navigation branch present');
  const navSegment = sw.slice(sw.indexOf("request.mode === 'navigate'"), sw.indexOf('Static shell assets only'));
  assert.ok(navSegment.includes('fetch(request)'), 'navigations try the network');
  assert.ok(navSegment.includes('OFFLINE_URL'), 'navigations fall back to the offline page');
  assert.ok(!navSegment.includes('.put('), 'navigations are never stored in a cache');
  // The only runtime cache write lives in the static-asset branch.
  assert.equal((sw.match(/cache\.put\(/g) || []).length, 1, 'exactly one runtime cache.put');
  assert.ok(sw.indexOf('cache.put(') > sw.indexOf('isStaticAsset(url)'), 'cache.put is in the static branch');
  // Precache list: shell statics + offline page only — no '/', no API.
  const list = sw.slice(sw.indexOf('PRECACHE_URLS'), sw.indexOf('];', sw.indexOf('PRECACHE_URLS')));
  const entries = [...list.matchAll(/'([^']+)'/g)].map((x) => x[1]);
  assert.ok(entries.length >= 5);
  for (const e of entries) {
    assert.notEqual(e, '/', 'root page is never precached');
    assert.ok(!e.startsWith('/api'), 'no API URL precached: ' + e);
    assert.ok(e === '/offline.html' || /\.(css|js|png|webmanifest)$/.test(e), 'static asset only: ' + e);
  }
});

test('install banner shows on desktop too — no mobile-width gate (owner order 2026-12-19)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  const block = src.slice(src.indexOf('initPwaInstall'), src.indexOf('initAppLandingInstall'));
  assert.ok(block.length > 0, 'homepage install block found');
  // The banner visibility rule must not be gated on screen width.
  const rule = block.split('\n').find((l) => l.includes('banner.hidden = !'));
  assert.ok(rule, 'banner visibility rule present');
  assert.ok(!rule.includes('isMobile'), 'banner rule has no mobile-width gate: ' + rule.trim());
  assert.ok(rule.includes('stored(DISMISS_KEY)'), 'banner still hidden once dismissed');
  assert.ok(rule.includes('deferredPrompt !== null'), 'banner still needs a captured install prompt');
  assert.ok(rule.includes('isIosSafari()'), 'banner still shows for iOS Safari manual install');
  // Installed / standalone still hide every piece of install UI.
  assert.ok(block.includes('if (isStandalone() || stored(INSTALLED_KEY)) { hideAllInstallUi(); return; }'),
    'standalone or installed flag hides all install UI');
  assert.ok(block.includes("window.addEventListener('appinstalled'"), 'appinstalled listener present');
  const onInstalled = block.slice(block.indexOf("window.addEventListener('appinstalled'"));
  assert.ok(onInstalled.includes('hideAllInstallUi()'), 'appinstalled hides all install UI');
  // Dismissal is still remembered across visits.
  assert.ok(block.includes("store(DISMISS_KEY)"), 'banner close stores the dismissal');
});

test('service worker cache version was bumped for the changed app.js', () => {
  assert.ok(pwa.SERVICE_WORKER_SOURCE.includes('4xpulse-static-v12'), 'static cache is v12');
});

function homepageHtml() {
  return views.publicPage({
    prices: [], updatedAt: new Date('2026-12-19T10:00:00Z'), signals: [],
    summary: { dateLabel: 'x', newToday: [], openToday: [], resolvedToday: [], buysToday: 0, sellsToday: 0 },
    winLoss: { won: 0, lost: 0 }, newPairsToday: new Set(), unlockedIds: new Set(),
    priceByPair: {}, calendar: { ok: true, events: [] }, indicatorAvailability: {},
  });
}

test('homepage carries the install banner, button and manifest links', () => {
  const html = homepageHtml();
  assert.ok(html.includes(BANNER_TEXT), 'exact banner line present');
  assert.ok(html.includes(BUTTON_TEXT), 'install button present');
  assert.ok(html.includes('id="pwa-banner"'));
  assert.ok(html.includes('id="pwa-install-btn"'));
  assert.ok(html.includes('id="pwa-ios-card"'));
  assert.ok(html.includes('Tap the Share button'), 'iOS instructions present');
  assert.ok(html.includes('<link rel="manifest" href="/manifest.webmanifest">'));
  assert.ok(html.includes('<meta name="theme-color" content="#0b1220">'));
  assert.ok(html.includes('rel="apple-touch-icon"'));
  // Banner sits at the very top of the page body, above the header.
  assert.ok(html.indexOf('id="pwa-banner"') < html.indexOf('dash-head'), 'banner is above the header');
  // Button sits inside the Get signal alerts section.
  const alertsAt = html.indexOf('Get signal alerts');
  assert.ok(alertsAt > -1 && html.indexOf('id="pwa-install-btn"') > alertsAt, 'button is in the alerts section');
});

test('Owner view has no install UI', () => {
  const html = views.ownerPage({
    signals: [], orders: [], indicatorOrders: [], leads: [], alertSubscribers: [],
    pairStats: {}, todayPairStats: {}, dailySummary: null, storeHealth: null,
    smtpConfigured: true, fiveNineDrafts: [], closingEmails: [], tp3Recommendations: [],
    tp3RecommendationEmails: [], tp3RecommendationOwnerEmails: [], notice: '', error: '',
  });
  assert.ok(!html.includes(BANNER_TEXT));
  assert.ok(!html.includes(BUTTON_TEXT));
  assert.ok(!html.includes('pwa-banner'));
  assert.ok(!html.includes('pwa-install'));
});

test('server serves manifest, service worker, icons and homepage install UI', async () => {
  const port = await new Promise((resolve, reject) => {
    const srv = net.createServer(); srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
  });
  const env = { ...process.env, PORT: String(port), DATABASE_PATH: process.env.DATABASE_PATH, BASE_URL: `http://127.0.0.1:${port}` };
  for (const k of Object.keys(env)) if (/^(SMTP|STRIPE|TELEGRAM|DISCORD|ELEVENLABS)_/.test(k)) delete env[k];
  delete env.OWNER_PASSCODE;
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; child.stdout.on('data', (d) => log += d); child.stderr.on('data', (d) => log += d);
  const base = `http://127.0.0.1:${port}`;
  try {
    for (let i = 0; ; i++) {
      try { if ((await fetch(base + '/healthz')).ok) break; } catch (_) { /* not up yet */ }
      if (i > 100 || child.exitCode !== null) throw new Error('server did not start: ' + log);
      await new Promise((r) => setTimeout(r, 50));
    }
    const man = await fetch(base + '/manifest.webmanifest');
    assert.equal(man.status, 200);
    assert.match(man.headers.get('content-type') || '', /application\/manifest\+json/);
    const mjson = await man.json();
    assert.equal(mjson.name, 'Forex Pulse');
    assert.equal(mjson.short_name, '4xPulse');
    assert.equal(mjson.display, 'standalone');
    assert.equal(mjson.start_url, '/');

    const swRes = await fetch(base + '/sw.js');
    assert.equal(swRes.status, 200);
    assert.match(swRes.headers.get('content-type') || '', /javascript/);
    assert.equal(await swRes.text(), pwa.SERVICE_WORKER_SOURCE);

    const icon = await fetch(base + '/icons/icon-192.png');
    assert.equal(icon.status, 200);
    assert.match(icon.headers.get('content-type') || '', /image\/png/);
    const iconBuf = Buffer.from(await icon.arrayBuffer());
    assert.deepEqual([...iconBuf.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47], 'PNG magic bytes');

    const offline = await fetch(base + '/offline.html');
    assert.equal(offline.status, 200);
    assert.ok((await offline.text()).includes('You are offline'));

    const home = await fetch(base + '/');
    assert.equal(home.status, 200);
    const homeHtml = await home.text();
    assert.ok(homeHtml.includes(BANNER_TEXT));
    assert.ok(homeHtml.includes(BUTTON_TEXT));
  } finally {
    child.kill('SIGTERM');
  }
});
