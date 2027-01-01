'use strict';
// Owner copy of the subscriber signal alert (owner's instruction,
// 2026-12-18): the identical generic email also goes to
// admin@4xpulse.com once per alert run. Fake db/mail only — no real
// services, no real addresses beyond the owner's own copy address.
const fs = require('fs'); const os = require('os'); const path = require('path');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-alert-copy-'));
process.env.DATABASE_PATH = path.join(dir, 'test.db');
for (const k of Object.keys(process.env)) if (/^(SMTP_|TELEGRAM_|DISCORD_)/.test(k)) delete process.env[k];
const test = require('node:test'); const assert = require('node:assert/strict');
const mailReal = require('../src/mail');
const notify = require('../src/notify');

const SIGNAL = {
  pair: 'AUD/JPY', direction: 'BUY', entry: 104.1, take_profit: 104.9,
  stop_loss: 103.6, created_at: '2026-12-18T22:00:00.000Z',
};
const SUBS = [{ email: 'one@example.test' }, { email: 'two@example.test' }];

function fakeDeps({ subs = SUBS, smtp = true, failFor = null } = {}) {
  const calls = [];
  return {
    calls,
    db: { listActiveAlertSubscribers: () => subs },
    mail: {
      smtpConfigured: () => smtp,
      sendSignalAlertEmail: async ({ toEmail, signal }) => {
        calls.push({ toEmail, signal });
        return failFor === toEmail ? { sent: false, reason: 'send_failed', error: 'boom' } : { sent: true };
      },
    },
  };
}

test('one owner copy per alert run, after the subscriber sends', async () => {
  const deps = fakeDeps();
  const r = await notify.postToEmailSubscribers(SIGNAL, deps);
  assert.deepEqual(r, { status: 'sent', sent: 2, failed: 0, total: 2 });
  assert.equal(deps.calls.length, 3);
  assert.deepEqual(deps.calls.slice(0, 2).map((c) => c.toEmail), ['one@example.test', 'two@example.test']);
  const copies = deps.calls.filter((c) => c.toEmail === 'admin@4xpulse.com');
  assert.equal(copies.length, 1);
  assert.equal(copies[0].signal, SIGNAL); // same signal => identical generic email
  assert.equal(notify.ALERT_OWNER_COPY_EMAIL, 'admin@4xpulse.com');
});

test('the owner copy email itself is the generic one — no pair in subject or body', () => {
  assert.ok(!mailReal.SIGNAL_ALERT_SUBJECT.includes(SIGNAL.pair));
  assert.ok(!mailReal.signalAlertEmailHtml({ signal: SIGNAL }).includes(SIGNAL.pair));
});

test('owner copy failure never changes the subscriber result', async () => {
  const deps = fakeDeps({ failFor: 'admin@4xpulse.com' });
  const r = await notify.postToEmailSubscribers(SIGNAL, deps);
  assert.deepEqual(r, { status: 'sent', sent: 2, failed: 0, total: 2 });
  assert.equal(deps.calls.length, 3);
});

test('no active subscribers: owner copy still sent, subscriber counts stay zero', async () => {
  // Owner's instruction, 2026-12-31: the owner copy goes out on every
  // signal post even with zero active subscribers.
  const deps = fakeDeps({ subs: [] });
  const r = await notify.postToEmailSubscribers(SIGNAL, deps);
  assert.deepEqual(r, { status: 'none', sent: 0, failed: 0, total: 0 });
  assert.equal(deps.calls.length, 1);
  assert.equal(deps.calls[0].toEmail, 'admin@4xpulse.com');
});

test('no active subscribers and SMTP not configured: nothing sent', async () => {
  const deps = fakeDeps({ subs: [], smtp: false });
  const r = await notify.postToEmailSubscribers(SIGNAL, deps);
  assert.deepEqual(r, { status: 'not_configured', sent: 0, failed: 0, total: 0 });
  assert.equal(deps.calls.length, 0);
});

test('SMTP not configured: alert skipped, no owner copy', async () => {
  const deps = fakeDeps({ smtp: false });
  const r = await notify.postToEmailSubscribers(SIGNAL, deps);
  assert.deepEqual(r, { status: 'not_configured', sent: 0, failed: 0, total: 2 });
  assert.equal(deps.calls.length, 0);
});
