'use strict';
// Owner-only price-hit tracking for published Five Nine Entry signals:
// the first touch of TP1, TP2 and the stop loss is recorded from the
// live prices. TP2 hits are record-only; a FRESH TP1 hit auto-marks
// the signal 'won' and the FIRST stop-loss hit auto-marks it 'lost'
// (owner's rules, 2026-12-21 and 2026-12-19 — first finish line
// crossed decides; a TP1 stamp from before the TP1-win rule never
// closes a signal retroactively). No buyer closing email is created
// by a hit, and nothing about the tracking is rendered outside the
// Owner view. Each test uses its own pair so the shared test
// database cannot cross-talk between tests.
const fs = require('fs'); const os = require('os'); const path = require('path');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-hit-tracking-'));
process.env.DATABASE_PATH = path.join(dir, 'test.db');
const test = require('node:test'); const assert = require('node:assert/strict');
const db = require('../src/db');
const prices = require('../src/prices');
const views = require('../src/views');

let seq = 0;
function record(clientId, extra) {
  return Object.assign({
    client_id: clientId, pair: 'EURUSD', timeframe: 'D1', direction: 'BUY', rank: '',
    opening_price: 1.1, opening_time: '2026.12.18 10:00:00', stop_loss: 1.095,
    renko_dot: 'MAIN', renko_dot_time: '2026.12.17 00:00:00', tp1: 1.108, tp2: 1.116,
    tp3_status: 'waiting', tp3_price: null, tp3_time: null,
    tp2_floor_reached: false, tp2_floor_price: null, tp2_floor_time: null,
  }, extra || {});
}
function publish(extra, publicPair) {
  seq++;
  const { draft } = db.upsertFiveNineDraft(record('hit-' + seq, extra));
  const out = db.publishFiveNineDraft(draft.id, publicPair);
  assert.equal(out.created, true);
  return out.signal;
}
const evaluate = (pair, price) => prices.evaluateSignals(db, [{ pair, price }]);
const closingEmailCount = () => db.db.prepare('SELECT COUNT(*) n FROM signal_closing_emails').get().n;
const tp3RecCount = () => db.db.prepare('SELECT COUNT(*) n FROM signal_tp3_recommendations').get().n;

test('BUY: TP1 hit — recorded and auto-marks the signal won; nothing else happens', () => {
  const s = publish({}, 'EUR/USD');
  const hits = evaluate('EUR/USD', 1.11); // past TP1 1.108, short of TP2 1.116
  assert.deepEqual(hits, [{ signalId: s.id, level: 'tp1' }]);
  const after = db.getSignal(s.id);
  assert.ok(after.tp1_hit_at);
  assert.equal(after.tp2_hit_at, null);
  assert.equal(after.sl_hit_at, null);
  // A fresh TP1 hit is the win decider now (2026-12-21 rule).
  assert.equal(after.status, 'won');
  assert.equal(after.auto_result, 'tp1');
  assert.ok(after.closed_at);
  assert.equal(closingEmailCount(), 0);
  assert.equal(tp3RecCount(), 0);
});

test('BUY: one move past TP2 records TP1 and TP2 together and closes the signal won at TP1', () => {
  const s = publish({
    pair: 'GBPUSD', opening_price: 1.27, stop_loss: 1.265, tp1: 1.278, tp2: 1.286,
  }, 'GBP/USD');
  const hits = evaluate('GBP/USD', 1.29);
  assert.deepEqual(hits, [{ signalId: s.id, level: 'tp1' }, { signalId: s.id, level: 'tp2' }]);
  const after = db.getSignal(s.id);
  assert.ok(after.tp1_hit_at && after.tp2_hit_at);
  assert.equal(after.sl_hit_at, null);
  assert.equal(after.status, 'won');
  assert.equal(after.auto_result, 'tp1');
  assert.deepEqual(evaluate('GBP/USD', 1.3), []); // finished signals are not tracked
  const again = db.getSignal(s.id);
  assert.equal(again.tp1_hit_at, after.tp1_hit_at);
  assert.equal(again.tp2_hit_at, after.tp2_hit_at);
});

