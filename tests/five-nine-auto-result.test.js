'use strict';
// Automatic won/lost recording for Five Nine signals (owner's rules:
// 2026-12-19 — the first stop-loss hit marks 'lost' and the TP3 flip
// marks 'won'; 2026-12-21 — TP1 replaced the flip as the Performance
// Log's win decider, so a FRESH TP1 hit now marks 'won' and normally
// decides the result first; the flip's mark still lands on any signal
// still open at release). First finish line crossed decides. TP2 hits
// never close it. A TP3 release sends NO customer email (owner order,
// 2026-12-21) — no buyer email rows are created at all, before or
// after either auto-mark; only the private Owner email is attempted.
// Manual closes are never touched and never get an auto_result. Fake
// mail only; temp DB.
const fs = require('fs'); const os = require('os'); const path = require('path');
process.env.DATABASE_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fp-autoresult-')), 'test.db');
for (const k of Object.keys(process.env)) if (/^(SMTP_|OWNER_EMAIL$)/.test(k)) delete process.env[k];
const test = require('node:test'); const assert = require('node:assert/strict');
const db = require('../src/db');
const prices = require('../src/prices');
const { createTp3RecommendationService } = require('../src/tp3-recommendation');

let behavior = () => ({ sent: true });
const buyerSent = []; const ownerSent = [];
const mail = {
  sendTp3RecommendationEmail: async (x) => { const r = behavior(x); if (r.sent) buyerSent.push(x); return r; },
  sendTp3RecommendationOwnerEmail: async (x) => { const r = behavior(x); if (r.sent) ownerSent.push(x); return r; },
  ownerEmailRecipients: () => ['owner@example.test'],
};
const svc = createTp3RecommendationService({ db, mail });
const outside = new Date('2026-12-16T15:00:00Z'); // Wed 10 AM ET, outside the posting window

