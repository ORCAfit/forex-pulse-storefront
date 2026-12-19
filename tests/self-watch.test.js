'use strict';
// Self-watch (Build Three, 2026-12-19): 15-minute checks of database,
// price feed, SMTP and disk; the owner is emailed once on an OK->bad
// transition and once on recovery, never repeatedly, and the state
// persists in the database so restarts do not re-alert. Temp DB, fake
// mail and fake prices — no real sends, no network.
const fs = require('fs'); const os = require('os'); const path = require('path');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-watch-'));
process.env.DATABASE_PATH = path.join(root, 'test.db');
for (const k of Object.keys(process.env)) if (/^(SMTP_|OWNER_EMAIL$)/.test(k)) delete process.env[k];
const test = require('node:test'); const assert = require('node:assert/strict');
const db = require('../src/db');
const { createSelfWatchService, isWeekendBreak } = require('../src/self-watch');

const WED = new Date('2026-12-16T15:00:00.000Z'); // Wed 10:00 AM ET
const SAT = new Date('2026-12-19T15:00:00.000Z'); // Sat 10:00 AM ET

let smtpOn = true;
let priceStatus = { at: Date.now(), live: 16, daily: 0, unavailable: 0, total: 16 };
const failureEmails = [];
const recoveryEmails = [];
const mail = {
  smtpConfigured: () => smtpOn,
  ownerEmailRecipients: () => ['owner@example.test'],
  sendWatchAlertEmail: async (x) => { failureEmails.push(x); return { sent: true }; },
  sendWatchRecoveryEmail: async (x) => { recoveryEmails.push(x); return { sent: true }; },
};
const prices = {
  getPrices: async () => ({ prices: [], updatedAt: new Date().toISOString() }),
  lastFetchStatus: () => priceStatus,
};
const svc = createSelfWatchService({ db, mail, prices, dataDir: root });
function resetState() { db.db.prepare('DELETE FROM watch_state').run(); }

test('healthy run: no emails, all four states recorded ok', async () => {
  resetState();
  const r = await svc.runChecks(WED);
  assert.equal(r.newlyFailed.length, 0);
  assert.equal(r.recovered.length, 0);
  assert.equal(failureEmails.length, 0);
  for (const id of ['database', 'prices', 'smtp', 'disk']) {
    assert.equal(db.getWatchState(id).status, 'ok', id);
  }
});

test('a new failure emails the owner once; staying bad does not nag', async () => {
  smtpOn = false;
  const r1 = await svc.runChecks(WED);
  assert.deepEqual(r1.newlyFailed.map((x) => x.id), ['smtp']);
  assert.equal(failureEmails.length, 1);
  assert.equal(failureEmails[0].toEmail, 'owner@example.test');
  assert.match(failureEmails[0].failures[0].label, /Email/);
  assert.ok(db.getWatchState('smtp').alerted_at);
  const r2 = await svc.runChecks(WED);
  assert.equal(r2.newlyFailed.length, 0);
  assert.equal(failureEmails.length, 1); // no repeat while it stays down
});

test('recovery emails once, then goes quiet; a fresh instance (restart) does not re-alert', async () => {
  smtpOn = true;
  const r = await svc.runChecks(WED);
  assert.deepEqual(r.recovered.map((x) => x.id), ['smtp']);
  assert.equal(recoveryEmails.length, 1);
  await svc.runChecks(WED);
  assert.equal(recoveryEmails.length, 1);
  // Simulate a restart mid-failure: new service, same database.
  smtpOn = false;
  await svc.runChecks(WED); // fails again -> one more failure email (a NEW transition)
  assert.equal(failureEmails.length, 2);
  const svc2 = createSelfWatchService({ db, mail, prices, dataDir: root });
  const rr = await svc2.runChecks(WED); // still bad, state persisted -> no re-alert
  assert.equal(rr.newlyFailed.length, 0);
  assert.equal(failureEmails.length, 2);
  smtpOn = true;
  await svc2.runChecks(WED);
});

test('price feed: all pairs unavailable fails on a weekday but never over the weekend break', async () => {
  resetState();
  failureEmails.length = 0;
  priceStatus = { at: Date.now(), live: 0, daily: 0, unavailable: 16, total: 16 };
  const sat = await svc.runChecks(SAT);
  assert.equal(sat.newlyFailed.length, 0); // weekend: prices legitimately sit still
  assert.equal(db.getWatchState('prices').status, 'ok');
  const wed = await svc.runChecks(WED);
  assert.deepEqual(wed.newlyFailed.map((x) => x.id), ['prices']);
  assert.equal(failureEmails.length, 1);
  priceStatus = { at: Date.now(), live: 16, daily: 0, unavailable: 0, total: 16 };
  await svc.runChecks(WED); // recover for later tests
});

test('disk failure (data dir not writable) alerts once', async () => {
  resetState();
  failureEmails.length = 0;
  const blocker = path.join(root, 'blocker');
  fs.writeFileSync(blocker, 'not a directory');
  const badSvc = createSelfWatchService({ db, mail, prices, dataDir: path.join(blocker, 'sub') });
  const r = await badSvc.runChecks(WED);
  assert.deepEqual(r.newlyFailed.map((x) => x.id), ['disk']);
  assert.equal(failureEmails.length, 1);
});

test('database probe failure is a check result, not a crash', async () => {
  resetState();
  failureEmails.length = 0;
  const brokenDb = {
    ...db,
    db: { prepare: () => { throw new Error('database is gone'); } },
  };
  const badSvc = createSelfWatchService({ db: brokenDb, mail, prices, dataDir: root });
  const r = await badSvc.runChecks(WED);
  assert.deepEqual(r.newlyFailed.map((x) => x.id), ['database']);
  assert.equal(failureEmails.length, 1);
});

test('weekend break window (New York): Fri 5 PM to Sun 5 PM', () => {
  assert.equal(isWeekendBreak(new Date('2026-12-18T21:00:00.000Z')), false); // Fri 4 PM ET
  assert.equal(isWeekendBreak(new Date('2026-12-18T23:00:00.000Z')), true);  // Fri 6 PM ET
  assert.equal(isWeekendBreak(new Date('2026-12-19T15:00:00.000Z')), true);  // Sat
  assert.equal(isWeekendBreak(new Date('2026-12-20T21:00:00.000Z')), true);  // Sun 4 PM ET
  assert.equal(isWeekendBreak(new Date('2026-12-20T23:00:00.000Z')), false); // Sun 6 PM ET
  assert.equal(isWeekendBreak(WED), false);
});
