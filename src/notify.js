'use strict';
/**
 * Direction-free 5 PM signal notices to Telegram + Discord + email.
 *
 * When the owner posts a new signal, a short notice goes out saying a
 * new D1 signal is available for that pair — NEVER the direction, entry,
 * take profit or stop loss, and never a BUY/SELL hint. The notice only
 * points at the storefront, where the signal stays locked until the
 * $20 payment.
 *
 * Channels:
 *   Telegram — bot token + channel from Render env vars (see below).
 *   Discord  — webhook URL from the Render env vars (see below).
 *   Email    — every active row in the alert_subscribers table (see
 *              src/db.js), sent through the same SMTP setup as the
 *              buyer emails (see src/mail.js). If SMTP is not
 *              configured the email notice is skipped with a log line —
 *              it can never break posting the signal or the other two
 *              channels.
 *
 * Credentials are NEVER in code. They come from Render env vars, set by
 * hand in the Render dashboard:
 *   TELEGRAM_BOT_TOKEN   — bot token from @BotFather
 *   TELEGRAM_CHANNEL_ID  — the channel to post to, e.g. @forexpulse
 *                          (the bot MUST be added as a channel admin or
 *                          Telegram will refuse the post)
 *   DISCORD_WEBHOOK_URL  — full webhook URL from the Discord server
 *                          settings (Integrations → Webhooks)
 * Any channel that is not configured is skipped silently — posting to
 * the other channel still works, and a missing token can never break
 * posting a signal or loading the site.
 *
 * postSignalNotice() never throws: every failure is logged and reported
 * in the returned per-channel status, and the last result is kept for
 * the Owner view's Store health section (see src/health.js).
 */
const BASE_URL = (process.env.BASE_URL || 'https://4xpulse.com').replace(/\/$/, '');
const db = require('./db');
const mail = require('./mail');

function configured() {
  return {
    telegram: Boolean(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHANNEL_ID),
    discord: Boolean(process.env.DISCORD_WEBHOOK_URL),
  };
}

// The notice text. Direction-free by construction: it is built only from
// the pair and the posting time — the signal's direction, entry, take
// profit and stop loss are never passed in.
function noticeText(signal) {
  return [
    `Forex Pulse — a new D1 signal is available for ${signal.pair}.`,
    'Posted 5:00 PM New York time. $20 per signal — direction, entry, take profit and stop loss stay locked until purchase.',
    `View it here: ${BASE_URL}`,
  ].join('\n');
}

async function postJson(url, body, timeoutMs = 10000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).slice(0, 200);
      throw new Error(`HTTP ${res.status}${detail ? ` — ${detail}` : ''}`);
    }
    return true;
  } finally {
    clearTimeout(t);
  }
}

let lastNotice = null; // { at, pair, telegram, discord, email } — latest attempt, for the Owner view

async function postToTelegram(text) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHANNEL_ID;
  if (!token || !chatId) return 'not_configured';
  try {
    await postJson(`https://api.telegram.org/bot${token}/sendMessage`, {
      chat_id: chatId,
      text,
      disable_web_page_preview: true,
    });
    return 'sent';
  } catch (e) {
    console.error('Telegram notice failed:', e.message);
    return 'failed';
  }
}

async function postToDiscord(text) {
  const webhook = process.env.DISCORD_WEBHOOK_URL;
  if (!webhook) return 'not_configured';
  try {
    await postJson(webhook, { content: text });
    return 'sent';
  } catch (e) {
    console.error('Discord notice failed:', e.message);
    return 'failed';
  }
}

// Owner copy of the subscriber alert (owner's instruction, 2026-12-18):
// the identical generic email also goes to the owner's own mailbox,
// once per alert run. It is a copy of the alert, not a subscriber row —
// this address is never added to alert_subscribers and never appears in
// the Owner subscriber list. If no alert goes out (no active
// subscribers, or SMTP not configured), no owner copy is sent either.
const ALERT_OWNER_COPY_EMAIL = 'admin@4xpulse.com';

