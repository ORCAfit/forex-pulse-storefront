'use strict';
// Subscriber signal-alert email: fully generic (owner's instruction,
// 2026-12-18). The email must NEVER name the pair — subject or body —
// and never carries direction or levels. No real services: SMTP env is
// cleared, so the send path exercises only the not-configured branch.
for (const k of Object.keys(process.env)) if (/^SMTP_/.test(k)) delete process.env[k];
const test = require('node:test'); const assert = require('node:assert/strict');
const mail = require('../src/mail');

const PAIRS = ['EUR/USD', 'USD/JPY', 'GBP/USD', 'USD/CHF', 'AUD/USD', 'USD/CAD',
  'NZD/USD', 'GBP/JPY', 'AUD/JPY', 'CHF/JPY', 'CAD/JPY', 'EUR/AUD', 'EUR/GBP',
  'EUR/JPY', 'GBP/AUD', 'NZD/JPY'];

function sampleSignal(pair, direction) {
  return {
    pair, direction,
    entry: 987.654, take_profit: 988.111, stop_loss: 986.222,
    tp1: 988.111, tp2: 989.333,
    created_at: '2026-12-18T22:00:00.000Z',
  };
}

test('alert subject is the fixed generic wording and names no pair', () => {
  assert.equal(mail.SIGNAL_ALERT_SUBJECT, '4xPulse — new signal alert');
  for (const pair of PAIRS) assert.ok(!mail.SIGNAL_ALERT_SUBJECT.includes(pair), pair);
  assert.ok(!/BUY|SELL/.test(mail.SIGNAL_ALERT_SUBJECT));
});

test('alert body names no pair, direction or levels for any pair', () => {
  for (const pair of PAIRS) {
    for (const direction of ['BUY', 'SELL']) {
      const s = sampleSignal(pair, direction);
      const html = mail.signalAlertEmailHtml({ signal: s });
      for (const p of PAIRS) assert.ok(!html.includes(p), `${p} leaked into alert for ${pair}`);
      assert.ok(!html.includes('BUY') && !html.includes('SELL'), `direction leaked for ${pair}`);
      for (const v of ['987.654', '988.111', '986.222', '989.333']) {
        assert.ok(!html.includes(v), `level ${v} leaked for ${pair}`);
      }
    }
  }
});

test('alert body says only that a new signal posted, with the storefront link', () => {
  const html = mail.signalAlertEmailHtml({ signal: sampleSignal('AUD/JPY', 'BUY') });
  assert.ok(html.includes('4xPulse — new signal alert'));
  assert.ok(html.includes('A new signal has been posted on 4xPulse'));
  assert.ok(!html.includes('Forex Pulse'), 'spelled-out brand form must not appear in the alert email');
  assert.ok(html.includes('https://4xpulse.com'));
});

test('send with SMTP not configured returns not_configured and sends nothing', async () => {
  const r = await mail.sendSignalAlertEmail({ toEmail: 'sub@example.test', signal: sampleSignal('EUR/USD', 'SELL') });
  assert.deepEqual(r, { sent: false, reason: 'not_configured' });
});
