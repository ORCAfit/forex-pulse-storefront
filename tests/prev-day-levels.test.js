'use strict';
// Previous-day D1 levels (owner order, 2026-12-31): the indicator may
// send the previous closed D1 bar for a draft's pair — prev_open,
// prev_high, prev_low, prev_close — strictly all four or none. The
// values ride the draft onto the published signal (Owner Publish
// click and auto-publish both run db.publishFiveNineDraft) and are
// buyer-only: they render solely on the unlocked signal views under
// "The setup behind this signal", never on a locked, public or
// unauthenticated surface. This replaced the handwritten pair setup
// notes the same day — no Owner note box or note route remains.
const fs = require('fs'); const os = require('os'); const path = require('path');
const crypto = require('crypto'); const net = require('net');
const { spawn } = require('child_process');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-prev-levels-'));
process.env.DATABASE_PATH = path.join(dir, 'test.db');
const test = require('node:test'); const assert = require('node:assert/strict');
const views = require('../src/views');
const db = require('../src/db');
const fiveNine = require('../src/five-nine-entry');
const { PAIRS } = require('../src/prices');

const HEADING = 'The setup behind this signal';
const CAPTION = "From yesterday's daily bar (D1)";
// EUR/USD previous bar, formatted at the pair's 4 decimals.
const PREV = { prev_open: 1.0711, prev_high: 1.0799, prev_low: 1.0655, prev_close: 1.0744 };
const PREV_FMT = ['1.0711', '1.0799', '1.0655', '1.0744'];

const baseRecord = (extra) => Object.assign({
  client_id: 'prev-unit-1', pair: 'EURUSD', timeframe: 'D1', direction: 'BUY', rank: '',
  opening_price: 1.0852, opening_time: '2026.12.31 10:00:00', stop_loss: 1.0770,
  renko_dot: 'MAIN', renko_dot_time: '2026.12.31 00:00:00', tp1: 1.0932, tp2: 1.1012,
  tp3_status: 'waiting', tp3_price: null, tp3_time: null,
}, extra || {});

test('ingest accepts a record carrying all four previous-day fields', () => {
  const cleaned = fiveNine.validateRecord(baseRecord(PREV));
  assert.ok(cleaned);
  assert.equal(cleaned.prev_open, PREV.prev_open);
  assert.equal(cleaned.prev_high, PREV.prev_high);
  assert.equal(cleaned.prev_low, PREV.prev_low);
  assert.equal(cleaned.prev_close, PREV.prev_close);
});

test('ingest still accepts a record with no previous-day fields (older EA)', () => {
  const cleaned = fiveNine.validateRecord(baseRecord());
  assert.ok(cleaned);
  assert.equal(cleaned.prev_open, null);
  assert.equal(cleaned.prev_high, null);
  assert.equal(cleaned.prev_low, null);
  assert.equal(cleaned.prev_close, null);
});

test('ingest rejects a partial previous-day set and an impossible bar', () => {
  assert.equal(fiveNine.validateRecord(baseRecord({ prev_open: 1.0711 })), null);
  assert.equal(fiveNine.validateRecord(baseRecord({ prev_open: 1.0711, prev_high: 1.0799, prev_low: 1.0655 })), null);
  // High below the low is not a bar.
  assert.equal(fiveNine.validateRecord(baseRecord({ ...PREV, prev_high: 1.0600 })), null);
  // A non-positive value is not a price.
  assert.equal(fiveNine.validateRecord(baseRecord({ ...PREV, prev_close: 0 })), null);
  assert.equal(fiveNine.validateRecord(baseRecord({ ...PREV, prev_low: -1.0655 })), null);
});

