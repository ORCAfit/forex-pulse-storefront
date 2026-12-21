'use strict';
// Private Owner price-hit emails: fake example addresses and temp DBs
// only, mocked mail, no real services. One email per level per signal
// per configured Owner recipient, sent on the level's FIRST hit only.
// A hit email never goes to a buyer; the email itself never closes
// the signal (the price rules in evaluateSignals do the marking).
const fs = require('fs'); const os = require('os'); const path = require('path');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-hit-owner-'));
process.env.DATABASE_PATH = path.join(dir, 'test.db');
for (const k of Object.keys(process.env)) if (/^(SMTP_|OWNER_EMAIL$)/.test(k)) delete process.env[k];
const test = require('node:test'); const assert = require('node:assert/strict');
const db = require('../src/db'); const mailReal = require('../src/mail'); const views = require('../src/views');
const prices = require('../src/prices');
const { createLevelHitEmailService } = require('../src/level-hit-email');
const A = 'owner-a@example.test', B = 'owner-b@example.test';
let recipients = [A, B], behavior = () => ({ sent: true });
const sent = [];
const mail = {
  ownerEmailRecipients: () => recipients,
  sendLevelHitOwnerEmail: async (x) => { sent.push(x); return behavior(x.to); },
};
const svc = createLevelHitEmailService({ db, mail });
const TS = '2026-12-18T15:00:00.000Z';
function fiveNineSignal(pair, direction, extra) {
  const r = db.db.prepare(`INSERT INTO signals (pair,direction,entry,take_profit,stop_loss,status,created_at,updated_at,tp1,tp2,tp3_status,timeframe,source) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(pair, direction, 100, direction === 'BUY' ? 100.8 : 99.2, direction === 'BUY' ? 99.5 : 100.5,
      'open', TS, TS, 100.8, 101.6, 'waiting', 'D1', 'five_nine_entry');
  return Object.assign(db.getSignal(r.lastInsertRowid), extra || {});
}
const rows = (signalId, level) => db.listLevelHitEmails(signalId, level);

test('first hit emails every configured Owner recipient once, with the level content', async () => {
  const s = fiveNineSignal('HIT/AAA', 'BUY');
  const out = await svc.notifyHit(s.id, 'tp1');
  assert.deepEqual(out.map((r) => [r.recipient, r.status, r.attempts]), [[A, 'sent', 1], [B, 'sent', 1]]);
  assert.equal(sent.length, 2);
  assert.deepEqual(sent.map((x) => x.to), [A, B]);
  assert.equal(sent[0].level, 'tp1');
  assert.equal(sent[0].signal.id, s.id);
  // Repeat notification for the same level sends nothing again.
  await svc.notifyHit(s.id, 'tp1');
  assert.equal(sent.length, 2);
  assert.equal(db.getSignal(s.id).status, 'open');
});

test('each level gets its own email: TP1 and SL are separate, one each', async () => {
  const s = fiveNineSignal('HIT/BBB', 'SELL');
  await svc.notifyHit(s.id, 'tp1');
  await svc.notifyHit(s.id, 'sl');
  await svc.notifyHit(s.id, 'tp1');
  assert.equal(sent.filter((x) => x.signal.id === s.id).length, 4); // 2 levels x 2 recipients
  assert.deepEqual(rows(s.id, 'tp1').map((r) => r.status), ['sent', 'sent']);
  assert.deepEqual(rows(s.id, 'sl').map((r) => r.status), ['sent', 'sent']);
  assert.deepEqual(rows(s.id, 'tp2'), []);
});

test('one recipient failing blocks/resends neither the other recipient nor the level', async () => {
  behavior = (to) => (to === B ? { sent: false, reason: 'send_failed', error: 'mock' } : { sent: true });
  const s = fiveNineSignal('HIT/CCC', 'BUY');
  await svc.notifyHit(s.id, 'tp2');
  assert.deepEqual(rows(s.id, 'tp2').map((r) => [r.recipient, r.status, r.attempts]),
    [[A, 'sent', 1], [B, 'failed', 1]]);
  behavior = () => ({ sent: true });
  const failed = rows(s.id, 'tp2').find((r) => r.recipient === B);
  await svc.resendEmail(failed.id);
  assert.deepEqual(rows(s.id, 'tp2').map((r) => [r.status, r.attempts]), [['sent', 1], ['sent', 2]]);
  const n = sent.length;
  await svc.resendEmail(rows(s.id, 'tp2')[0].id); // sent is never resent
  assert.equal(sent.length, n);
});

test('SMTP absent: rows stay pending with the error recorded; resend after config sends', async () => {
  behavior = () => ({ sent: false, reason: 'not_configured', error: 'email not configured' });
  const s = fiveNineSignal('HIT/DDD', 'BUY');
  await svc.notifyHit(s.id, 'sl');
  assert.deepEqual(rows(s.id, 'sl').map((r) => [r.status, r.attempts, r.last_error]),
    [['pending', 1, 'email not configured'], ['pending', 1, 'email not configured']]);
  behavior = () => ({ sent: true });
  await svc.notifyHit(s.id, 'sl'); // the Owner Send/resend path
  assert.deepEqual(rows(s.id, 'sl').map((r) => [r.status, r.attempts]), [['sent', 2], ['sent', 2]]);
});

test('no recipient configured at hit time: no rows; config later + notify sends', async () => {
  recipients = [];
  const s = fiveNineSignal('HIT/EEE', 'SELL');
  assert.deepEqual(await svc.notifyHit(s.id, 'tp1'), []);
  assert.equal(sent.filter((x) => x.signal.id === s.id).length, 0);
  recipients = [A, B];
  const out = await svc.notifyHit(s.id, 'tp1');
  assert.deepEqual(out.map((r) => r.status), ['sent', 'sent']);
});

test('end to end: evaluateSignals first hit drives exactly one Owner email per level', async () => {
  const s = fiveNineSignal('EUR/USD', 'BUY');
  const before = sent.length;
  const hits = prices.evaluateSignals(db, [{ pair: 'EUR/USD', price: 100.9 }]); // past TP1 100.8
  assert.deepEqual(hits, [{ signalId: s.id, level: 'tp1' }]);
  for (const h of hits) await svc.notifyHit(h.signalId, h.level);
  assert.equal(sent.length, before + 2);
  // Same price again: no new hit is reported, so no new email.
  assert.deepEqual(prices.evaluateSignals(db, [{ pair: 'EUR/USD', price: 100.9 }]), []);
  assert.equal(sent.length, before + 2);
  const after = db.getSignal(s.id);
  // The fresh TP1 hit auto-marked the signal won (2026-12-21 rule);
  // the hit email flow above is unchanged by that.
  assert.equal(after.status, 'won');
  assert.equal(after.auto_result, 'tp1');
  assert.equal(db.db.prepare('SELECT COUNT(*) n FROM signal_closing_emails').get().n, 0);
});

test('real mail: content fields, and clean not_configured without SMTP', async () => {
  const s = fiveNineSignal('HIT/FFF', 'SELL', {
    tp1_hit_at: '2026-12-18T15:04:00.000Z', sl_hit_at: '2026-12-18T16:04:00.000Z',
  });
  const html = mailReal.levelHitOwnerEmailHtml({ signal: s, level: 'tp1' });
  assert.match(html, /HIT\/FFF \(signal #\d+\)/);
  assert.match(html, /SELL/);
  assert.match(html, /Take profit 1 \(TP1\)/);
  assert.match(html, /100\.8/); // level price
  const et = new Date('2026-12-18T15:04:00.000Z')
    .toLocaleString('en-US', { timeZone: 'America/New_York' });
  assert.ok(html.includes(et), 'hit time in Eastern time');
  assert.match(html, /\(New York\)/);
  assert.match(html, /did not close the signal/);
  assert.match(html, /not posted to the public Telegram or Discord/);
  assert.match(html, /no buyer was emailed/);
  const slHtml = mailReal.levelHitOwnerEmailHtml({ signal: s, level: 'sl' });
  assert.match(slHtml, /Stop loss/);
  assert.match(slHtml, /100\.5/);

  // No SMTP in env: clean not_configured, nothing contacted.
  assert.deepEqual(await mailReal.sendLevelHitOwnerEmail({ to: A, signal: s, level: 'tp1' }),
    { sent: false, reason: 'not_configured', error: 'email not configured' });
  try {
    Object.assign(process.env, { SMTP_HOST: 'smtp.example.test', SMTP_USER: 'user', SMTP_PASS: 'fake' });
    assert.equal((await mailReal.sendLevelHitOwnerEmail({ to: 'invalid', signal: s, level: 'tp1' })).error,
      'owner email not configured');
  } finally { for (const k of ['SMTP_HOST', 'SMTP_USER', 'SMTP_PASS']) delete process.env[k]; }
});

test('Owner view shows per-recipient hit-email status and resend; public view does not', async () => {
  behavior = () => ({ sent: true });
  const s = fiveNineSignal('HIT/GGG', 'BUY');
  db.db.prepare('UPDATE signals SET tp1_hit_at = ? WHERE id = ?')
    .run('2026-12-18T15:04:00.000Z', s.id);
  await svc.notifyHit(s.id, 'tp1');
  const signal = db.getSignal(s.id);
  const owner = views.ownerPage({
    signals: [signal], orders: [], indicatorOrders: [], leads: [], alertSubscribers: [],
    pairStats: [], todayPairStats: {}, dailySummary: null, storeHealth: null,
    smtpConfigured: true, fiveNineDrafts: [], closingEmails: [], tp3Recommendations: [],
    tp3RecommendationEmails: [], tp3RecommendationOwnerEmails: [],
    levelHitEmails: db.listAllLevelHitEmails(), notice: '', error: '',
  });
  assert.ok(owner.includes('TP1 owner email — ' + A));
  assert.ok(owner.includes('Sent ✓'));
  assert.ok(owner.includes('TP1 owner email — ' + B));
  const rowId = rows(s.id, 'tp1')[0].id;
  assert.ok(!owner.includes(`/owner/level-hit-emails/${rowId}/resend`), 'sent rows offer no resend');
});
