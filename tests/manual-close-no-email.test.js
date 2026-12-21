'use strict';
// Manual close sends NO buyer email (owner order, 2026-12-21): Mark
// won / Mark lost / Close set the signal status and cancel any unsent
// TP3 recommendation, but create and send no closing email — the
// result is public in the Performance Log, and an email announcing it
// would tell the buyer the pair finished, the same leak as a TP3/flip
// email. Spawns the real server on a local port with SMTP/Stripe env
// scrubbed; temp DB and fake addresses only — no real email anywhere.
const fs = require('fs'); const os = require('os'); const path = require('path');
const net = require('net');
const { spawn } = require('child_process');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-manual-close-'));
process.env.DATABASE_PATH = path.join(dir, 'test.db');
for (const k of Object.keys(process.env)) if (/^(SMTP_|OWNER_EMAIL$)/.test(k)) delete process.env[k];
const test = require('node:test'); const assert = require('node:assert/strict');
const db = require('../src/db');
const auth = require('../src/auth');

const ts = '2026-12-01T22:00:00.000Z';
function signal(pair) {
  // Levels no real price can touch: the spawned server runs its live
  // price watcher, and a reachable TP1/SL would let it auto-mark the
  // signal before the manual close under test.
  const r = db.db.prepare(`INSERT INTO signals (pair,direction,entry,take_profit,stop_loss,status,created_at,updated_at,tp1,tp2,tp3_status,tp3_price,tp3_time,timeframe,source) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(pair, 'BUY', 100, 100000, 1, 'open', ts, ts, 100000, 100001, 'flipped', 100002, '2026.12.16 00:00:00', 'D1', 'five_nine_entry');
  return db.getSignal(r.lastInsertRowid);
}
let seq = 0;
function paidOrder(s) {
  seq++;
  const o = db.createOrder({ signalId: s.id, buyerName: 'Buyer ' + seq, buyerEmail: `b${seq}@example.test`, accessToken: 'tok' + seq });
  db.markOrderPaid(o.id, 'pi');
  return db.getOrder(o.id);
}
const closingRows = (id) => db.db.prepare('SELECT COUNT(*) n FROM signal_closing_emails WHERE signal_id = ?').get(id).n;

test('Mark won / Mark lost: status set, unsent TP3 recommendation cancelled, ZERO buyer emails', async () => {
  // Signal A: paid buyer + a held (unsent) TP3 recommendation. The
  // recheck time is far in the future: the spawned server works the
  // TP3 queue at startup, and a due held row would release itself
  // (auto-marking the win) before the manual close under test.
  const a = signal('AUD/JPY'); paidOrder(a);
  const rec = db.createTp3Recommendation(a.id, 'held', 'Same-pair replacement hold.', '2027-01-01T22:00:00.000Z', new Date('2026-12-16T15:00:00Z'));
  assert.equal(rec.status, 'held');
  // Signal B: paid buyer, no recommendation.
  const b = signal('EUR/USD'); paidOrder(b);

  const port = await new Promise((resolve, reject) => {
    const srv = net.createServer(); srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
  });
  const env = { ...process.env, PORT: String(port), DATABASE_PATH: process.env.DATABASE_PATH,
    BASE_URL: `http://127.0.0.1:${port}`, SESSION_SECRET: 'fake-test-secret', OWNER_PASSCODE: 'fake-test-passcode' };
  for (const k of Object.keys(env)) if (/^(SMTP|STRIPE|TELEGRAM|DISCORD|ELEVENLABS)_/.test(k) || k === 'OWNER_EMAIL') delete env[k];
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; child.stdout.on('data', (d) => log += d); child.stderr.on('data', (d) => log += d);
  try {
    for (let i = 0; ; i++) {
      try { if ((await fetch(`http://127.0.0.1:${port}/healthz`)).ok) break; } catch (_) {}
      if (i > 100 || child.exitCode !== null) throw new Error('server did not start: ' + log);
      await new Promise((r) => setTimeout(r, 50));
    }
    const base = `http://127.0.0.1:${port}`;
    // Unauthenticated close is refused to the login page.
    let res = await fetch(`${base}/owner/signals/${a.id}/won`, { method: 'POST', redirect: 'manual' });
    assert.equal(res.status, 302); assert.match(res.headers.get('location'), /\/owner\/login/);
    assert.equal(db.getSignal(a.id).status, 'open');

    process.env.SESSION_SECRET = 'fake-test-secret';
    const cookie = { Cookie: `fp_owner=${auth.makeOwnerCookie()}` };
    res = await fetch(`${base}/owner/signals/${a.id}/won`, { method: 'POST', redirect: 'manual', headers: cookie });
    assert.equal(res.status, 302); assert.match(res.headers.get('location'), /\/owner\?notice=/);
    assert.match(decodeURIComponent(res.headers.get('location')), /No buyer email is sent/);

    let after = db.getSignal(a.id);
    assert.equal(after.status, 'won'); // the status was set
    assert.equal(after.auto_result, null); // by hand — no auto mark
    assert.equal(db.getTp3Recommendation(rec.id).status, 'cancelled'); // unsent TP3 recommendation cancelled
    assert.equal(closingRows(a.id), 0); // ZERO closing emails created
    assert.equal(db.listTp3RecommendationEmails(rec.id).length, 0); // and no TP3 buyer rows

    res = await fetch(`${base}/owner/signals/${b.id}/lost`, { method: 'POST', redirect: 'manual', headers: cookie });
    assert.equal(res.status, 302);
    after = db.getSignal(b.id);
    assert.equal(after.status, 'lost');
    assert.equal(closingRows(b.id), 0);

    // A repeated click on the finished signal changes and sends nothing.
    res = await fetch(`${base}/owner/signals/${a.id}/close`, { method: 'POST', redirect: 'manual', headers: cookie });
    assert.equal(res.status, 302);
    assert.equal(db.getSignal(a.id).status, 'won');
    assert.equal(closingRows(a.id), 0);

    // The closing-email resend route is gone with the emails.
    res = await fetch(`${base}/owner/closing-emails/1/resend`, { method: 'POST', redirect: 'manual', headers: cookie });
    assert.equal(res.status, 404);
    // And the TP3 buyer-email resend route is gone too.
    res = await fetch(`${base}/owner/tp3-recommendation-emails/1/resend`, { method: 'POST', redirect: 'manual', headers: cookie });
    assert.equal(res.status, 404);
    assert.doesNotMatch(log, /@example\.test/); // no buyer address was mailed or logged
  } finally { child.kill(); delete process.env.SESSION_SECRET; }
});
