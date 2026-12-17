'use strict';
// 2026-12-17 change, owner's call: discarded = totally deleted (no pile,
// no history); published is the record, tucked under a closed history
// line at the bottom of the same Five Nine Entry drafts box.
const fs = require('fs'); const os = require('os'); const path = require('path');
const { execFileSync } = require('child_process');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-draft-history-'));
process.env.DATABASE_PATH = path.join(dir, 'test.db');
const test = require('node:test'); const assert = require('node:assert/strict');
const views = require('../src/views');
const db = require('../src/db');

let nextId = 1;
function draft(status, pair, extra) {
  return Object.assign({
    id: nextId++, client_id: 'history-test-' + pair + '-' + status + '-' + nextId, pair,
    timeframe: 'D1', direction: 'SELL', rank: 'DOM', opening_price: 103.789,
    opening_time: '2026.12.17 10:00:00', stop_loss: 104.5, renko_dot: 'WEAK',
    renko_dot_time: '2026.12.16 00:00:00', tp1: 102.989, tp2: 102.189,
    tp3_status: 'waiting', tp3_price: null, tp3_time: null, status,
    signal_id: status === 'published' ? 7 : null,
    created_at: '2026-12-17T15:52:00.000Z', updated_at: '2026-12-17T15:52:00.000Z',
  }, extra || {});
}
function record(clientId, extra) {
  return Object.assign({
    client_id: clientId, pair: 'AUDJPY', timeframe: 'D1', direction: 'SELL', rank: '',
    opening_price: 103.789, opening_time: '2026.12.17 10:00:00', stop_loss: 104.5,
    renko_dot: 'WEAK', renko_dot_time: '2026.12.16 00:00:00', tp1: 102.989, tp2: 102.189,
    tp3_status: 'waiting', tp3_price: null, tp3_time: null,
    tp2_floor_reached: false, tp2_floor_price: null, tp2_floor_time: null,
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

test('startup cleanup removes existing discarded rows, keeps waiting and published', () => {
  const oldPath = path.join(dir, 'old.db');
  const dbPath = JSON.stringify(path.join(__dirname, '..', 'src', 'db'));
  const run = (code) => execFileSync(process.execPath, ['-e', code],
    { env: { ...process.env, DATABASE_PATH: oldPath }, encoding: 'utf8' });
  run(`const db=require(${dbPath});
    const sql="INSERT INTO five_nine_entry_drafts (client_id,pair,timeframe,direction,rank,opening_price,opening_time,stop_loss,renko_dot,renko_dot_time,tp1,tp2,tp3_status,status,signal_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)";
    const ts='2026-12-17T15:52:00.000Z';
    for (const [id,st] of [['old-discarded-1','discarded'],['old-discarded-2','discarded'],['old-waiting','draft'],['old-published','published']])
      db.db.prepare(sql).run(id,'AUDJPY','D1','SELL','',103.789,'2026.12.17 10:00:00',104.5,'WEAK','2026.12.16 00:00:00',102.989,102.189,'waiting',st,null,ts,ts);`);
  const out = run(`const db=require(${dbPath});
    console.log(JSON.stringify(db.listFiveNineDrafts().map(d=>d.client_id+':'+d.status).sort()))`);
  assert.deepEqual(JSON.parse(out), ['old-published:published', 'old-waiting:draft']);
});

test('discard deletes the row outright; published is never deleted', () => {
  const { draft: d } = db.upsertFiveNineDraft(record('delete-me'));
  assert.equal(d.status, 'draft');
  const out = db.discardFiveNineDraft(d.id);
  assert.equal(out.deleted, true);
  assert.equal(db.getFiveNineDraft(d.id), null);
  assert.equal(db.getFiveNineDraftByClientId('delete-me'), null);
  assert.equal(db.discardFiveNineDraft(d.id), null);

  const pub = db.upsertFiveNineDraft(record('keep-published')).draft;
  db.db.prepare("UPDATE five_nine_entry_drafts SET status='published' WHERE id=?").run(pub.id);
  assert.equal(db.discardFiveNineDraft(pub.id).deleted, false);
  assert.equal(db.getFiveNineDraft(pub.id).status, 'published');
});

test('later TP3/floor for a deleted or unknown record resurrects nothing; new and published still work', () => {
  const signalsBefore = db.db.prepare('SELECT COUNT(*) n FROM signals').get().n;
  const recsBefore = db.db.prepare('SELECT COUNT(*) n FROM signal_tp3_recommendations').get().n;
  // Seq 2 (TP3 flip) and seq 3 (TP2 floor) for the deleted record above.
  const tp3 = db.upsertFiveNineDraft(record('delete-me',
    { tp3_status: 'flipped', tp3_price: 102.0, tp3_time: '2026.12.18 00:00:00' }));
  assert.deepEqual(tp3, { draft: null, created: false, ignored: true });
  const floor = db.upsertFiveNineDraft(record('never-seen',
    { tp3_status: 'flipped', tp3_price: 102.0, tp3_time: '2026.12.18 00:00:00',
      tp2_floor_reached: true, tp2_floor_price: 102.189, tp2_floor_time: '2026.12.18 01:00:00' }));
  assert.equal(floor.ignored, true);
  assert.equal(db.getFiveNineDraftByClientId('delete-me'), null);
  assert.equal(db.getFiveNineDraftByClientId('never-seen'), null);
  assert.equal(db.db.prepare('SELECT COUNT(*) n FROM signals').get().n, signalsBefore);
  assert.equal(db.db.prepare('SELECT COUNT(*) n FROM signal_tp3_recommendations').get().n, recsBefore);
  // A new waiting-TP3 draft still creates; its own later flip still updates.
  const fresh = db.upsertFiveNineDraft(record('fresh-1'));
  assert.equal(fresh.created, true); assert.equal(fresh.draft.status, 'draft');
  const flipped = db.upsertFiveNineDraft(record('fresh-1',
    { tp3_status: 'flipped', tp3_price: 102.0, tp3_time: '2026.12.18 00:00:00' }));
  assert.equal(flipped.draft.tp3_status, 'flipped');
  // A published record's TP3 still completes.
  const pubFlip = db.upsertFiveNineDraft(record('keep-published',
    { tp3_status: 'flipped', tp3_price: 102.0, tp3_time: '2026.12.18 00:00:00' }));
  assert.equal(pubFlip.draft.status, 'published');
  assert.equal(pubFlip.draft.tp3_status, 'flipped');
});

test('waiting up front; published in closed history at the bottom of the same box; discarded shown nowhere', () => {
  const box = draftsBox([
    draft('published', 'GBPJPY'),
    draft('draft', 'EURUSD'),
    draft('published', 'NZDJPY'),
    draft('discarded', 'AUDJPY'), // even if one were handed in, never shown
  ]);
  assert.ok(box.includes('Five Nine Entry drafts (1 waiting)'));
  const detailsAt = box.indexOf('<details>');
  assert.notEqual(detailsAt, -1);
  assert.ok(!/<details[^>]*\bopen\b/.test(box), 'closed by default');
  assert.ok(box.includes('Published history (2) — tap to open'));
  assert.ok(!box.includes('AUDJPY D1'), 'no discarded pile');
  const before = box.slice(0, detailsAt);
  const inside = box.slice(detailsAt, box.indexOf('</details>'));
  assert.ok(before.includes('EURUSD D1'));
  assert.ok(before.includes('Publish signal'));
  assert.ok(before.includes('>Discard</button>'));
  assert.ok(before.includes('deleted for good'));
  assert.ok(!before.includes('GBPJPY D1'));
  for (const pair of ['GBPJPY', 'NZDJPY']) assert.ok(inside.includes(pair + ' D1'), pair);
  for (const word of ['Opening price', 'Stop loss', 'TP1', 'TP2', 'TP3', 'Published (signal #7)'])
    assert.ok(inside.includes(word), word);
  assert.ok(!inside.includes('Publish signal'));
  assert.ok(box.indexOf('</details>') < box.indexOf('</section>'), 'same box');
});

test('empty states: none at all, none waiting with published history, waiting only', () => {
  const none = draftsBox([]);
  assert.ok(none.includes('(0 waiting)'));
  assert.ok(none.includes('No Five Nine Entry drafts yet.'));
  // History line visible even at 0 published, closed, bottom of same box.
  assert.ok(none.includes('Published history (0) — tap to open'));
  assert.ok(none.includes('No published records yet.'));
  assert.ok(!/<details[^>]*\bopen\b/.test(none));
  assert.ok(none.indexOf('</details>') < none.indexOf('</section>'));

  const historyOnly = draftsBox([draft('published', 'AUDJPY')]);
  assert.ok(historyOnly.includes('(0 waiting)'));
  assert.ok(historyOnly.includes('No drafts waiting.'));
  assert.ok(historyOnly.includes('Published history (1) — tap to open'));
  assert.ok(!/<details[^>]*\bopen\b/.test(historyOnly));

  const waitingOnly = draftsBox([draft('draft', 'EURUSD')]);
  assert.ok(waitingOnly.includes('(1 waiting)'));
  assert.ok(waitingOnly.includes('EURUSD D1'));
  assert.ok(waitingOnly.includes('Published history (0) — tap to open'));
  assert.ok(waitingOnly.indexOf('EURUSD D1') < waitingOnly.indexOf('<details>'));
});