const baseSignal = {
  id: 78, pair: 'EUR/USD', direction: 'BUY', entry: 1.0852, take_profit: 1.0932,
  stop_loss: 1.077, tp1: 1.0932, tp2: 1.1012, tp3_status: 'waiting', tp3_price: null,
  tp3_time: null, timeframe: 'D1', source: 'five_nine_entry', status: 'open',
  created_at: '2026-12-31T15:00:00.000Z', ...PREV,
};
const paidOrder = {
  id: 6, signal_id: 78, buyer_name: 'Test Buyer', buyer_email: 'buyer@example.com',
  access_token: 'fake-prev-token', status: 'paid', amount_cents: 2000,
};

function publicHtml(signals, unlockedIds) {
  const prices = PAIRS.map((p) => ({ pair: p.pair, price: 1.2345, changePct: 0.1, dayHigh: 1.24, dayLow: 1.22, prevClose: 1.23, open: 1.23, source: 'live', sparkline: [1.22, 1.23, 1.2345] }));
  return views.publicPage({
    prices, updatedAt: new Date().toISOString(), signals,
    summary: { newToday: [], openToday: [], resolvedToday: [], dateLabel: 'Test', buysToday: 0, sellsToday: 0 },
    winLoss: { won: 0, lost: 0 }, newPairsToday: new Set(), unlockedIds,
    priceByPair: {}, calendar: { events: [], ok: false }, indicatorAvailability: {},
  });
}

test('unlocked buyer views show the four levels under the exact heading and caption', () => {
  const unlock = views.unlockPage({ order: paidOrder, signal: baseSignal, isFirstPurchase: false });
  assert.ok(unlock.includes(HEADING));
  assert.ok(unlock.includes(CAPTION));
  for (const v of PREV_FMT) assert.ok(unlock.includes(v), `unlock page carries ${v}`);
  const success = views.successPage({ order: paidOrder, signal: baseSignal, emailSent: false, isFirstPurchase: false });
  assert.ok(success.includes(HEADING));
  assert.ok(success.includes(CAPTION));
  for (const v of PREV_FMT) assert.ok(success.includes(v), `success page carries ${v}`);
  // The unlocked card on the homepage (buyer/member view) shows it too.
  const home = publicHtml([baseSignal], new Set([baseSignal.id]));
  assert.ok(home.includes(HEADING));
  assert.ok(home.includes(CAPTION));
  for (const v of PREV_FMT) assert.ok(home.includes(v), `unlocked card carries ${v}`);
});

test('locked and public views never carry the levels or the heading', () => {
  // Same open signal, NOT unlocked: the whole public page is clean.
  const locked = publicHtml([baseSignal], new Set());
  assert.ok(!locked.includes(HEADING));
  for (const v of PREV_FMT) assert.ok(!locked.includes(v), `locked page hides ${v}`);
  // A finished signal is public track record — still no levels.
  const finished = publicHtml([{ ...baseSignal, status: 'won' }], new Set([baseSignal.id]));
  assert.ok(!finished.includes(HEADING));
  for (const v of PREV_FMT) assert.ok(!finished.includes(v), `finished card hides ${v}`);
});

test('a signal with no previous-day bar renders no block on the unlocked views', () => {
  const bare = { ...baseSignal, prev_open: null, prev_high: null, prev_low: null, prev_close: null };
  const unlock = views.unlockPage({ order: paidOrder, signal: bare, isFirstPurchase: false });
  assert.ok(!unlock.includes(HEADING));
  const success = views.successPage({ order: paidOrder, signal: bare, emailSent: false, isFirstPurchase: false });
  assert.ok(!success.includes(HEADING));
  const home = publicHtml([bare], new Set([bare.id]));
  assert.ok(!home.includes(HEADING));
});

