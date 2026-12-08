'use strict';
/**
 * Direction-free 5 PM signal notices to Telegram + Discord.
 *
 * When the owner posts a new signal, a short notice goes out saying a
 * new D1 signal is available for that pair — NEVER the direction, entry,
 * take profit or stop loss, and never a BUY/SELL hint. The notice only
 * points at the storefront, where the signal stays locked until the
 * $20 payment.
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

let lastNotice = null; // { at, telegram, discord } — latest attempt, for the Owner view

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

/**
 * Post the direction-free notice for one newly posted signal.
 * Returns { telegram, discord } with per-channel status:
 * 'sent' | 'failed' | 'not_configured'. Never throws.
 */
async function postSignalNotice(signal) {
  const text = noticeText(signal);
  const [telegram, discord] = await Promise.all([postToTelegram(text), postToDiscord(text)]);
  lastNotice = { at: new Date().toISOString(), pair: signal.pair, telegram, discord };
  if (telegram === 'failed' || discord === 'failed') {
    console.error(`Signal notice for ${signal.pair}: Telegram ${telegram}, Discord ${discord}`);
  } else {
    console.log(`Signal notice for ${signal.pair}: Telegram ${telegram}, Discord ${discord}`);
  }
  return { telegram, discord };
}

function lastNoticeResult() {
  return lastNotice;
}

module.exports = { configured, noticeText, postSignalNotice, lastNoticeResult };
