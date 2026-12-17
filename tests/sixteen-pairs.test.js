'use strict';
const fs = require('fs'); const os = require('os'); const path = require('path');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-sixteen-'));
process.env.DATABASE_PATH = path.join(dir, 'test.db');
const test = require('node:test'); const assert = require('node:assert/strict');
const { PAIRS, crossRate } = require('../src/prices');
const fiveNine = require('../src/five-nine-entry');
const views = require('../src/views');
const db = require('../src/db');

const ORDER = ['EUR/USD','USD/JPY','GBP/USD','USD/CHF','AUD/USD','USD/CAD','NZD/USD','GBP/JPY','AUD/JPY','CHF/JPY','CAD/JPY','EUR/AUD','EUR/GBP','EUR/JPY','GBP/AUD','NZD/JPY'];
const SIX = ['CAD/JPY','EUR/AUD','EUR/GBP','EUR/JPY','GBP/AUD','NZD/JPY'];
const all = (html, re) => [...html.matchAll(re)].map((m) => m[1]);
function section(html, start, end) {
  const a = html.indexOf(start); assert.notEqual(a, -1, start);
  const b = html.indexOf(end, a); assert.notEqual(b, -1, end);
  return html.slice(a, b);
}

test('exactly the 16 Entry pairs, no duplicates, correct symbols/decimals/fallback', () => {
  assert.deepEqual(PAIRS.map((p) => p.pair), ORDER);
  assert.equal(new Set(ORDER).size, 16);
  assert.deepEqual(new Set(PAIRS.map((p) => p.pair.replace('/', ''))), new Set(fiveNine.INDICATOR_PAIRS));
  const by = Object.fromEntries(PAIRS.map((p) => [p.pair, p]));
  for (const p of SIX) assert.equal(by[p].symbol, p.replace('/', '') + '=X', p);
  for (const p of ['CAD/JPY','EUR/JPY','NZD/JPY']) { assert.equal(by[p].decimals, 3); assert.equal(by[p].pip, 0.01); }
  for (const p of ['EUR/AUD','EUR/GBP','GBP/AUD']) { assert.equal(by[p].decimals, 4); assert.equal(by[p].pip, 0.0001); }
  const rates = { EUR: 0.9, GBP: 0.8, AUD: 1.5, NZD: 1.7, CAD: 1.4, CHF: 0.88, JPY: 150 };
  for (const p of ORDER) assert.ok(crossRate(rates, p) > 0, p);
  assert.equal(crossRate(rates, 'CAD/JPY'), 150 / 1.4);
  assert.equal(crossRate(rates, 'EUR/AUD'), 1.5 / 0.9);
  assert.equal(crossRate(rates, 'EUR/GBP'), 0.8 / 0.9);
  assert.equal(crossRate(rates, 'EUR/JPY'), 150 / 0.9);
  assert.equal(crossRate(rates, 'GBP/AUD'), 1.5 / 0.8);
  assert.equal(crossRate(rates, 'NZD/JPY'), 150 / 1.7);
});

