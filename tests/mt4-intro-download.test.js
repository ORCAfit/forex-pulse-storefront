'use strict';
// Free Introduction to MT4 download (owner order 2026-12-30): the
// homepage card directly under the MT4 Bridge section, right above
// Tech Support, and the public, ungated download route. Temp DB and a
// spawned server on a local port only — no real services, no
// production data.
const fs = require('fs'); const os = require('os'); const path = require('path');
const net = require('net'); const crypto = require('crypto');
const { spawn } = require('child_process');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-mt4intro-'));
process.env.DATABASE_PATH = path.join(dir, 'test.db');
const test = require('node:test'); const assert = require('node:assert/strict');
const views = require('../src/views');
const mt4Intro = require('../src/mt4-intro');

const HEADING = 'Introduction to MT4';
const DESC = 'A plain, step-by-step introduction to MetaTrader 4 for beginners — the windows, the charts, placing and managing a trade, and indicators and Expert Advisors. Tick each step off as you do it on your own MT4.';
const BUTTON = 'Introduction to MT4 — free, click to download';
const FINE = 'Education only — not financial advice. Trading carries risk.';
const ROUTE = '/downloads/introduction-to-mt4.html';
// The Introduction to MT4 page the owner ordered on 2026-12-30:
// original plain-language content (not the manual's text), five tabs,
// tick-off steps that save on the device, WORKS OFFLINE badge on the
// first screen.
const INTRO_SHA256 = '318c1a9ad7e593d152ab4401fe2c369a7750282b2bf9b82f71382b525b0c32f1';
const INTRO_BYTES = 64475;

function homepageHtml() {
  return views.publicPage({
    prices: [], updatedAt: new Date('2026-12-30T10:00:00Z'), signals: [],
    summary: { dateLabel: 'x', newToday: [], openToday: [], resolvedToday: [], buysToday: 0, sellsToday: 0 },
    winLoss: { won: 0, lost: 0 }, newPairsToday: new Set(), unlockedIds: new Set(),
    priceByPair: {}, calendar: { ok: true, events: [] }, indicatorAvailability: {},
  });
}

test('homepage carries the Introduction to MT4 card with the agreed wording', () => {
  const html = homepageHtml();
  assert.ok(html.includes(`<h2>${HEADING}</h2>`), 'heading');
  assert.ok(html.includes(DESC), 'description line');
  assert.ok(html.includes(`href="${ROUTE}"`), 'button points at the public download route');
  assert.ok(html.includes(`>${BUTTON}</a>`), 'exact button sentence');
  assert.ok(html.includes(FINE), 'exact fine print');
});

test('Introduction to MT4 card sits under the Bridge section, above Tech Support', () => {
  const html = homepageHtml();
  const bridgeAt = html.indexOf('id="bridge"');
  const introAt = html.indexOf('id="mt4-intro"');
  const supportAt = html.indexOf('id="support"');
  assert.ok(bridgeAt > -1 && introAt > bridgeAt, 'intro card below the Bridge section');
  assert.ok(supportAt > introAt, 'Tech Support below the intro card');
});

test('baked-in Introduction to MT4 file is the delivered file, byte for byte', () => {
  const buf = mt4Intro.introBuffer();
  assert.equal(buf.length, INTRO_BYTES, 'intro byte length');
  assert.equal(crypto.createHash('sha256').update(buf).digest('hex'), INTRO_SHA256, 'intro sha256');
  const text = buf.toString('utf8');
  assert.ok(text.includes('Works Offline'), 'WORKS OFFLINE badge present in the served file');
  assert.ok(text.includes('Introduction to MT4'), 'intro title present');
  assert.ok(text.includes('Getting Started') && text.includes('Placing a Trade') && text.includes('Managing a Trade') && text.includes('Expert Advisors'), 'all five tabs present');
  assert.ok(text.includes('You are done when'), 'done-when checklist present');
  assert.ok(!text.includes('http://') && !text.includes('https://'), 'no external references — fully offline');
  assert.equal(mt4Intro.DOWNLOAD_FILENAME, 'Introduction to MT4.html');
});

test('server serves Introduction to MT4 publicly — no token, no gate', async () => {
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
    const res = await fetch(base + ROUTE);
    assert.equal(res.status, 200, 'route is public');
    assert.ok((res.headers.get('content-type') || '').includes('text/html'), 'html content type');
    assert.ok((res.headers.get('content-disposition') || '').includes('filename="Introduction to MT4.html"'), 'download filename');
    const body = Buffer.from(await res.arrayBuffer());
    assert.equal(body.length, INTRO_BYTES, 'served byte length matches the source file');
    assert.equal(crypto.createHash('sha256').update(body).digest('hex'), INTRO_SHA256, 'served bytes are the intro page');

    const home = await fetch(base + '/');
    assert.equal(home.status, 200);
    const homeHtml = await home.text();
    assert.ok(homeHtml.includes(HEADING), 'card heading on the served homepage');
    assert.ok(homeHtml.includes(BUTTON), 'card button on the served homepage');
  } finally {
    child.kill('SIGTERM');
  }
});