let seq = 0;
function signal(pair, opts = {}) {
  const ts = '2026-12-01T22:00:00.000Z';
  const r = db.db.prepare(`INSERT INTO signals (pair,direction,entry,take_profit,stop_loss,status,created_at,updated_at,tp1,tp2,tp3_status,tp3_price,tp3_time,timeframe,source) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(pair, opts.direction || 'BUY', opts.entry ?? 100, opts.tp1 ?? 100.8, opts.stop ?? 99.5, 'open', ts, ts,
      opts.tp1 ?? 100.8, opts.tp2 ?? 101.6, opts.tp3 || 'waiting',
      opts.tp3Price ?? 101.2, '2026.12.16 00:00:00', 'D1', 'five_nine_entry');
  return db.getSignal(r.lastInsertRowid);
}
function order(s) {
  seq++;
  const o = db.createOrder({ signalId: s.id, buyerName: 'Buyer ' + seq, buyerEmail: `b${seq}@example.test`, accessToken: 'tok' + seq });
  db.markOrderPaid(o.id, 'pi');
  return db.getOrder(o.id);
}
const evaluate = (pair, price) => prices.evaluateSignals(db, [{ pair, price }]);

test('TP3 flip on an open signal: NO customer email, Owner email attempted, then auto-marked won', async () => {
  behavior = () => ({ sent: true });
  const s = signal('EUR/USD', { tp3: 'flipped' }); order(s);
  const b0 = buyerSent.length, o0 = ownerSent.length;
  const rec = await svc.handleSignal(s.id, outside);
  assert.equal(rec.status, 'ready');
  assert.equal(buyerSent.length, b0); // no buyer TP3 email is even attempted (2026-12-21)
  assert.equal(db.listTp3RecommendationEmails(rec.id).length, 0); // and no buyer row is created
  assert.equal(ownerSent.length, o0 + 1); // the private Owner email is still attempted
  const after = db.getSignal(s.id);
  assert.equal(after.status, 'won');
  assert.equal(after.auto_result, 'tp3');
  assert.ok(after.closed_at);
});

test('release with email not configured: still no buyer rows; Owner row pending; signal auto-marked won', async () => {
  behavior = () => ({ sent: false, reason: 'not_configured', error: 'email not configured' });
  const s = signal('GBP/USD', { tp3: 'flipped' }); order(s);
  const rec = await svc.handleSignal(s.id, outside);
  assert.equal(rec.status, 'ready');
  assert.equal(db.getSignal(s.id).status, 'won'); // auto-marked regardless of email state
  assert.equal(db.listTp3RecommendationEmails(rec.id).length, 0); // nothing pending for a buyer — there is no buyer email
  const ownerRow = db.listTp3RecommendationOwnerEmails(rec.id)[0];
  assert.equal(ownerRow.status, 'pending'); // only the Owner email waits on SMTP
  behavior = () => ({ sent: true });
  const after = await svc.resendOwnerEmail(ownerRow.id, outside);
  assert.equal(after.status, 'sent'); // the auto-mark did not suppress the Owner resend
});

test('first TP1 hit on an open signal auto-marks it won (2026-12-21 rule); nothing later moves it', () => {
  const s = signal('USD/JPY', {});
  evaluate('USD/JPY', 100.9); // past TP1 100.8
  let after = db.getSignal(s.id);
  assert.equal(after.status, 'won');
  assert.equal(after.auto_result, 'tp1');
  assert.ok(after.tp1_hit_at); assert.ok(after.closed_at);
  // Finished at TP1: later TP2-ward and SL-ward prices are not tracked.
  assert.deepEqual(evaluate('USD/JPY', 101.7), []); // past TP2 101.6
  assert.deepEqual(evaluate('USD/JPY', 99.4), []); // through the stop loss 99.5
  after = db.getSignal(s.id);
  assert.equal(after.status, 'won'); assert.equal(after.auto_result, 'tp1');
  assert.equal(after.tp2_hit_at, null); assert.equal(after.sl_hit_at, null);
});

test('first SL hit on an open signal auto-marks it lost; a later TP1 touch never flips it', () => {
  const s = signal('EUR/JPY', {});
  evaluate('EUR/JPY', 99.4); // through the stop loss 99.5, TP1 never touched
  let after = db.getSignal(s.id);
  assert.equal(after.status, 'lost');
  assert.equal(after.auto_result, 'sl');
  assert.ok(after.sl_hit_at); assert.ok(after.closed_at);
  assert.equal(after.tp1_hit_at, null);
  assert.deepEqual(evaluate('EUR/JPY', 100.9), []); // past TP1 — finished signals are not tracked
  after = db.getSignal(s.id);
  assert.equal(after.status, 'lost'); assert.equal(after.auto_result, 'sl');
});

test('SELL: a fresh TP1 hit marks won and SL first marks lost (direction-aware)', () => {
  const w = signal('NZD/JPY', { direction: 'SELL', tp1: 99.2, stop: 100.5 });
  evaluate('NZD/JPY', 99.1); // past TP1 99.2 downwards
  let after = db.getSignal(w.id);
  assert.equal(after.status, 'won'); assert.equal(after.auto_result, 'tp1');
  const l = signal('EUR/AUD', { direction: 'SELL', tp1: 99.2, stop: 100.5 });
  evaluate('EUR/AUD', 100.6); // through the stop 100.5 upwards
  after = db.getSignal(l.id);
  assert.equal(after.status, 'lost'); assert.equal(after.auto_result, 'sl');
});

test('a TP1 stamp recorded before the TP1-win rule never closes the signal retroactively', () => {
  const s = signal('CAD/JPY', {});
  // Simulate a stamp recorded while the old rule was live.
  db.db.prepare('UPDATE signals SET tp1_hit_at = ? WHERE id = ?').run('2026-12-20T12:00:00.000Z', s.id);
  evaluate('CAD/JPY', 100.2); // no fresh hit at all
  let after = db.getSignal(s.id);
  assert.equal(after.status, 'open'); assert.equal(after.auto_result, null);
  evaluate('CAD/JPY', 101.7); // fresh TP2 only — the TP1 stamp is old, so no win mark
  after = db.getSignal(s.id);
  assert.equal(after.status, 'open'); assert.equal(after.auto_result, null);
  assert.ok(after.tp2_hit_at);
  evaluate('CAD/JPY', 99.4); // SL still decides it, as before
  after = db.getSignal(s.id);
  assert.equal(after.status, 'lost'); assert.equal(after.auto_result, 'sl');
});

test('TP3 release after a TP1 win: no customer email, Owner email attempted, result stays won/tp1', async () => {
  behavior = () => ({ sent: true });
  const s = signal('GBP/JPY', {}); order(s);
  evaluate('GBP/JPY', 100.9); // TP1 hit: the log result is decided here now
  let after = db.getSignal(s.id);
  assert.equal(after.status, 'won'); assert.equal(after.auto_result, 'tp1');
  // The flip lands afterwards (the Sender delivers the TP3 event).
  db.db.prepare("UPDATE signals SET tp3_status = 'flipped' WHERE id = ?").run(s.id);
  const b0 = buyerSent.length, o0 = ownerSent.length;
  const rec = await svc.handleSignal(s.id, outside);
  assert.equal(rec.status, 'ready');
  assert.equal(buyerSent.length, b0); // no buyer TP3 email (2026-12-21)
  assert.equal(db.listTp3RecommendationEmails(rec.id).length, 0);
  assert.equal(ownerSent.length, o0 + 1); // owner TP3 email still attempted
  after = db.getSignal(s.id);
  assert.equal(after.status, 'won');
  assert.equal(after.auto_result, 'tp1'); // the release did not re-mark it
});

test('post-TP1 release with email not configured creates no buyer email rows', async () => {
  behavior = () => ({ sent: false, reason: 'not_configured', error: 'email not configured' });
  const s = signal('CHF/JPY', {}); order(s);
  evaluate('CHF/JPY', 100.9);
  assert.equal(db.getSignal(s.id).auto_result, 'tp1');
  db.db.prepare("UPDATE signals SET tp3_status = 'flipped' WHERE id = ?").run(s.id);
  const rec = await svc.handleSignal(s.id, outside);
  assert.equal(rec.status, 'ready');
  assert.equal(db.listTp3RecommendationEmails(rec.id).length, 0); // no buyer email exists to be pending
  const after = db.getSignal(s.id);
  assert.equal(after.status, 'won'); assert.equal(after.auto_result, 'tp1');
  behavior = () => ({ sent: true });
});

test('SL first: a later TP3 event changes nothing and creates no TP3 emails', async () => {
  behavior = () => ({ sent: true });
  const s = signal('AUD/JPY', {}); order(s);
  evaluate('AUD/JPY', 99.4);
  assert.equal(db.getSignal(s.id).status, 'lost');
  // The flip lands afterwards (Sender retry of the TP3 event).
  db.db.prepare("UPDATE signals SET tp3_status = 'flipped' WHERE id = ?").run(s.id);
  const b0 = buyerSent.length, o0 = ownerSent.length;
  const rec = await svc.handleSignal(s.id, outside);
  assert.equal(rec, null); // no recommendation created for a non-open signal
  assert.equal(buyerSent.length, b0);
  assert.equal(ownerSent.length, o0);
  const after = db.getSignal(s.id);
  assert.equal(after.status, 'lost');
  assert.equal(after.auto_result, 'sl');
});

test('TP3 first: a later SL touch changes nothing', async () => {
  behavior = () => ({ sent: true });
  const s = signal('USD/CHF', { tp3: 'flipped' }); order(s);
  await svc.handleSignal(s.id, outside);
  assert.equal(db.getSignal(s.id).status, 'won');
  const hits = evaluate('USD/CHF', 99.4); // through the stop loss
  assert.deepEqual(hits, []); // a finished signal is not even tracked
  const after = db.getSignal(s.id);
  assert.equal(after.status, 'won');
  assert.equal(after.auto_result, 'tp3');
  assert.equal(after.sl_hit_at, null);
});

test('manually closed signal is untouched by either trigger', async () => {
  behavior = () => ({ sent: true });
  const s = signal('NZD/USD', { tp3: 'flipped' }); order(s);
  db.setSignalStatus(s.id, 'closed'); // the owner's hand, via the same db call his buttons use
  evaluate('NZD/USD', 99.4);
  let after = db.getSignal(s.id);
  assert.equal(after.status, 'closed'); assert.equal(after.auto_result, null);
  const b0 = buyerSent.length;
  await svc.handleSignal(s.id, outside);
  assert.equal(buyerSent.length, b0); // no TP3 emails for a hand-closed signal
  after = db.getSignal(s.id);
  assert.equal(after.status, 'closed'); assert.equal(after.auto_result, null);
});

test('manual Mark won keeps auto_result NULL (no auto-mark confusion)', () => {
  const s = signal('USD/CAD', {});
  db.setSignalStatus(s.id, 'won');
  const after = db.getSignal(s.id);
  assert.equal(after.status, 'won');
  assert.equal(after.auto_result, null);
});
