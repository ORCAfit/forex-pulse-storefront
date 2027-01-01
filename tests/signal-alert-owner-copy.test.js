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
  const ownerCalls = [];
  return {
    calls,
    ownerCalls,
    db: { listActiveAlertSubscribers: () => subs },
    mail: {
      smtpConfigured: () => smtp,
      sendSignalAlertEmail: async ({ toEmail, signal }) => {
        calls.push({ toEmail, signal });
        return failFor === toEmail ? { sent: false, reason: 'send_failed', error: 'boom' } : { sent: true };
      },
      sendOwnerSignalPostedEmail: async ({ to, signal }) => {
        ownerCalls.push({ to, signal });
        return failFor === to ? { sent: false, reason: 'send_failed', error: 'boom' } : { sent: true };
      },
    },
  };
}

test('one detailed owner email per alert run, alongside the subscriber sends', async () => {
  const deps = fakeDeps();
  const r = await notify.postToEmailSubscribers(SIGNAL, deps);
  assert.deepEqual(r, { status: 'sent', sent: 2, failed: 0, total: 2 });
  assert.deepEqual(deps.calls.map((c) => c.toEmail), ['one@example.test', 'two@example.test']);
  assert.equal(deps.ownerCalls.length, 1);
  assert.equal(deps.ownerCalls[0].to, 'admin@4xpulse.com');
  assert.equal(deps.ownerCalls[0].signal, SIGNAL);
  assert.equal(notify.ALERT_OWNER_COPY_EMAIL, 'admin@4xpulse.com');
});

test('the subscriber alert itself stays generic — no pair in subject or body', () => {
  assert.ok(!mailReal.SIGNAL_ALERT_SUBJECT.includes(SIGNAL.pair));
  assert.ok(!mailReal.signalAlertEmailHtml({ signal: SIGNAL }).includes(SIGNAL.pair));
});

test('the detailed owner email carries the full signal and the prev-day levels', () => {
  const full = {
    pair: 'AUD/JPY', direction: 'BUY', entry: 105.39, stop_loss: 105.01,
    take_profit: 106.19, tp1: 106.19, tp2: 106.99,
    prev_open: 105.088, prev_high: 105.876, prev_low: 104.992, prev_close: 105.39,
    created_at: '2026-12-31T22:00:00.000Z',
  };
  const html = mailReal.ownerSignalPostedEmailHtml({ signal: full });
  for (const want of ['AUD/JPY', 'BUY', '105.39', '105.01', '106.19', '106.99',
    'The setup behind this signal', '105.088', '105.876', '104.992']) {
    assert.ok(html.includes(want), `owner email should include ${want}`);
  }
  const bare = mailReal.ownerSignalPostedEmailHtml({ signal: SIGNAL });
  assert.ok(!bare.includes('The setup behind this signal'));
});

test('owner email failure never changes the subscriber result', async () => {
  const deps = fakeDeps({ failFor: 'admin@4xpulse.com' });
  const r = await notify.postToEmailSubscribers(SIGNAL, deps);
  assert.deepEqual(r, { status: 'sent', sent: 2, failed: 0, total: 2 });
  assert.equal(deps.calls.length, 2);
  assert.equal(deps.ownerCalls.length, 1);
});

test('no active subscribers: detailed owner email still sent, subscriber counts stay zero', async () => {
  // Owner's instructions, 2026-12-31: the owner email goes out on every
  // signal post even with zero active subscribers.
  const deps = fakeDeps({ subs: [] });
  const r = await notify.postToEmailSubscribers(SIGNAL, deps);
  assert.deepEqual(r, { status: 'none', sent: 0, failed: 0, total: 0 });
  assert.equal(deps.calls.length, 0);
  assert.equal(deps.ownerCalls.length, 1);
  assert.equal(deps.ownerCalls[0].to, 'admin@4xpulse.com');
});

test('no active subscribers and SMTP not configured: nothing sent', async () => {
  const deps = fakeDeps({ subs: [], smtp: false });
  const r = await notify.postToEmailSubscribers(SIGNAL, deps);
  assert.deepEqual(r, { status: 'not_configured', sent: 0, failed: 0, total: 0 });
  assert.equal(deps.calls.length, 0);
  assert.equal(deps.ownerCalls.length, 0);
});

test('SMTP not configured: alert skipped, no owner email', async () => {
  const deps = fakeDeps({ smtp: false });
  const r = await notify.postToEmailSubscribers(SIGNAL, deps);
  assert.deepEqual(r, { status: 'not_configured', sent: 0, failed: 0, total: 2 });
  assert.equal(deps.calls.length, 0);
  assert.equal(deps.ownerCalls.length, 0);
});