test('public surfaces each carry 16: Live prices, Matrix Pair, Cards pair area, Filter', () => {
  const prices = PAIRS.map((p) => ({ pair: p.pair, price: 1.2345, changePct: 0.1, dayHigh: 1.24, dayLow: 1.22, prevClose: 1.23, open: 1.23, source: 'live', sparkline: [1.22, 1.23, 1.2345] }));
  const html = views.publicPage({
    prices, updatedAt: new Date().toISOString(), signals: [],
    summary: { newToday: [], openToday: [], resolvedToday: [], dateLabel: 'Test', buysToday: 0, sellsToday: 0 },
    winLoss: { won: 0, lost: 0 }, newPairsToday: new Set(), unlockedIds: new Set(),
    priceByPair: {}, calendar: { events: [], ok: false }, indicatorAvailability: {},
  });
  const live = section(html, 'id="price-list"', 'id="matrix-view"');
  assert.deepEqual(all(live, /class="pair-row" data-pair="([^"]+)"/g), ORDER, 'Live prices');
  const matrix = section(html, 'id="matrix-view"', 'id="cards-view"');
  assert.ok(matrix.includes('<th>PAIR</th>'));
  assert.deepEqual(all(matrix, /class="mx-row" data-pair="([^"]+)"/g), ORDER, 'Matrix');
  const cards = section(html, 'id="cards-view"', 'id="signals"');
  assert.deepEqual(all(cards, /class="pair-card" data-pair="([^"]+)"/g), ORDER, 'Cards pair area');
  assert.ok(matrix.includes('<th>PAIR</th><th>D1</th><th>H4</th><th>H1</th>'));
  for (const p of SIX) {
    // Own Matrix row under PAIR/D1/H4/H1 (D1 + empty H4/H1 cells).
    const row = matrix.match(new RegExp(`<tr class="mx-row" data-pair="${p}"[^>]*>[\\s\\S]*?</tr>`));
    assert.ok(row, 'matrix row ' + p); assert.equal((row[0].match(/<td>/g) || []).length, 4, p);
    // Cards pair area: name, working price, and up/down change.
    const card = cards.match(new RegExp(`<div class="pair-card" data-pair="${p}"[^>]*>[\\s\\S]*?</div>\\s*</div>`));
    assert.ok(card, 'card ' + p);
    assert.ok(card[0].includes(`data-live-price="${p}"`), p);
    assert.ok(/>1\.23[45]?</.test(card[0]) || card[0].includes('1.234') || card[0].includes('1.235'), 'price ' + p + ' ' + card[0]);
    assert.ok(card[0].includes('▲ 0.10%'), 'change ' + p);
  }
  const filter = section(html, 'id="pair-filter"', '</select>');
  assert.deepEqual(all(filter, /<option value="([^"]+)"/g), ['All pairs', ...ORDER], 'Filter by pair');
});

test('Owner manual dropdowns carry the six; D1 drafts publish, non-D1 blocked', () => {
  const owner = views.ownerPage({
    signals: [], orders: [], indicatorOrders: [], leads: [], alertSubscribers: [],
    pairStats: {}, todayPairStats: {}, dailySummary: null, storeHealth: null,
    smtpConfigured: true, fiveNineDrafts: [], closingEmails: [], tp3Recommendations: [],
    tp3RecommendationEmails: [], tp3RecommendationOwnerEmails: [], notice: '', error: '',
  });
  // New Buy + New Sell dropdowns: every pair option appears exactly twice.
  for (const p of ORDER) assert.equal(owner.split(`<option value="${p}">${p}</option>`).length - 1, 2, p);

  for (const pub of SIX) {
    const pair = pub.replace('/', '');
    const rec = { client_id: 'sixteen-' + pair, pair, timeframe: 'D1', direction: 'BUY', rank: '',
      opening_price: 100, opening_time: '2026.12.17 00:00:00', stop_loss: 99, renko_dot: 'MAIN',
      renko_dot_time: '2026.12.17 00:00:00', tp1: 100.8, tp2: 101.6, tp3_status: 'waiting',
      tp3_price: null, tp3_time: null };
    const { draft } = db.upsertFiveNineDraft(rec);
    assert.equal(fiveNine.publishBlockReason(draft), null, pub);
    const out = db.publishFiveNineDraft(draft.id, fiveNine.publicPair(pair));
    assert.equal(out.created, true); assert.equal(out.signal.pair, pub); assert.equal(out.signal.status, 'open');
    const h4 = db.upsertFiveNineDraft({ ...rec, client_id: 'sixteen-h4-' + pair, timeframe: 'H4' }).draft;
    assert.match(fiveNine.publishBlockReason(h4), /Not D1/);
  }
  // All 16 D1 publishable at the gate.
  for (const pair of fiveNine.INDICATOR_PAIRS) {
    assert.equal(fiveNine.publishBlockReason({ status: 'draft', timeframe: 'D1', pair }), null, pair);
  }
});
