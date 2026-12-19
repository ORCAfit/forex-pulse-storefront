'use strict';
// App install landing page (/app, owner order 2026-12-19): the
// marketing link whose only job is installing the app. Temp DB and a
// spawned server on a local port only — no real services, no
// production data.
const fs = require('fs'); const os = require('os'); const path = require('path');
const net = require('net');
const { spawn } = require('child_process');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-apppage-'));
process.env.DATABASE_PATH = path.join(dir, 'test.db');
const test = require('node:test'); const assert = require('node:assert/strict');
const views = require('../src/views');

const BANNER_TEXT = 'Get the Forex Pulse app for your phone or computer — tap to install';
const BUTTON_TEXT = 'Install the 4xPulse app';

test('/app page carries the icon, name, invite line and ONE install button', () => {
  const html = views.appLandingPage();
  assert.ok(html.includes('<img class="app-landing-icon" src="/icons/icon-512.png"'), 'app icon shown');
  assert.ok(html.includes('<h1 class="app-landing-name">Forex Pulse</h1>'), 'app name shown');
  assert.ok(html.includes('Get the Forex Pulse app on your home screen'), 'invite line present');
  assert.ok(html.includes('id="app-landing-install-btn"'), 'install button present');
  assert.ok(html.includes(BUTTON_TEXT), 'install button label');
  assert.equal((html.match(/app-landing-install-btn/g) || []).length, 1, 'exactly one install button');
  // iOS path: the same instruction card as the homepage.
  assert.ok(html.includes('id="app-landing-ios-card"'));
  assert.ok(html.includes('Tap the Share button'), 'iOS instructions present');
  // Already-installed state: says so and offers to open the app.
  assert.ok(html.includes('id="app-landing-installed"'));
  assert.ok(html.includes('already installed on this device'), 'installed message present');
  assert.ok(html.includes('>Open Forex Pulse</a>'), 'open-the-app button present');
  // Plain way back to the site for anyone who just wants the homepage.
  assert.ok(html.includes('>Continue to 4xpulse.com</a>'), 'continue link present');
  // Lean page: no homepage install banner/button on this page.
  assert.ok(!html.includes('id="pwa-banner"'), 'no homepage banner here');
  assert.ok(!html.includes('id="pwa-install-btn"'), 'no homepage install button here');
});

test('/app page includes the manifest link and the app.js service-worker registration', () => {
  const html = views.appLandingPage();
  assert.ok(html.includes('<link rel="manifest" href="/manifest.webmanifest">'));
  assert.ok(html.includes('<meta name="theme-color" content="#0b1220">'));
  assert.ok(html.includes('rel="apple-touch-icon"'));
  // The shared layout loads /app.js on every page; that script is what
  // registers /sw.js and runs the landing page's install handling.
  assert.ok(html.includes('<script src="/app.js"></script>'), 'app.js loaded (registers the service worker)');
  const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  assert.ok(appJs.includes("navigator.serviceWorker.register('/sw.js')"), 'service worker registration in app.js');
  assert.ok(appJs.includes('initAppLandingInstall'), 'landing install handler present');
  assert.ok(appJs.includes("getElementById('app-landing-install-btn')"), 'handler wires the landing button');
});

test('server serves /app and the homepage install UI is unchanged', async () => {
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
    const page = await fetch(base + '/app');
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.ok(html.includes('src="/icons/icon-512.png"'), 'icon on the served page');
    assert.ok(html.includes('>Forex Pulse</h1>'), 'name on the served page');
    assert.ok(html.includes('id="app-landing-install-btn"'), 'install button on the served page');
    assert.ok(html.includes('<link rel="manifest" href="/manifest.webmanifest">'), 'manifest link on the served page');

    // Homepage behavior the owner verified on his phone must not regress.
    const home = await fetch(base + '/');
    assert.equal(home.status, 200);
    const homeHtml = await home.text();
    assert.ok(homeHtml.includes(BANNER_TEXT), 'homepage banner line unchanged');
    assert.ok(homeHtml.includes(BUTTON_TEXT), 'homepage install button unchanged');
    assert.ok(homeHtml.includes('id="pwa-banner"'));
    assert.ok(homeHtml.includes('id="pwa-install-btn"'));
  } finally {
    child.kill('SIGTERM');
  }
});
