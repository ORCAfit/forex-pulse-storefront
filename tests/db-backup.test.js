'use strict';
// Nightly database backup (Build Two, 2026-12-19): VACUUM INTO
// snapshot, emailed to the owner recipients, last 7 kept on disk,
// every run recorded so Store health can show failures. Temp DB and
// temp backup dir; fake mail — no real services, no real sends.
const fs = require('fs'); const os = require('os'); const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-backup-'));
process.env.DATABASE_PATH = path.join(root, 'test.db');
for (const k of Object.keys(process.env)) if (/^(SMTP_|OWNER_EMAIL$)/.test(k)) delete process.env[k];
const test = require('node:test'); const assert = require('node:assert/strict');
const db = require('../src/db');
const mailReal = require('../src/mail');
const health = require('../src/health');
const { createDbBackupService, nextBackupDelayMs } = require('../src/db-backup');

const backupDir = path.join(root, 'backups');
let recipients = ['owner-a@example.test', 'owner-b@example.test'];
let sendBehavior = () => ({ sent: true });
const sent = [];
const mail = {
  ownerEmailRecipients: () => recipients,
  sendDbBackupEmail: async (x) => { const r = sendBehavior(x); if (r.sent) sent.push(x); return r; },
};
const svc = createDbBackupService({ db, mail, dir: backupDir });
const RUN_AT = new Date('2026-12-19T04:30:00.000Z'); // 11:30 PM ET, Dec 18

test('snapshot is created with VACUUM INTO, is a valid DB, and is emailed to every owner recipient', async () => {
  const sig = db.createSignal({ pair: 'EUR/USD', direction: 'BUY', entry: 1.1, takeProfit: 1.12, stopLoss: 1.09 });
  const row = await svc.runBackup(RUN_AT);
  assert.equal(row.status, 'ok');
  assert.equal(row.filename, 'forex-pulse-backup-2026-12-18.db'); // Eastern date
  assert.ok(row.size_bytes > 0);
  assert.equal(row.email_status, 'sent');
  const file = path.join(backupDir, row.filename);
  assert.ok(fs.existsSync(file));
  const snap = new DatabaseSync(file, { readOnly: true });
  const found = snap.prepare('SELECT pair FROM signals WHERE id = ?').get(sig.id);
  snap.close();
  assert.equal(found.pair, 'EUR/USD'); // the snapshot really holds the data
  assert.deepEqual(sent.map((x) => x.toEmail), recipients);
  assert.equal(sent[0].filename, row.filename);
  assert.equal(sent[0].filePath, file);
});

test('Store health shows the backup OK after a sent backup', () => {
  const check = health.checkDbBackup(db);
  assert.equal(check.id, 'db_backup');
  assert.equal(check.status, 'ok');
});

test('rotation keeps only the newest 7 snapshots', async () => {
  for (let d = 1; d <= 8; d++) {
    fs.writeFileSync(path.join(backupDir, `forex-pulse-backup-2026-11-${String(d).padStart(2, '0')}.db`), 'x');
  }
  await svc.runBackup(new Date('2026-12-20T04:30:00.000Z'));
  const names = fs.readdirSync(backupDir).filter((n) => n.endsWith('.db')).sort();
  assert.equal(names.length, 7);
  assert.ok(!names.includes('forex-pulse-backup-2026-11-01.db'));
  assert.ok(!names.includes('forex-pulse-backup-2026-11-02.db'));
  assert.ok(names.includes('forex-pulse-backup-2026-12-19.db'));
});

test('no owner recipients: snapshot still OK, email status recorded as none, health warns', async () => {
  recipients = [];
  const row = await svc.runBackup(new Date('2026-12-21T04:30:00.000Z'));
  assert.equal(row.status, 'ok');
  assert.equal(row.email_status, 'none');
  const check = health.checkDbBackup(db);
  assert.equal(check.status, 'warning');
  assert.match(check.detail, /did not go out/);
  recipients = ['owner-a@example.test', 'owner-b@example.test'];
});

test('snapshot failure is recorded, never throws, and Store health shows it', async () => {
  const blocker = path.join(root, 'blocker');
  fs.writeFileSync(blocker, 'not a directory');
  const badSvc = createDbBackupService({ db, mail, dir: path.join(blocker, 'backups') });
  const row = await badSvc.runBackup(new Date('2026-12-22T04:30:00.000Z'));
  assert.equal(row.status, 'failed');
  assert.ok(row.error);
  assert.equal(row.email_status, 'none');
  const check = health.checkDbBackup(db);
  assert.equal(check.status, 'warning');
  assert.match(check.detail, /FAILED/);
});

test('real mailer without SMTP returns not_configured for the backup email', async () => {
  const r = await mailReal.sendDbBackupEmail({
    toEmail: 'owner@example.test', filename: 'forex-pulse-backup-2026-12-18.db',
    filePath: path.join(backupDir, 'forex-pulse-backup-2026-12-18.db'), dateLabel: '2026-12-18', sizeBytes: 1024,
  });
  assert.deepEqual(r, { sent: false, reason: 'not_configured' });
});

test('next run delay lands on 11:30 PM New York', () => {
  // 07:00 EST -> tonight 23:30 EST is 16.5 hours away.
  assert.equal(nextBackupDelayMs(new Date('2026-12-19T12:00:00.000Z')), 16.5 * 60 * 60 * 1000);
  // 23:45 EST -> tomorrow 23:30 EST.
  assert.equal(nextBackupDelayMs(new Date('2026-12-20T04:45:00.000Z')), 23.75 * 60 * 60 * 1000);
  // Exactly at the run moment -> the next night, never zero.
  assert.ok(nextBackupDelayMs(new Date('2026-12-19T04:30:00.000Z')) > 0);
});
