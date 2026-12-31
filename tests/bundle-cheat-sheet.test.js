'use strict';
// FLR - FBPI Cheat Sheet (owner order 2026-12-31): the session system
// app (Asian · London · New York) is included with the $299 FLR + FBPI
// bundle only. Covers: the baked-in bytes (pinned sha256), the bundle
// package contents listing it beside the two zips, the single-indicator
// packages NOT listing it, the homepage bundle card line, and the token
// gate — a paid bundle order downloads the sheet byte-for-byte, a paid
// single-indicator order and unknown tokens get 404. Temp DB and a
// spawned server with Stripe/SMTP env scrubbed.
const fs = require('fs'); const os = require('os'); const path = require('path');
const net = require('net'); const crypto = require('crypto');
const { spawn } = require('child_process');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-cheatsheet-'));
process.env.DATABASE_PATH = path.join(dir, 'test.db');
const test = require('node:test'); const assert = require('node:assert/strict');
const db = require('../src/db');
const views = require('../src/views');
const indicators = require('../src/indicators');
const cheatSheet = require('../src/cheat-sheet');
const cheatSheetImage = require('../src/cheat-sheet-image');

const SHEET_BYTES = 160435;
const SHEET_SHA256 = '2bb431557bf9f4f5be1cc1c765cbc24b2125a172b07ccc0864d6d32bed517a4a';
const IMAGE_BYTES = 224581;
const IMAGE_SHA256 = 'eaf96bebbd4e7470cc4e4d683520b5cdedb0d0dfcc3f6a921a6f15e14449d4e7';
const CARD_LINE = '<b>Included with the bundle:</b> the FLR - FBPI Cheat Sheet — the session system. Asian sets the range, London trades the Asian range, New York trades the London range.';
const BANNED = [/five nine/i, /five_nine/i, /five of nine/i, /5 of 9/i];

test('baked-in cheat sheet decodes to the pinned bytes', () => {
  const buf = cheatSheet.sheetBuffer();
  assert.equal(buf.length, SHEET_BYTES);
  assert.equal(crypto.createHash('sha256').update(buf).digest('hex'), SHEET_SHA256);
  assert.equal(cheatSheet.isAvailable(), true);
  assert.equal(cheatSheet.DOWNLOAD_FILENAME, 'FLR-FBPI-Cheat-Sheet.html');
});

test('bundle package contents list the cheat sheet beside the two zips', () => {
  const pkgs = indicators.packageContents(indicators.PRODUCTS.bundle);
  assert.equal(pkgs.length, 3);
  assert.deepEqual(pkgs.map((p) => p.productId), ['flr', 'fbpi', 'cheatsheet']);
  const sheet = pkgs[2];
  assert.equal(sheet.filename, 'FLR-FBPI-Cheat-Sheet.html');
  assert.ok(sheet.items[0].includes('FLR - FBPI Cheat Sheet'));
  assert.ok(sheet.items[0].includes('Asian sets the range, London trades the Asian range, New York trades the London range'));
});

test('single-indicator packages do not list the cheat sheet', () => {
  for (const id of ['flr', 'fbpi']) {
    const pkgs = indicators.packageContents(indicators.PRODUCTS[id]);
    assert.equal(pkgs.length, 1);
    assert.ok(!JSON.stringify(pkgs).includes('Cheat Sheet'), id + ' must not mention the cheat sheet');
  }
});

test('homepage bundle card carries the included-with-the-bundle line', () => {
  const html = views.publicPage({
    prices: [], updatedAt: new Date('2026-12-31T10:00:00Z'), signals: [],
    summary: { dateLabel: 'x', newToday: [], openToday: [], resolvedToday: [], buysToday: 0, sellsToday: 0 },
    winLoss: { won: 0, lost: 0 }, newPairsToday: new Set(), unlockedIds: new Set(),
    priceByPair: {}, calendar: { ok: true, events: [] }, indicatorAvailability: {},
  });
  assert.ok(html.includes(CARD_LINE), 'exact bundle card line');
  for (const re of BANNED) assert.ok(!re.test(html), 'banned pattern leaked: ' + re);
});

test('homepage carries the photo under the bundle card, framed in navy and gold', () => {
  const html = views.publicPage({
    prices: [], updatedAt: new Date('2026-12-31T10:00:00Z'), signals: [],
    summary: { dateLabel: 'x', newToday: [], openToday: [], resolvedToday: [], buysToday: 0, sellsToday: 0 },
    winLoss: { won: 0, lost: 0 }, newPairsToday: new Set(), unlockedIds: new Set(),
    priceByPair: {}, calendar: { ok: true, events: [] }, indicatorAvailability: {},
  });
  const frameAt = html.indexOf('id="cheat-sheet"');
  const bundleAt = html.indexOf('Both instruments — FLR + FBPI');
  assert.ok(frameAt > bundleAt, 'the framed photo sits under the bundle card');
  assert.ok(html.includes('FLR - FBPI Cheat Sheet'), 'gold title names it');
  assert.ok(html.includes('<img class="csb-photo" src="/flr-fbpi-cheat-sheet.jpg"'), 'the photo itself, as is');
  assert.ok(html.includes('.csb{background:#0a1e3c'), 'the frame is navy');
  assert.ok(html.includes('#c9a227'), 'the frame is gold');
});