// Email alerts to signal-alert subscribers (src/db.js). Fully generic
// by construction — the email never names the pair, direction or
// levels; it says only that a new signal has been posted. Returns
// { status, sent, failed, total } where
// status is 'sent' | 'failed' | 'not_configured' | 'none' (no active
// subscribers) and the counts cover subscribers only. A missing SMTP
// setup logs the skip and never throws, so it can never break the
// signal post or the Telegram/Discord notice. deps is a test seam.
async function postToEmailSubscribers(signal, deps) {
  const dbx = (deps && deps.db) || db;
  const mailx = (deps && deps.mail) || mail;
  let subscribers = [];
  try {
    subscribers = dbx.listActiveAlertSubscribers();
  } catch (e) {
    console.error('Signal alert email: could not list subscribers:', e.message);
    return { status: 'failed', sent: 0, failed: 0, total: 0 };
  }
  if (!subscribers.length) return { status: 'none', sent: 0, failed: 0, total: 0 };
  if (!mailx.smtpConfigured()) {
    console.log(`Signal alert email skipped: SMTP not configured — ${subscribers.length} subscriber(s) will not be emailed for ${signal.pair}.`);
    return { status: 'not_configured', sent: 0, failed: 0, total: subscribers.length };
  }
  let sent = 0;
  let failed = 0;
  for (const sub of subscribers) {
    const r = await mailx.sendSignalAlertEmail({ toEmail: sub.email, signal });
    if (r.sent) sent += 1;
    else {
      failed += 1;
      console.error(`Signal alert email to ${sub.email} failed:`, r.error || r.reason);
    }
  }
  console.log(`Signal alert email for ${signal.pair}: ${sent} sent, ${failed} failed, ${subscribers.length} subscriber(s).`);
  // Owner copy: same generic email, once per alert run. Logged only —
  // its outcome never changes the subscriber result above and a failure
  // here can never break the subscriber sends or the signal post.
  try {
    const r = await mailx.sendSignalAlertEmail({ toEmail: ALERT_OWNER_COPY_EMAIL, signal });
    if (r.sent) console.log(`Signal alert owner copy to ${ALERT_OWNER_COPY_EMAIL}: sent.`);
    else console.error(`Signal alert owner copy to ${ALERT_OWNER_COPY_EMAIL} failed:`, r.error || r.reason);
  } catch (e) {
    console.error(`Signal alert owner copy to ${ALERT_OWNER_COPY_EMAIL} failed:`, e.message);
  }
  return { status: failed > 0 && sent === 0 ? 'failed' : 'sent', sent, failed, total: subscribers.length };
}

/**
 * Post the direction-free notice for one newly posted signal.
 * Returns { telegram, discord, email } with per-channel status:
 * telegram/discord are 'sent' | 'failed' | 'not_configured'; email is
 * { status, sent, failed, total }. Never throws.
 */
async function postSignalNotice(signal) {
  const text = noticeText(signal);
  const [telegram, discord, email] = await Promise.all([
    postToTelegram(text),
    postToDiscord(text),
    postToEmailSubscribers(signal),
  ]);
  lastNotice = { at: new Date().toISOString(), pair: signal.pair, telegram, discord, email };
  if (telegram === 'failed' || discord === 'failed' || email.status === 'failed') {
    console.error(`Signal notice for ${signal.pair}: Telegram ${telegram}, Discord ${discord}, email ${email.status} (${email.sent}/${email.total} sent).`);
  } else {
    console.log(`Signal notice for ${signal.pair}: Telegram ${telegram}, Discord ${discord}, email ${email.status} (${email.sent}/${email.total} sent).`);
  }
  return { telegram, discord, email };
}

function lastNoticeResult() {
  return lastNotice;
}

module.exports = { configured, noticeText, postSignalNotice, lastNoticeResult, postToEmailSubscribers, ALERT_OWNER_COPY_EMAIL };
