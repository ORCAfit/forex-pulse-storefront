'use strict';
// Free 4xPulse 20 Pip Challenge download (owner order 2026-12-19): the
// homepage card under the Profit Calculator preview image and the
// public, ungated download route. Temp DB and a spawned server on a
// local port only — no real services, no production data.
const fs = require('fs'); const os = require('os'); const path = require('path');
const net = require('net'); const crypto = require('crypto');
const { spawn } = require('child_process');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-challenge-'));
process.env.DATABASE_PATH = path.join(dir, 'test.db');
const test = require('node:test'); const assert = require('node:assert/strict');
const views = require('../src/views');
const challenge = require('../src/challenge-workbook');

const HEADING = '4xPulse 20 Pip Challenge (Excel) — FREE';
const BUTTON = '4xPulse 20 Pip Challenge — free, click to download';
const FINE = 'The workbook shows mathematical projections only. The figures are not guaranteed income. Trading forex carries risk.';
const ROUTE = '/downloads/4xpulse-20-pip-challenge.xlsx';
// The workbook Demetrius inspected and approved on 2026-12-20
// (26 tabs; Instructions Step 7 highlighted — bold gold on navy;
// Day 20 closing sentence: "(-$3,784.00 vs target)" now sits directly
// after the recorded amount, rows 49/50 pulled up, Overview row 39 too).
const WORKBOOK_SHA256 = 'd4a9dbbc046a14d5afc9263cf2d051f6bbb435c542f4d3cec9fed049299f672d';
const WORKBOOK_BYTES = 77480;

function homepageHtml() {
  return views.publicPage({
    prices: [], updatedAt: new Date('2026-12-19T10:00:00Z'), signals: [],
    summary: { dateLabel: 'x', newToday: [], openToday: [], resolvedToday: [], buysToday: 0, sellsToday: 0 },
    winLoss: { won: 0, lost: 0 }, newPairsToday: new Set(), unlockedIds: new Set(),
    priceByPair: {}, calendar: { ok: true, events: [] }, indicatorAvailability: {},
  });
}

test('homepage carries the Challenge card with the owner\u2019s exact wording', () => {
  const html = homepageHtml();
  assert.ok(html.includes(`<h2>${HEADING}</h2>`), 'heading with FREE marking');
  assert.ok(html.includes(`href="${ROUTE}"`), 'button points at the public download route');
  assert.ok(html.includes(`>${BUTTON}</a>`), 'exact button sentence');
  assert.ok(html.includes(FINE), 'exact fine print');
  // Brand rule: the challenge name is always "4xPulse", never spelled out.
  assert.ok(!html.includes('Forex Pulse 20 Pip Challenge'), 'no spelled-out challenge name');
  // Minimal card: no preview image inside the challenge card.
  const card = html.slice(html.indexOf('challenge-card'), html.indexOf('intro-actions'));
  assert.ok(!card.includes('<img'), 'no image in the challenge card');
});

test('Challenge card sits directly under the calculator preview image, inside its width', () => {
  const html = homepageHtml();
  const imgAt = html.indexOf('calc-preview');
  const cardAt = html.indexOf('challenge-card');
  assert.ok(imgAt > -1 && cardAt > imgAt, 'card comes after the calculator preview image');
  assert.ok(cardAt < html.indexOf('intro-actions'), 'card is in the intro, under the image');
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');
  const rule = css.slice(css.indexOf('.challenge-card {'));
  assert.ok(rule.slice(0, 200).includes('max-width: 640px'), 'card capped at the calculator image width');
  const fineRule = css.slice(css.indexOf('.challenge-card .fine'));
  assert.ok(fineRule.slice(0, 120).includes('font-size: 0.7rem'), 'fine print a tad smaller so it fits on one line');
});

test('baked-in workbook is the approved finished file, byte for byte', () => {
  const buf = challenge.workbookBuffer();
  assert.equal(buf.length, WORKBOOK_BYTES, 'workbook byte length');
  assert.equal(buf.slice(0, 2).toString(), 'PK', 'xlsx zip signature');
  assert.equal(crypto.createHash('sha256').update(buf).digest('hex'), WORKBOOK_SHA256, 'workbook sha256');
  assert.equal(challenge.DOWNLOAD_FILENAME, '4xPulse 20 Pip Challenge.xlsx');
});

test('server serves the workbook publicly — no token, no gate', async () => {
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
    assert.ok((res.headers.get('content-type') || '').includes('spreadsheetml.sheet'), 'xlsx content type');
    assert.ok((res.headers.get('content-disposition') || '').includes('filename="4xPulse 20 Pip Challenge.xlsx"'), 'download filename');
    const body = Buffer.from(await res.arrayBuffer());
    assert.equal(body.length, WORKBOOK_BYTES, 'served byte length matches the source file');
    assert.equal(crypto.createHash('sha256').update(body).digest('hex'), WORKBOOK_SHA256, 'served bytes are the workbook');

    const home = await fetch(base + '/');
    assert.equal(home.status, 200);
    const homeHtml = await home.text();
    assert.ok(homeHtml.includes(HEADING), 'card heading on the served homepage');
    assert.ok(homeHtml.includes(BUTTON), 'card button on the served homepage');
  } finally {
    child.kill('SIGTERM');
  }
});
