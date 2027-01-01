'use strict';
/**
 * Direction-free 6 PM signal notices to Telegram + Discord + email.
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
    'Posted 6:00 PM New York time. $20 per signal — direction, entry, take profit and stop loss stay locked until purchase.',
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

// The Detailed variants return { status, error } so a caller that
// records the outcome (the Owner app announcement below) can keep the
// failure reason; postToTelegram/postToDiscord keep the original
// status-string contract the signal notice has always used.
async function postToTelegramDetailed(text) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHANNEL_ID;
  if (!token || !chatId) return { status: 'not_configured', error: null };
  try {
    await postJson(`https://api.telegram.org/bot${token}/sendMessage`, {
      chat_id: chatId,
      text,
      disable_web_page_preview: true,
    });
    return { status: 'sent', error: null };
  } catch (e) {
    console.error('Telegram notice failed:', e.message);
    return { status: 'failed', error: e.message };
  }
}

async function postToTelegram(text) {
  return (await postToTelegramDetailed(text)).status;
}

async function postToDiscordDetailed(text) {
  const webhook = process.env.DISCORD_WEBHOOK_URL;
  if (!webhook) return { status: 'not_configured', error: null };
  try {
    await postJson(webhook, { content: text });
    return { status: 'sent', error: null };
  } catch (e) {
    console.error('Discord notice failed:', e.message);
    return { status: 'failed', error: e.message };
  }
}

async function postToDiscord(text) {
  return (await postToDiscordDetailed(text)).status;
}

// Owner email for a posted signal. It is an owner email, not a
// subscriber row — this address is never added to alert_subscribers
// and never appears in the Owner subscriber list. History: 2026-12-18
// the owner received the identical generic alert as a copy;
// 2026-12-31 (earlier) the copy was made to go out on every signal
// post whenever SMTP is configured, even with zero active subscribers;
// 2026-12-31 (later, owner's instruction) the owner email became the
// DETAILED owner-only email (sendOwnerSignalPostedEmail: pair,
// direction, entry, targets, stop loss and the prev-day D1 levels when
// the signal carries them). Subscribers still receive only the
// generic alert.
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
  if (subscribers.length) {
    console.log(`Signal alert email for ${signal.pair}: ${sent} sent, ${failed} failed, ${subscribers.length} subscriber(s).`);
  }
  // Owner email: the detailed owner-only email, once per alert run —
  // sent even when there are no active subscribers (owner's
  // instructions, 2026-12-31), so the owner always gets the full
  // signal in his inbox. Logged only — its outcome never changes the
  // subscriber result and a failure here can never break the
  // subscriber sends or the signal post.
  try {
    const r = await mailx.sendOwnerSignalPostedEmail({ to: ALERT_OWNER_COPY_EMAIL, signal });
    if (r.sent) console.log(`Signal owner email to ${ALERT_OWNER_COPY_EMAIL}: sent.`);
    else console.error(`Signal owner email to ${ALERT_OWNER_COPY_EMAIL} failed:`, r.error || r.reason);
  } catch (e) {
    console.error(`Signal owner email to ${ALERT_OWNER_COPY_EMAIL} failed:`, e.message);
  }
  if (!subscribers.length) return { status: 'none', sent: 0, failed: 0, total: 0 };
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

// Owner app announcement (owner order, 2026-12-19): the Owner page's
// "Post app link to Telegram & Discord" button sends this one fixed
// message through the same two channels as the 6 PM signal notices.
// It is sent ONLY when the owner presses the button — never
// automatically — and every press is recorded per channel in
// app_announcements (src/db.js), so the Owner page shows the last
// result and a repeat press is a deliberate new post on the record,
// never a silent duplicate. A channel that is not configured reports
// 'not_configured' and never blocks the other channel. Never throws.
// deps is a test seam.
const APP_ANNOUNCEMENT_TEXT = '📲 The Forex Pulse app is here. Get daily D1 signals right on your phone — install it free: https://4xpulse.com/app';

async function postAppAnnouncement(deps) {
  const tg = (deps && deps.postToTelegramDetailed) || postToTelegramDetailed;
  const dc = (deps && deps.postToDiscordDetailed) || postToDiscordDetailed;
  const dbx = (deps && deps.db) || db;
  const attempt = async (fn) => {
    try { return await fn(APP_ANNOUNCEMENT_TEXT); }
    catch (e) { return { status: 'failed', error: e.message }; }
  };
  const [telegram, discord] = await Promise.all([attempt(tg), attempt(dc)]);
  for (const [channel, r] of [['telegram', telegram], ['discord', discord]]) {
    const error = r.status === 'failed' ? String(r.error || 'unknown error').slice(0, 300) : null;
    if (r.status === 'failed') console.error(`App announcement to ${channel} failed:`, error);
    try {
      dbx.recordAppAnnouncement({ channel, status: r.status, error });
    } catch (e) {
      console.error(`App announcement record for ${channel} failed:`, e.message);
    }
  }
  console.log(`App announcement: Telegram ${telegram.status}, Discord ${discord.status}.`);
  return { telegram: telegram.status, discord: discord.status };
}

module.exports = { configured, noticeText, postSignalNotice, lastNoticeResult, postToEmailSubscribers, ALERT_OWNER_COPY_EMAIL, postToTelegram, postToDiscord, postToTelegramDetailed, postToDiscordDetailed, postAppAnnouncement, APP_ANNOUNCEMENT_TEXT };
