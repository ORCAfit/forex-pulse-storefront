'use strict';
// Monday digest (Build Five, 2026-12-19): previous Mon–Sun New York
// week — signals posted/won/lost/open, per-pair line, orders + sales,
// new subscribers — emailed to the owner recipients Mondays 8 AM ET.
// Temp DB with fixture timestamps; fake mail; no real sends.
const fs = require('fs'); const os = require('os'); const path = require('path');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-digest-'));
process.env.DATABASE_PATH = path.join(root, 'test.db');
for (const k of Object.keys(process.env)) if (/^(SMTP_|OWNER_EMAIL$)/.test(k)) delete process.env[k];
const test = require('node:test'); const assert = require('node:assert/strict');
const db = require('../src/db');
const {
  createWeeklyDigestService, previousWeekWindow, nextDigestDelayMs, buildWeeklyDigest, formatDigest,
} = require('../src/weekly-digest');

const MON_RUN = new Date('2026-12-21T13:00:00.000Z'); // Mon 8:00 AM ET, Dec 21

function seedSignal(pair, createdAt, status) {
  const s = db.createSignal({ pair, direction: 'BUY', entry: 100, takeProfit: 101, stopLoss: 99 });
  db.db.prepare('UPDATE signals SET created_at = ? WHERE id = ?').run(createdAt, s.id);
  if (status && status !== 'open') db.setSignalStatus(s.id, status);
  return db.getSignal(s.id);
}

test('week window: the run Monday covers the previous Mon–Sun New York week', () => {
  const w = previousWeekWindow(MON_RUN);
  assert.equal(w.startIso, '2026-12-14T05:00:00.000Z'); // Mon Dec 14, 00:00 ET
  assert.equal(w.endIso, '2026-12-21T05:00:00.000Z');   // Mon Dec 21, 00:00 ET
  assert.equal(w.label, 'Dec 14 – Dec 20, 2026');
  const mid = previousWeekWindow(new Date('2026-12-16T15:00:00.000Z')); // Wednesday
  assert.equal(mid.startIso, '2026-12-07T05:00:00.000Z');
  assert.equal(mid.endIso, '2026-12-14T05:00:00.000Z');
});

test('aggregation: cohort counts, per-pair line, orders, sales, subscribers', () => {
  const a = seedSignal('EUR/USD', '2026-12-15T15:00:00.000Z', 'won');
  seedSignal('EUR/USD', '2026-12-16T15:00:00.000Z', 'lost');
  seedSignal('AUD/JPY', '2026-12-17T15:00:00.000Z', 'open');
  seedSignal('GBP/USD', '2026-12-13T15:00:00.000Z', 'won');  // week before — excluded
  seedSignal('USD/JPY', '2026-12-21T06:00:00.000Z', 'open'); // this week — excluded

  const o1 = db.createOrder({ signalId: a.id, buyerName: 'T', buyerEmail: 't@example.test', accessToken: 'tok-digest-1' });
  db.markOrderPaid(o1.id, 'pi_1');
  db.db.prepare('UPDATE orders SET paid_at = ? WHERE id = ?').run('2026-12-16T12:00:00.000Z', o1.id);
  db.createOrder({ signalId: a.id, buyerName: 'T', buyerEmail: 't@example.test', accessToken: 'tok-digest-2' }); // unpaid — excluded
  const io = db.createIndicatorOrder({ product: 'flr', buyerName: 'T', buyerEmail: 't@example.test', accessToken: 'tok-digest-3', amountCents: 14900 });
  db.markIndicatorOrderPaid(io.id, 'pi_2');
  db.db.prepare('UPDATE indicator_orders SET paid_at = ? WHERE id = ?').run('2026-12-18T12:00:00.000Z', io.id);
  const ioOld = db.createIndicatorOrder({ product: 'fbpi', buyerName: 'T', buyerEmail: 't@example.test', accessToken: 'tok-digest-4', amountCents: 19900 });
  db.markIndicatorOrderPaid(ioOld.id, 'pi_3');
  db.db.prepare('UPDATE indicator_orders SET paid_at = ? WHERE id = ?').run('2026-12-10T12:00:00.000Z', ioOld.id); // week before — excluded

  const ins = db.db.prepare('INSERT INTO alert_subscribers (email, active, created_at) VALUES (?,?,?)');
  ins.run('one@example.test', 1, '2026-12-15T10:00:00.000Z');
  ins.run('two@example.test', 1, '2026-12-19T10:00:00.000Z');
  ins.run('old@example.test', 1, '2026-12-01T10:00:00.000Z'); // excluded

  const d = buildWeeklyDigest(db, previousWeekWindow(MON_RUN));
  assert.equal(d.posted, 3);
  assert.equal(d.won, 1);
  assert.equal(d.lost, 1);
  assert.equal(d.open, 1);
  assert.deepEqual(d.perPair, [
    { pair: 'EUR/USD', posted: 2, won: 1, lost: 1, open: 0 },
    { pair: 'AUD/JPY', posted: 1, won: 0, lost: 0, open: 1 },
  ]);
  assert.equal(d.orders, 2);
  assert.equal(d.salesCents, 2000 + 14900);
  assert.equal(d.signalSalesCents, 2000);
  assert.equal(d.indicatorSalesCents, 14900);
  assert.equal(d.newSubscribers, 2);

  const f = formatDigest(d);
  assert.equal(f.subject, '4xPulse weekly digest — Dec 14 – Dec 20, 2026');
  assert.match(f.text, /Signals posted: 3/);
  assert.match(f.text, /Won: 1 · Lost: 1 · Still open: 1/);
  assert.match(f.text, /EUR\/USD: 2 posted — 1 won, 1 lost, 0 open/);
  assert.match(f.text, /AUD\/JPY: 1 posted — 0 won, 0 lost, 1 open/);
  assert.match(f.text, /Orders: 2 — sales \$169\.00 \(signals \$20\.00, indicators \$149\.00\)/);
  assert.match(f.text, /New alert subscribers: 2/);
});

test('runDigest emails every owner recipient once with the digest', async () => {
  const sent = [];
  const mail = {
    ownerEmailRecipients: () => ['owner-a@example.test', 'owner-b@example.test'],
    sendWeeklyDigestEmail: async (x) => { sent.push(x); return { sent: true }; },
  };
  const svc = createWeeklyDigestService({ db, mail });
  const r = await svc.runDigest(MON_RUN);
  assert.equal(r.sent, 2);
  assert.deepEqual(sent.map((x) => x.toEmail), ['owner-a@example.test', 'owner-b@example.test']);
  assert.equal(sent[0].subject, '4xPulse weekly digest — Dec 14 – Dec 20, 2026');
  assert.match(sent[0].text, /Signals posted: 3/);
});

test('an empty week still formats cleanly', () => {
  const w = previousWeekWindow(new Date('2026-11-30T13:00:00.000Z')); // week of Nov 16–22: nothing seeded
  const d = buildWeeklyDigest(db, w);
  assert.equal(d.posted, 0);
  assert.equal(d.orders, 0);
  assert.match(formatDigest(d).text, /\(no signals posted\)/);
});

test('next run delay lands on Monday 8:00 AM New York', () => {
  // Wed 10 AM ET -> Monday 8 AM ET is 118 hours.
  assert.equal(nextDigestDelayMs(new Date('2026-12-16T15:00:00.000Z')), 118 * 60 * 60 * 1000);
  // Exactly at a run moment -> the following Monday, never zero.
  assert.equal(nextDigestDelayMs(MON_RUN), 7 * 24 * 60 * 60 * 1000);
});