test('BUY: stop loss hit recorded on its own', () => {
  const s = publish({
    pair: 'USDCHF', opening_price: 0.88, stop_loss: 0.875, tp1: 0.888, tp2: 0.896,
  }, 'USD/CHF');
  const hits = evaluate('USD/CHF', 0.87);
  assert.deepEqual(hits, [{ signalId: s.id, level: 'sl' }]);
  const after = db.getSignal(s.id);
  assert.ok(after.sl_hit_at);
  assert.equal(after.tp1_hit_at, null);
  assert.equal(after.tp2_hit_at, null);
  // First SL hit auto-marks the signal lost (2026-12-19 rule).
  assert.equal(after.status, 'lost');
  assert.ok(after.closed_at);
});

test('a pre-rule TP1 stamp does not close the signal; a later SL hit still marks it lost', () => {
  const s = publish({
    pair: 'AUDUSD', opening_price: 0.65, stop_loss: 0.645, tp1: 0.658, tp2: 0.666,
  }, 'AUD/USD');
  // A TP1 stamp recorded before the 2026-12-21 TP1-win rule shipped:
  // the rule fires on fresh hits only, so this signal stays open and
  // its levels keep recording independently.
  db.db.prepare('UPDATE signals SET tp1_hit_at = ? WHERE id = ?').run('2026-12-20T12:00:00.000Z', s.id);
  const hits = evaluate('AUD/USD', 0.64);
  assert.deepEqual(hits, [{ signalId: s.id, level: 'sl' }]);
  const after = db.getSignal(s.id);
  assert.ok(after.tp1_hit_at && after.sl_hit_at);
  assert.equal(after.status, 'lost');
  assert.equal(after.auto_result, 'sl');
});

test('SELL: direction-aware TP1 hit records and marks won; a finished signal is not tracked further', () => {
  const s = publish({
    pair: 'AUDJPY', direction: 'SELL', opening_price: 103.789, stop_loss: 104.5,
    tp1: 102.989, tp2: 102.189,
  }, 'AUD/JPY');
  assert.deepEqual(evaluate('AUD/JPY', 102.5), [{ signalId: s.id, level: 'tp1' }]);
  const after = db.getSignal(s.id);
  assert.ok(after.tp1_hit_at);
  assert.equal(after.status, 'won');
  assert.equal(after.auto_result, 'tp1');
  // Closed at TP1: TP2-ward and SL-ward moves record nothing more.
  assert.deepEqual(evaluate('AUD/JPY', 102.0), []);
  assert.deepEqual(evaluate('AUD/JPY', 104.6), []);
  const end = db.getSignal(s.id);
  assert.equal(end.tp2_hit_at, null);
  assert.equal(end.sl_hit_at, null);
  assert.equal(end.status, 'won');
  assert.equal(closingEmailCount(), 0);
});

test('no touch, no record; missing price is skipped', () => {
  const s = publish({
    pair: 'NZDUSD', opening_price: 0.61, stop_loss: 0.605, tp1: 0.618, tp2: 0.626,
  }, 'NZD/USD');
  assert.deepEqual(evaluate('NZD/USD', 0.61), []);
  assert.deepEqual(prices.evaluateSignals(db, [{ pair: 'NZD/USD', price: null }]), []);
  const after = db.getSignal(s.id);
  assert.equal(after.tp1_hit_at, null);
  assert.equal(after.tp2_hit_at, null);
  assert.equal(after.sl_hit_at, null);
});

test('first hit only: a stored hit time is never moved by a later evaluation', () => {
  const s = publish({
    pair: 'USDCAD', opening_price: 1.36, stop_loss: 1.355, tp1: 1.368, tp2: 1.376,
  }, 'USD/CAD');
  evaluate('USD/CAD', 1.37);
  const sentinel = '2001-02-03T04:05:06.000Z';
  db.db.prepare('UPDATE signals SET tp1_hit_at = ? WHERE id = ?').run(sentinel, s.id);
  assert.deepEqual(evaluate('USD/CAD', 1.38).filter((h) => h.level === 'tp1'), []);
  assert.equal(db.getSignal(s.id).tp1_hit_at, sentinel);
});

test('a closed Five Nine signal is not tracked', () => {
  const s = publish({
    pair: 'CADJPY', opening_price: 108.5, stop_loss: 108.0, tp1: 109.3, tp2: 110.1,
  }, 'CAD/JPY');
  db.setSignalStatus(s.id, 'won');
  assert.deepEqual(evaluate('CAD/JPY', 110.5), []);
  const after = db.getSignal(s.id);
  assert.equal(after.tp1_hit_at, null);
  assert.equal(after.status, 'won');
});