test('the cheat sheet picture is the owner\u2019s screenshot, byte-for-byte', () => {
  const buf = cheatSheetImage.imageBuffer();
  assert.equal(buf.length, IMAGE_BYTES);
  assert.equal(crypto.createHash('sha256').update(buf).digest('hex'), IMAGE_SHA256);
  assert.equal(cheatSheetImage.isAvailable(), true);
  assert.equal(buf[0], 0xff); assert.equal(buf[1], 0xd8); // JPEG SOI marker
});

test('bundle download page lists the cheat sheet with its download link', () => {
  const order = { access_token: 'BTOK', product: 'bundle', amount_cents: 29900, paid_at: null, created_at: new Date().toISOString() };
  const html = views.indicatorDownloadPage({ order });
  assert.ok(html.includes('/download/BTOK/cheatsheet'), 'cheatsheet download link');
  assert.ok(html.includes('FLR-FBPI-Cheat-Sheet.html'), 'cheatsheet filename');
  const single = views.indicatorDownloadPage({ order: { ...order, access_token: 'FTOK', product: 'flr', amount_cents: 14900 } });
  assert.ok(!single.includes('cheatsheet'), 'single order page must not list the cheat sheet');
});

async function startServer() {
  const port = await new Promise((resolve, reject) => {
    const srv = net.createServer(); srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
  });
  const env = { ...process.env, PORT: String(port), DATABASE_PATH: process.env.DATABASE_PATH,
    BASE_URL: `http://127.0.0.1:${port}`, OWNER_PASSCODE: 'fake-test-passcode' };
  for (const k of Object.keys(env)) if (/^(SMTP|STRIPE|TELEGRAM|DISCORD|ELEVENLABS)_/.test(k)) delete env[k];
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; child.stdout.on('data', (d) => log += d); child.stderr.on('data', (d) => log += d);
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; ; i++) {
    try { if ((await fetch(base + '/healthz')).ok) break; } catch (_) { /* not up yet */ }
    if (i > 100 || child.exitCode !== null) throw new Error('server did not start: ' + log);
    await new Promise((r) => setTimeout(r, 50));
  }
  return { child, base };
}

test('token gate: bundle order downloads the sheet, single order cannot', async () => {
  const bundle = db.createIndicatorOrder({ product: 'bundle', buyerName: 'Bun', buyerEmail: 'bun@example.test', accessToken: 'bundle-tok', amountCents: 29900 });
  db.markIndicatorOrderPaid(bundle.id, 'pi_bundle_test');
  const single = db.createIndicatorOrder({ product: 'flr', buyerName: 'Sin', buyerEmail: 'sin@example.test', accessToken: 'single-tok', amountCents: 14900 });
  db.markIndicatorOrderPaid(single.id, 'pi_single_test');
  const { child, base } = await startServer();
  try {
    const res = await fetch(base + '/download/bundle-tok/cheatsheet');
    assert.equal(res.status, 200, 'bundle order downloads the cheat sheet');
    assert.ok((res.headers.get('content-disposition') || '').includes('FLR-FBPI-Cheat-Sheet.html'));
    const bytes = Buffer.from(await res.arrayBuffer());
    assert.equal(bytes.length, SHEET_BYTES);
    assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), SHEET_SHA256, 'byte-for-byte the approved sheet');
    assert.equal((await fetch(base + '/download/single-tok/cheatsheet')).status, 404, 'single-indicator order refused');
    assert.equal((await fetch(base + '/download/nope-tok/cheatsheet')).status, 404, 'unknown token refused');
    const img = await fetch(base + '/flr-fbpi-cheat-sheet.jpg');
    assert.equal(img.status, 200, 'the picture route serves publicly');
    assert.ok((img.headers.get('content-type') || '').includes('image/jpeg'));
    const imgBytes = Buffer.from(await img.arrayBuffer());
    assert.equal(imgBytes.length, IMAGE_BYTES);
    assert.equal(crypto.createHash('sha256').update(imgBytes).digest('hex'), IMAGE_SHA256, 'the served picture is the owner\u2019s screenshot, unchanged');
  } finally {
    child.kill();
  }
});
