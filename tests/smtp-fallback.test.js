'use strict';
// Fallback SMTP route (2026-12-19): every send tries the primary SMTP
// configuration first and retries once through the fallback
// (SMTP_FALLBACK_*) only when the primary attempt fails — a failed
// attempt delivered nothing, so the retry can never duplicate an
// email. Store health gains a warning-level fallback line, and the
// self-watch SMTP check counts a fallback-only setup as OK.
// nodemailer's transport factory is stubbed before src/mail loads:
// no network, no real sends, no real credentials — hosts are .test
// names and every "delivery" is recorded in memory.
const fs = require('fs'); const os = require('os'); const path = require('path');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-smtp-fallback-'));
process.env.DATABASE_PATH = path.join(root, 'test.db');
for (const k of Object.keys(process.env)) if (/^SMTP_/.test(k) || k === 'OWNER_EMAIL') delete process.env[k];
const test = require('node:test'); const assert = require('node:assert/strict');

const nodemailer = require('nodemailer');
const attempts = [];   // every sendMail call, in order: { host, options }
const delivered = [];  // the subset that "went out" (did not throw)
let failHosts = new Set();
nodemailer.createTransport = (opts) => ({
  sendMail: async (options) => {
    attempts.push({ host: opts.host, options });
    if (failHosts.has(opts.host)) throw new Error(`connect failed for ${opts.host}`);
    delivered.push({ host: opts.host, options });
    return { messageId: 'fake-id' };
  },
});

const mail = require('../src/mail');
const health = require('../src/health');
const db = require('../src/db');
const { createSelfWatchService } = require('../src/self-watch');

const SIGNAL = { created_at: '2026-12-19T22:00:00.000Z' };
const PRIMARY = {
  SMTP_HOST: 'primary.test', SMTP_PORT: '587', SMTP_USER: 'primary-user',
  SMTP_PASS: 'primary-pass', SMTP_FROM: 'primary-from@example.test',
};
const FALLBACK = {
  SMTP_FALLBACK_HOST: 'fallback.test', SMTP_FALLBACK_PORT: '587', SMTP_FALLBACK_USER: 'fallback-user',
  SMTP_FALLBACK_PASS: 'fallback-pass', SMTP_FALLBACK_FROM: 'fallback-from@example.test',
};

function setup(env, failing = []) {
  for (const k of Object.keys(process.env)) if (/^SMTP_/.test(k)) delete process.env[k];
  Object.assign(process.env, env);
  attempts.length = 0; delivered.length = 0;
  failHosts = new Set(failing);
}

test('primary failure retries via the fallback and delivers exactly once', async () => {
  setup({ ...PRIMARY, ...FALLBACK }, ['primary.test']);
  const r = await mail.sendSignalAlertEmail({ toEmail: 'sub@example.test', signal: SIGNAL });
  assert.deepEqual(r, { sent: true });
  // One failed primary attempt, then one fallback attempt — in order.
  assert.deepEqual(attempts.map((a) => a.host), ['primary.test', 'fallback.test']);
  // Exactly one delivery reached the recipient: no duplicate.
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].host, 'fallback.test');
  assert.equal(delivered[0].options.to, 'sub@example.test');
  // The fallback route sends as its own From address.
  assert.equal(delivered[0].options.from, 'fallback-from@example.test');
});

test('primary success never touches the fallback', async () => {
  setup({ ...PRIMARY, ...FALLBACK });
  const r = await mail.sendSignalAlertEmail({ toEmail: 'sub@example.test', signal: SIGNAL });
  assert.deepEqual(r, { sent: true });
  assert.deepEqual(attempts.map((a) => a.host), ['primary.test']);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].options.from, 'primary-from@example.test');
});

test('no fallback configured: a primary failure is one attempt and send_failed, exactly as before', async () => {
  setup({ ...PRIMARY }, ['primary.test']);
  const r = await mail.sendSignalAlertEmail({ toEmail: 'sub@example.test', signal: SIGNAL });
  assert.equal(r.sent, false);
  assert.equal(r.reason, 'send_failed');
  assert.equal(attempts.length, 1);
  assert.equal(delivered.length, 0);
});

test('neither route configured: not_configured, nothing attempted', async () => {
  setup({});
  assert.equal(mail.smtpConfigured(), false);
  assert.equal(mail.smtpFallbackConfigured(), false);
  const r = await mail.sendSignalAlertEmail({ toEmail: 'sub@example.test', signal: SIGNAL });
  assert.deepEqual(r, { sent: false, reason: 'not_configured' });
  assert.equal(attempts.length, 0);
});