test('legacy hand-typed signals still auto-close on TP/SL touch, unchanged', () => {
  const won = db.createSignal({ pair: 'EUR/GBP', direction: 'BUY', entry: 0.85, takeProfit: 0.86, stopLoss: 0.84 });
  const lost = db.createSignal({ pair: 'EUR/JPY', direction: 'SELL', entry: 163.5, takeProfit: 162.5, stopLoss: 164.5 });
  prices.evaluateSignals(db, [{ pair: 'EUR/GBP', price: 0.865 }, { pair: 'EUR/JPY', price: 164.6 }]);
  assert.equal(db.getSignal(won.id).status, 'won');
  assert.equal(db.getSignal(lost.id).status, 'lost');
  // A legacy auto-close here creates no closing emails by itself —
  // those are created only by the owner's manual close route.
  assert.equal(closingEmailCount(), 0);
});

test('Owner view shows hit state and ET hit time; public and buyer views show nothing of it', () => {
  const s = publish({
    pair: 'EURAUD', opening_price: 1.62, stop_loss: 1.615, tp1: 1.628, tp2: 1.636,
  }, 'EUR/AUD');
  evaluate('EUR/AUD', 1.63);
  // Pin the hit time to a distinctive past instant so its Eastern-time
  // rendering cannot be confused with the signal's Posted time.
  db.db.prepare('UPDATE signals SET tp1_hit_at = ? WHERE id = ?')
    .run('2026-12-10T15:04:00.000Z', s.id);
  // The fresh TP1 hit auto-closed this signal under the 2026-12-21
  // rule; reopen it to mirror a hit recorded before that rule shipped
  // (a still-open signal carrying an old TP1 stamp). The Owner hit
  // line renders on open signals, as it always has — finished signals
  // show it in neither the open table nor the history rows.
  db.db.prepare("UPDATE signals SET status = 'open', auto_result = NULL, closed_at = NULL WHERE id = ?").run(s.id);
  const signal = db.getSignal(s.id);
  const hitTimeET = views.fmtTime(signal.tp1_hit_at);

  const owner = views.ownerPage({
    signals: [signal], orders: [], indicatorOrders: [], leads: [], alertSubscribers: [],
    pairStats: [], todayPairStats: {}, dailySummary: null, storeHealth: null,
    smtpConfigured: true, fiveNineDrafts: [], closingEmails: [], tp3Recommendations: [],
    tp3RecommendationEmails: [], tp3RecommendationOwnerEmails: [], levelHitEmails: [],
    notice: '', error: '',
  });
  assert.ok(owner.includes('Price hits (Owner only)'));
  assert.ok(owner.includes('TP1 1.628'));
  assert.ok(owner.includes('HIT'));
  assert.ok(owner.includes(hitTimeET), 'hit time in Eastern time');
  assert.ok(owner.includes('TP2 1.636 — not hit'));
  assert.ok(owner.includes('SL 1.615 — not hit'));
  // No recipient rows exist yet: the hit's Owner email shows pending
  // with its Send control.
  assert.ok(owner.includes('TP1 owner email:'));
  assert.ok(owner.includes('Pending — not sent'));
  assert.ok(owner.includes(`/owner/signals/${s.id}/level-hits/tp1/resend`));

  const pub = views.publicPage({
    prices: [{ pair: 'EUR/AUD', price: 1.63, changePct: 0, dayHigh: null, dayLow: null, prevClose: null, open: null, source: 'live', sparkline: [] }],
    updatedAt: new Date().toISOString(),
    signals: [signal],
    summary: { dateLabel: 'Friday, December 18, 2026', newToday: [], buysToday: 0, sellsToday: 0, openToday: [], resolvedToday: [] },
    winLoss: { won: 0, lost: 0 }, newPairsToday: new Set(), unlockedIds: new Set(),
    priceByPair: { 'EUR/AUD': 1.63 }, calendar: null, indicatorAvailability: {},
  });
  assert.ok(!pub.includes('Price hits'));
  assert.ok(!pub.includes('owner email'));
  assert.ok(!pub.includes(hitTimeET));

  const unlock = views.unlockPage({
    order: {
      buyer_name: 'Buyer', buyer_email: 'buyer@example.test', access_token: 'tok',
      amount_cents: 2000, status: 'paid', created_at: signal.created_at, paid_at: signal.created_at,
    },
    signal, isFirstPurchase: false,
  });
  assert.ok(!unlock.includes('Price hits'));
  assert.ok(!unlock.includes(hitTimeET));
});
