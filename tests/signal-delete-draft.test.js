'use strict';
// Regression (found live 2026-12-30): deleting a signal that was
// published from a Five Nine Entry draft failed with a foreign-key
// error, because the draft row references the signal — the Owner
// Delete button returned "Internal Server Error" and the signal
// stayed live. deleteSignal now detaches the draft (the draft is
// the record and is never deleted) and clears the signal's own
// operational rows, while a signal with orders still cannot be
// deleted (a sold signal is a sales record).
const fs = require('fs'); const os = require('os'); const path = require('path');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-signal-delete-'));
process.env.DATABASE_PATH = path.join(dir, 'test.db');
const test = require('node:test'); const assert = require('node:assert/strict');
const db = require('../src/db');

function record(clientId) {
  return {
    client_id: clientId, pair: 'AUDJPY', timeframe: 'D1', direction: 'BUY', rank: '',
    opening_price: 105.1, opening_time: '2026.12.30 10:00:00', stop_loss: 104.3,
    renko_dot: 'MAIN', renko_dot_time: '2026.12.30 00:00:00', tp1: 105.9, tp2: 106.7,
    tp3_status: 'waiting', tp3_price: null, tp3_time: null,
    tp2_floor_reached: false, tp2_floor_price: null, tp2_floor_time: null,
  };
}

test('a draft-published signal deletes cleanly; the draft record survives detached', () => {
  const { draft } = db.upsertFiveNineDraft(record('delete-me-1'));
  const pub = db.publishFiveNineDraft(draft.id, 'AUD/JPY');
  assert.ok(pub.signal);
  db.deleteSignal(pub.signal.id);
  assert.equal(db.getSignal(pub.signal.id), null);
  const after = db.getFiveNineDraft(draft.id);
  assert.equal(after.status, 'published');
  assert.equal(after.signal_id, null);
});

test('a plain signal with no draft still deletes, and a sold signal still cannot', () => {
  const ts = '2026-12-30T15:00:00.000Z';
  const r = db.db.prepare(`INSERT INTO signals (pair,direction,entry,take_profit,stop_loss,status,created_at,updated_at,tp1,tp2,tp3_status,timeframe,source)
    VALUES ('EUR/USD','BUY',1.1,1.108,1.095,'open',?,?,1.108,1.116,'waiting','D1','manual')`).run(ts, ts);
  const plainId = Number(r.lastInsertRowid);
  db.deleteSignal(plainId);
  assert.equal(db.getSignal(plainId), null);

  const r2 = db.db.prepare(`INSERT INTO signals (pair,direction,entry,take_profit,stop_loss,status,created_at,updated_at,tp1,tp2,tp3_status,timeframe,source)
    VALUES ('EUR/USD','SELL',1.12,1.112,1.125,'open',?,?,1.112,1.104,'waiting','D1','manual')`).run(ts, ts);
  const soldId = Number(r2.lastInsertRowid);
  const order = db.createOrder({ signalId: soldId, buyerName: 'Buyer', buyerEmail: 'buyer@example.test', accessToken: 'sold-token' });
  db.markOrderPaid(order.id, 'pi-test');
  assert.throws(() => db.deleteSignal(soldId), /FOREIGN KEY/);
  assert.ok(db.getSignal(soldId));
});