test('fallback-only: email counts as configured and sends go straight to the fallback', async () => {
  setup({ ...FALLBACK });
  assert.equal(mail.smtpConfigured(), true);
  assert.equal(mail.smtpFallbackConfigured(), true);
  const r = await mail.sendSignalAlertEmail({ toEmail: 'sub@example.test', signal: SIGNAL });
  assert.deepEqual(r, { sent: true });
  assert.deepEqual(attempts.map((a) => a.host), ['fallback.test']);
  assert.equal(delivered.length, 1);
});

test('both routes down: send_failed after exactly one attempt per route, nothing delivered', async () => {
  setup({ ...PRIMARY, ...FALLBACK }, ['primary.test', 'fallback.test']);
  const r = await mail.sendSignalAlertEmail({ toEmail: 'sub@example.test', signal: SIGNAL });
  assert.equal(r.sent, false);
  assert.equal(r.reason, 'send_failed');
  assert.match(r.error, /fallback\.test/); // the last route's error is reported
  assert.equal(attempts.length, 2);
  assert.equal(delivered.length, 0);
});

test('owner email also rides the fallback route (fallback-only configuration)', async () => {
  setup({ ...FALLBACK });
  const signal = {
    id: 7, pair: 'AUD/JPY', direction: 'BUY', entry: '104.100',
    tp1: '104.900', tp1_hit_at: '2026-12-19T15:00:00.000Z',
  };
  const r = await mail.sendLevelHitOwnerEmail({ to: 'owner@example.test', signal, level: 'tp1' });
  assert.deepEqual(r, { sent: true });
  assert.deepEqual(attempts.map((a) => a.host), ['fallback.test']);
  assert.equal(delivered[0].options.to, 'owner@example.test');
});

test('store health fallback line: ok when the fallback is configured', () => {
  const c = health.checkSmtpFallback({ smtpFallbackConfigured: () => true });
  assert.equal(c.id, 'smtp_fallback');
  assert.equal(c.status, 'ok');
});

test('store health fallback line: warning (not failure) when the fallback is missing', () => {
  const c = health.checkSmtpFallback({ smtpFallbackConfigured: () => false });
  assert.equal(c.id, 'smtp_fallback');
  assert.equal(c.status, 'warning');
  assert.match(c.detail, /primary route only/);
  // A mail object without the predicate at all reads the same way.
  assert.equal(health.checkSmtpFallback({}).status, 'warning');
});

test('store health includes the fallback line among the checks', async () => {
  const notify = {
    configured: () => ({ telegram: false, discord: false }),
    lastNoticeResult: () => null,
  };
  const mailStub = { smtpConfigured: () => true, smtpFallbackConfigured: () => false };
  const result = await health.getStoreHealth({ stripe: null, mail: mailStub, db, notify });
  const line = result.checks.find((c) => c.id === 'smtp_fallback');
  assert.ok(line, 'smtp_fallback check present');
  assert.equal(line.status, 'warning');
});

const WED = new Date('2026-12-16T15:00:00.000Z'); // Wed 10:00 AM ET
const watchPrices = {
  getPrices: async () => ({ prices: [], updatedAt: new Date().toISOString() }),
  lastFetchStatus: () => ({ live: 16, daily: 0, unavailable: 0, total: 16 }),
};
function watchWith(mailStub) {
  db.db.prepare('DELETE FROM watch_state').run();
  return createSelfWatchService({ db, mail: mailStub, prices: watchPrices, dataDir: root });
}
const watchMailBase = {
  ownerEmailRecipients: () => [],
  sendWatchAlertEmail: async () => ({ sent: false, reason: 'not_configured' }),
  sendWatchRecoveryEmail: async () => ({ sent: false, reason: 'not_configured' }),
};

test('self-watch: fallback-only configuration counts as email OK', async () => {
  const svc = watchWith({ ...watchMailBase, smtpConfigured: () => false, smtpFallbackConfigured: () => true });
  const r = await svc.runChecks(WED);
  const smtp = r.results.find((x) => x.id === 'smtp');
  assert.equal(smtp.ok, true);
  assert.equal(r.newlyFailed.length, 0);
});

test('self-watch: neither route configured still fails the email check', async () => {
  const svc = watchWith({ ...watchMailBase, smtpConfigured: () => false, smtpFallbackConfigured: () => false });
  const r = await svc.runChecks(WED);
  const smtp = r.results.find((x) => x.id === 'smtp');
  assert.equal(smtp.ok, false);
  assert.deepEqual(r.newlyFailed.map((x) => x.id), ['smtp']);
});
