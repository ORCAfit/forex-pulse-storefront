'use strict';
// Free 4XP Tools download (owner order 2026-12-29): the homepage card
// directly under the 20 Pip Challenge card and the public, ungated
// download route. Temp DB and a spawned server on a local port only —
// no real services, no production data.
const fs = require('fs'); const os = require('os'); const path = require('path');
const net = require('net'); const crypto = require('crypto');
const { spawn } = require('child_process');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-xptools-'));
process.env.DATABASE_PATH = path.join(dir, 'test.db');
const test = require('node:test'); const assert = require('node:assert/strict');
const views = require('../src/views');
const xpTools = require('../src/xp-tools');

const HEADING = 'Know your risk before entry';
const DESC = '4XP Tools — a risk &amp; position-size calculator and a daily drawdown tracker in one page. Know your size and your room left before you enter.';
const BUTTON = '4XP Tools — free, click to download';
const FINE = 'Planning tools only — not financial advice. Trading carries risk.';
const ROUTE = '/downloads/4xp-tools.html';
// The 4XP Tools page Demetrius inspected on 2026-12-29, with the
// WORKS OFFLINE badge on the first screen and the calculator Forex
// only — the Futures mode removed at the owner's order the same day;
// the Drawdown Tracker carries a per-pair "Pair being analyzed"
// selector (owner order 2026-12-29).
const TOOLS_SHA256 = '9aa8276131f308d9f8dca8d8599c9e5e4a8048ac7477e64ee11e4e3b72f44762';
const TOOLS_BYTES = 42631;

function homepageHtml() {
  return views.publicPage({
    prices: [], updatedAt: new Date('2026-12-29T10:00:00Z'), signals: [],
    summary: { dateLabel: 'x', newToday: [], openToday: [], resolvedToday: [], buysToday: 0, sellsToday: 0 },
    winLoss: { won: 0, lost: 0 }, newPairsToday: new Set(), unlockedIds: new Set(),
    priceByPair: {}, calendar: { ok: true, events: [] }, indicatorAvailability: {},
  });
}

test('homepage carries the 4XP Tools card with the owner\u2019s exact wording', () => {
  const html = homepageHtml();
  assert.ok(html.includes(`<h2>${HEADING}</h2>`), 'owner heading');
  assert.ok(html.includes(DESC), 'description line');
  assert.ok(html.includes(`href="${ROUTE}"`), 'button points at the public download route');
  assert.ok(html.includes(`>${BUTTON}</a>`), 'exact button sentence');
  assert.ok(html.includes(FINE), 'exact fine print');
});

test('4XP Tools card sits directly under the Challenge card, above the subscription card', () => {
  const html = homepageHtml();
  const challengeAt = html.indexOf('4xPulse 20 Pip Challenge (Excel) — FREE');
  const toolsAt = html.indexOf(HEADING);
  const subAt = html.indexOf('subscription-card');
  assert.ok(challengeAt > -1 && toolsAt > challengeAt, 'tools card below the Challenge card');
  assert.ok(subAt > toolsAt, 'subscription card below the tools card');
  assert.ok(toolsAt < html.indexOf('intro-actions'), 'tools card is in the intro stack');
});

test('baked-in 4XP Tools file is the inspected file, byte for byte', () => {
  const buf = xpTools.toolsBuffer();
  assert.equal(buf.length, TOOLS_BYTES, 'tools byte length');
  assert.equal(crypto.createHash('sha256').update(buf).digest('hex'), TOOLS_SHA256, 'tools sha256');
  const text = buf.toString('utf8');
  assert.ok(text.includes('offline-badge'), 'WORKS OFFLINE badge present in the served file');
  assert.ok(text.includes('4XP Tools'), 'tools title present');
  assert.ok(text.includes('AUDJPY') && text.includes('USD/JPY rate'), 'Forex mode present in the served file');
  assert.ok(!text.includes('Futures') && !text.includes('Contract type'), 'no Futures mode left in the served file');
  assert.ok(text.includes('Pair being analyzed') && text.includes('entriesByPair'), 'tracker pair selector present in the served file');
  assert.equal(xpTools.DOWNLOAD_FILENAME, '4XP Tools.html');
});

test('server serves 4XP Tools publicly — no token, no gate', async () => {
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
    assert.ok((res.headers.get('content-disposition') || '').includes('filename="4XP Tools.html"'), 'download filename');
    const body = Buffer.from(await res.arrayBuffer());
    assert.equal(body.length, TOOLS_BYTES, 'served byte length matches the source file');
    assert.equal(crypto.createHash('sha256').update(body).digest('hex'), TOOLS_SHA256, 'served bytes are the tools page');

    const home = await fetch(base + '/');
    assert.equal(home.status, 200);
    const homeHtml = await home.text();
    assert.ok(homeHtml.includes(HEADING), 'card heading on the served homepage');
    assert.ok(homeHtml.includes(BUTTON), 'card button on the served homepage');
  } finally {
    child.kill('SIGTERM');
  }
});
