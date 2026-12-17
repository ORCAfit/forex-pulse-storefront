'use strict';
const fs = require('fs'); const os = require('os'); const path = require('path');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-draft-history-'));
process.env.DATABASE_PATH = path.join(dir, 'test.db');
const test = require('node:test'); const assert = require('node:assert/strict');
const views = require('../src/views');

let nextId = 1;
function draft(status, pair, extra) {
  return Object.assign({
    id: nextId++, client_id: 'history-test-' + pair + '-' + status, pair,
    timeframe: 'D1', direction: 'SELL', rank: 'DOM', opening_price: 103.789,
    opening_time: '2026.12.17 10:00:00', stop_loss: 104.5, renko_dot: 'WEAK',
    renko_dot_time: '2026.12.16 00:00:00', tp1: 102.989, tp2: 102.189,
    tp3_status: 'waiting', tp3_price: null, tp3_time: null, status,
    signal_id: status === 'published' ? 7 : null,
    created_at: '2026-12-17T15:52:00.000Z', updated_at: '2026-12-17T15:52:00.000Z',
  }, extra || {});
}

function draftsBox(fiveNineDrafts) {
  const html = views.ownerPage({
    signals: [], orders: [], indicatorOrders: [], leads: [], alertSubscribers: [],
    pairStats: {}, todayPairStats: {}, dailySummary: null, storeHealth: null,
    smtpConfigured: true, fiveNineDrafts, closingEmails: [], tp3Recommendations: [],
    tp3RecommendationEmails: [], tp3RecommendationOwnerEmails: [], notice: '', error: '',
  });
  const a = html.indexOf('<h2>Five Nine Entry drafts');
  assert.notEqual(a, -1);
  const b = html.indexOf('<h2>Daily summary', a);
  assert.notEqual(b, -1);
  return html.slice(a, b);
}

test('waiting stays up front; published and discarded tuck into closed history at the bottom of the same box', () => {
  const box = draftsBox([
    draft('discarded', 'AUDJPY'),
    draft('draft', 'EURUSD'),
    draft('published', 'GBPJPY'),
    draft('discarded', 'NZDJPY'),
  ]);
  assert.ok(box.includes('Five Nine Entry drafts (1 waiting)'));
  const detailsAt = box.indexOf('<details>');
  assert.notEqual(detailsAt, -1);
  // Closed by default: no open attribute anywhere on the disclosure.
  assert.ok(!/<details[^>]*\bopen\b/.test(box));
  assert.ok(box.includes('Draft history (3) — published and discarded, tap to open'));
  const before = box.slice(0, detailsAt);
  const inside = box.slice(detailsAt, box.indexOf('</details>'));
  // Waiting draft fully visible up front, Publish and Discard unchanged.
  assert.ok(before.includes('EURUSD D1'));
  assert.ok(before.includes('Publish signal'));
  assert.ok(before.includes('>Discard</button>'));
  assert.ok(!before.includes('AUDJPY D1'));
  assert.ok(!before.includes('GBPJPY D1'));
  assert.ok(!before.includes('NZDJPY D1'));
  // History keeps the full record detail, with no publish/discard actions.
  for (const pair of ['AUDJPY', 'GBPJPY', 'NZDJPY']) {
    assert.ok(inside.includes(pair + ' D1'), pair);
    assert.ok(inside.includes('history-test-' + pair), pair);
  }
  assert.ok(inside.includes('Opening price'));
  assert.ok(inside.includes('Stop loss'));
  assert.ok(inside.includes('TP1'));
  assert.ok(inside.includes('TP2'));
  assert.ok(inside.includes('TP3'));
  assert.ok(inside.includes('Published (signal #7)'));
  assert.ok(inside.includes('Discarded'));
  assert.ok(!inside.includes('Publish signal'));
  // Same box: the history line closes before this section ends.
  assert.ok(box.indexOf('</details>') < box.indexOf('</section>'));
});

test('empty states: none at all, none waiting with history, waiting only', () => {
  const none = draftsBox([]);
  assert.ok(none.includes('(0 waiting)'));
  assert.ok(none.includes('No Five Nine Entry drafts yet.'));
  assert.ok(!none.includes('<details>'));

  // His screen after the test: 0 waiting, 2 discarded records.
  const historyOnly = draftsBox([draft('discarded', 'AUDJPY'), draft('discarded', 'AUDJPY')]);
  assert.ok(historyOnly.includes('(0 waiting)'));
  assert.ok(historyOnly.includes('No drafts waiting.'));
  assert.ok(historyOnly.includes('Draft history (2) — published and discarded, tap to open'));
  assert.ok(!/<details[^>]*\bopen\b/.test(historyOnly));
  assert.ok(!historyOnly.slice(0, historyOnly.indexOf('<details>')).includes('AUDJPY D1'));

  const waitingOnly = draftsBox([draft('draft', 'EURUSD')]);
  assert.ok(waitingOnly.includes('(1 waiting)'));
  assert.ok(waitingOnly.includes('EURUSD D1'));
  assert.ok(waitingOnly.includes('Publish signal'));
  assert.ok(!waitingOnly.includes('<details>'));
  assert.ok(!waitingOnly.includes('Draft history'));
});