test('both publish paths carry the bar to the signal; the buyer page serves it; a bar-less draft shows no block', async () => {
  const port = await new Promise((resolve, reject) => {
    const srv = net.createServer(); srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
  });
  const key = crypto.randomBytes(24).toString('hex'); // fake, child env only
  const env = { ...process.env, PORT: String(port), DATABASE_PATH: process.env.DATABASE_PATH,
    FIVE_NINE_ENTRY_INGEST_KEY: key, OWNER_PASSCODE: 'fake-test-passcode',
    BASE_URL: `http://127.0.0.1:${port}` };
  for (const k of Object.keys(env)) if (/^(SMTP|STRIPE|TELEGRAM|DISCORD|ELEVENLABS)_/.test(k)) delete env[k];
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')],
    { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; child.stdout.on('data', (d) => log += d); child.stderr.on('data', (d) => log += d);
  const form = (body) => new URLSearchParams(body).toString();
  try {
    for (let i = 0; ; i++) {
      try { if ((await fetch(`http://127.0.0.1:${port}/healthz`)).ok) break; } catch (_) {}
      if (i > 100 || child.exitCode !== null) throw new Error('server did not start: ' + log);
      await new Promise((r) => setTimeout(r, 50));
    }
    const postForm = async (urlPath, body, cookie) => fetch(`http://127.0.0.1:${port}${urlPath}`, {
      method: 'POST', redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(cookie ? { Cookie: cookie } : {}) },
      body: form(body) });
    const ingest = async (body) => {
      const res = await fetch(`http://127.0.0.1:${port}/api/five-nine-entry/records`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Five-Nine-Entry-Key': key },
        body: JSON.stringify(body) });
      return { status: res.status, body: await res.json() };
    };

    // Owner login for the Publish click and the removal checks.
    const login = await postForm('/owner/login', { passcode: 'fake-test-passcode' });
    const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
    assert.ok(cookie);

    // The handwritten-note mechanism is gone: no box on the Owner page,
    // and its old save route no longer exists.
    const ownerHtml = await (await fetch(`http://127.0.0.1:${port}/owner`, { headers: { Cookie: cookie } })).text();
    assert.ok(!ownerHtml.includes('Pair Setup Notes'));
    const gone = await postForm('/owner/pair-setup-notes', { note_EURUSD: 'x' }, cookie);
    assert.equal(gone.status, 404);

    // Publish click path: ingest a EUR/USD draft WITH the bar (switch
    // off), then publish it from the Owner route — the signal carries
    // the four values.
    let r = await ingest(baseRecord({ client_id: 'prev-eur-1', ...PREV }));
    assert.equal(r.status, 201);
    assert.equal(r.body.status, 'draft');
    const draft = db.getFiveNineDraftByClientId('prev-eur-1');
    assert.equal(draft.prev_high, PREV.prev_high);
    const pub = await postForm(`/owner/five-nine-entry/${draft.id}/publish`, {}, cookie);
    assert.equal(pub.status, 302);
    const eurSignal = db.getSignal(db.getFiveNineDraft(draft.id).signal_id);
    assert.equal(eurSignal.pair, 'EUR/USD');
    assert.equal(eurSignal.prev_open, PREV.prev_open);
    assert.equal(eurSignal.prev_high, PREV.prev_high);
    assert.equal(eurSignal.prev_low, PREV.prev_low);
    assert.equal(eurSignal.prev_close, PREV.prev_close);

    // The buyer's unlock link serves the levels with the heading.
    const order = db.createOrder({ signalId: eurSignal.id, buyerName: 'Test Buyer', buyerEmail: 'buyer@example.com', accessToken: 'prev-test-token' });
    db.markOrderPaid(order.id, 'pi_test_fake');
    const unlockHtml = await (await fetch(`http://127.0.0.1:${port}/unlock/prev-test-token`)).text();
    assert.ok(unlockHtml.includes(HEADING));
    assert.ok(unlockHtml.includes(CAPTION));
    for (const v of PREV_FMT) assert.ok(unlockHtml.includes(v), `unlock link carries ${v}`);

    // The public homepage (signal locked for a visitor) never hints
    // the block exists.
    const homeHtml = await (await fetch(`http://127.0.0.1:${port}/`)).text();
    assert.ok(!homeHtml.includes(HEADING));

    // Auto-publish path: switch on, ingest an AUD/JPY draft with its
    // bar — it publishes itself and carries the values.
    db.setSetting('five_nine_auto_publish', 'on');
    r = await ingest({
      client_id: 'prev-jpy-1', pair: 'AUDJPY', timeframe: 'D1', direction: 'BUY', rank: '',
      opening_price: 105.100, opening_time: '2026.12.31 10:00:00', stop_loss: 104.300,
      renko_dot: 'MAIN', renko_dot_time: '2026.12.31 00:00:00', tp1: 105.900, tp2: 106.700,
      tp3_status: 'waiting', tp3_price: null, tp3_time: null,
      prev_open: 104.512, prev_high: 105.204, prev_low: 104.103, prev_close: 104.987,
    });
    assert.equal(r.status, 201);
    assert.equal(r.body.status, 'published');
    const jpySignal = db.getSignal(db.getFiveNineDraftByClientId('prev-jpy-1').signal_id);
    assert.equal(jpySignal.pair, 'AUD/JPY');
    assert.equal(jpySignal.prev_open, 104.512);
    assert.equal(jpySignal.prev_high, 105.204);
    assert.equal(jpySignal.prev_low, 104.103);
    assert.equal(jpySignal.prev_close, 104.987);

    // A draft with NO bar (older EA) publishes with NULL levels, and
    // its buyer's unlock page shows no block.
    r = await ingest({
      client_id: 'prev-gbp-1', pair: 'GBPUSD', timeframe: 'D1', direction: 'BUY', rank: '',
      opening_price: 1.2700, opening_time: '2026.12.31 10:00:00', stop_loss: 1.2620,
      renko_dot: 'MAIN', renko_dot_time: '2026.12.31 00:00:00', tp1: 1.2780, tp2: 1.2860,
      tp3_status: 'waiting', tp3_price: null, tp3_time: null,
    });
    assert.equal(r.status, 201);
    assert.equal(r.body.status, 'published');
    const gbpSignal = db.getSignal(db.getFiveNineDraftByClientId('prev-gbp-1').signal_id);
    assert.equal(gbpSignal.pair, 'GBP/USD');
    assert.equal(gbpSignal.prev_open, null);
    assert.equal(gbpSignal.prev_high, null);
    assert.equal(gbpSignal.prev_low, null);
    assert.equal(gbpSignal.prev_close, null);
    const gbpOrder = db.createOrder({ signalId: gbpSignal.id, buyerName: 'Test Buyer', buyerEmail: 'buyer@example.com', accessToken: 'prev-bare-token' });
    db.markOrderPaid(gbpOrder.id, 'pi_test_fake');
    const bareHtml = await (await fetch(`http://127.0.0.1:${port}/unlock/prev-bare-token`)).text();
    assert.ok(!bareHtml.includes(HEADING));
  } finally {
    child.kill('SIGKILL');
  }
});

test('buyer unlock email carries the setup levels when the signal has them', () => {
  const mail = require('../src/mail');
  const withPrev = {
    pair: 'EUR/USD', direction: 'BUY', entry: 1.0852, stop_loss: 1.077,
    take_profit: 1.0932, tp1: 1.0932, tp2: 1.1012, created_at: '2026-12-31T22:00:00.000Z',
    ...PREV,
  };
  const html = mail.signalEmailHtml({ buyerName: 'Buyer', signal: withPrev, unlockUrl: 'https://4xpulse.com/unlock/x' });
  assert.ok(html.includes(HEADING));
  assert.ok(html.includes(CAPTION));
  for (const v of PREV_FMT) assert.ok(html.includes(v), `unlock email should include ${v}`);
  const bare = { ...withPrev, prev_open: null, prev_high: null, prev_low: null, prev_close: null };
  const htmlBare = mail.signalEmailHtml({ buyerName: 'Buyer', signal: bare, unlockUrl: 'https://4xpulse.com/unlock/x' });
  assert.ok(!htmlBare.includes(HEADING));
});
