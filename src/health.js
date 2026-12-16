'use strict';
/**
 * Store health — the Owner view's "is the shop working?" check.
 *
 * Three checks, each OK or "needs attention", plus the 5 PM notice
 * channels from src/notify.js:
 *   1. Stripe checkout — the secret key is set AND the Stripe API
 *      answers (a live ping, cached 5 minutes so the Owner page stays
 *      fast). A bad or revoked key shows here instead of a buyer
 *      discovering checkout is broken.
 *   2. Stripe webhook — the signing secret is set, so paid orders can
 *      unlock automatically. Without it, payments still go through but
 *      nothing unlocks until the success page or a manual confirm.
 *      (Delivery itself can't be verified from here — Stripe only tells
 *      us the secret is configured.)
 *   3. Buyer email — SMTP is configured AND no paid order in the last
 *      7 days is still waiting for its confirmation email. A failed or
 *      unconfigured email shows here instead of a buyer asking where
 *      their signal is.
 *
 * Nothing here touches Stripe keys, the Owner passcode, or any secret —
 * results only say whether each piece is configured and answering.
 * Checks are cached for 5 minutes and any failure to run them returns
 * "unavailable" rather than breaking the Owner page.
 */
const fiveNine = require('./five-nine-entry');

const CACHE_MS = 5 * 60 * 1000;
let cache = { at: 0, result: null };

function stripePing(stripe, timeoutMs = 8000) {
  // accounts.retrieve() is a cheap read that proves the key is valid.
  const attempt = stripe.accounts.retrieve();
  const timeout = new Promise((_, reject) =>
    setTimeout(() => reject(new Error('timed out after 8s')), timeoutMs));
  return Promise.race([attempt, timeout]);
}

async function checkStripe(stripe) {
  if (!stripe || !process.env.STRIPE_SECRET_KEY) {
    return {
      id: 'stripe', label: 'Stripe checkout', status: 'warning',
      detail: 'STRIPE_SECRET_KEY is not set — checkout is disabled and nobody can pay.',
    };
  }
  try {
    await stripePing(stripe);
    return {
      id: 'stripe', label: 'Stripe checkout', status: 'ok',
      detail: 'Secret key is set and the Stripe API answers — checkout can take payments.',
    };
  } catch (e) {
    return {
      id: 'stripe', label: 'Stripe checkout', status: 'warning',
      detail: `Secret key is set but Stripe did not answer (${e.message}). Checkout may be broken — check the key in Render.`,
    };
  }
}

function checkWebhook() {
  if (!process.env.STRIPE_WEBHOOK_SECRET) {
    return {
      id: 'webhook', label: 'Stripe webhook (automatic unlock)', status: 'warning',
      detail: 'STRIPE_WEBHOOK_SECRET is not set — paid orders will NOT unlock automatically. The buyer still sees the signal on the success page, but use manual confirm in Orders if the webhook is missing.',
    };
  }
  return {
    id: 'webhook', label: 'Stripe webhook (automatic unlock)', status: 'ok',
    detail: 'Webhook secret is set — Stripe can sign events for /webhooks/stripe, so paid orders unlock automatically.',
  };
}

function checkEmail(db, mail) {
  if (!mail.smtpConfigured()) {
    return {
      id: 'email', label: 'Buyer email (SMTP)', status: 'warning',
      detail: 'Email is not configured (no SMTP settings) — buyer confirmation emails will NOT send automatically. Use the manual details in Orders.',
    };
  }
  let unsent = 0;
  try {
    const row = db.db.prepare(`
      SELECT COUNT(*) AS n FROM (
        SELECT id FROM orders WHERE status = 'paid' AND email_status IN ('failed','not_configured') AND paid_at >= datetime('now','-7 days')
        UNION ALL
        SELECT id FROM indicator_orders WHERE status = 'paid' AND email_status IN ('failed','not_configured') AND paid_at >= datetime('now','-7 days')
      )`).get();
    unsent = row ? row.n : 0;
  } catch (_) { /* count is a bonus — a failure here must not hide the rest */ }
  if (unsent > 0) {
    return {
      id: 'email', label: 'Buyer email (SMTP)', status: 'warning',
      detail: `SMTP is configured, but ${unsent} paid order${unsent === 1 ? '' : 's'} from the last 7 days still need${unsent === 1 ? 's' : ''} the confirmation email sent manually — see Orders.`,
    };
  }
  return {
    id: 'email', label: 'Buyer email (SMTP)', status: 'ok',
    detail: 'SMTP is configured and no paid order from the last 7 days is waiting for its email.',
  };
}

function checkNotices(notify, db) {
  const cfg = notify.configured();
  const last = notify.lastNoticeResult();
  const detail = [];
  detail.push(cfg.telegram
    ? 'Telegram: bot token and channel are set — 5 PM notices will post.'
    : 'Telegram: not configured — set TELEGRAM_BOT_TOKEN and TELEGRAM_CHANNEL_ID in Render (and add the bot as a channel admin) or no notice will post there.');
  detail.push(cfg.discord
    ? 'Discord: webhook is set — 5 PM notices will post.'
    : 'Discord: not configured — set DISCORD_WEBHOOK_URL in Render or no notice will post there.');
  try {
    const subs = db.countActiveAlertSubscribers();
    detail.push(`Email alerts: ${subs} active subscriber${subs === 1 ? '' : 's'} — each gets one short email when a signal posts.`);
  } catch (_) { /* count is a bonus — a failure here must not hide the rest */ }
  if (last) {
    detail.push(`Last notice (${last.pair}, ${new Date(last.at).toLocaleString('en-US', { timeZone: 'America/New_York' })} New York): Telegram ${last.telegram}, Discord ${last.discord}.`);
    if (last.email) {
      detail.push(`Last notice email: ${last.email.status} — ${last.email.sent} sent, ${last.email.failed} failed (${last.email.total} subscriber${last.email.total === 1 ? '' : 's'}).`);
    }
  }
  const status = cfg.telegram && cfg.discord ? 'ok' : 'warning';
  return { id: 'notices', label: '5 PM signal notices (Telegram / Discord)', status, detail: detail.join(' ') };
}

function checkFiveNineEntry() {
  if (!fiveNine.ingestConfigured()) {
    return {
      id: 'five_nine_entry', label: 'Five Nine Entry drafts (indicator)', status: 'warning',
      detail: 'Not configured — FIVE_NINE_ENTRY_INGEST_KEY is not set in Render (or is shorter than 24 characters), so the indicator cannot send Owner drafts and the endpoint stays disabled. Set the same long key in Render and in the indicator inputs.',
    };
  }
  return {
    id: 'five_nine_entry', label: 'Five Nine Entry drafts (indicator)', status: 'ok',
    detail: 'Ingest key is set — the indicator can send Owner drafts. Drafts stay private in this Owner area until you publish one.',
  };
}

/**
 * Run all checks (cached 5 minutes). Returns
 * { generatedAt, checks: [{ id, label, status, detail }] }.
 * status is 'ok' or 'warning'. Never throws.
 */
async function getStoreHealth({ stripe, mail, db, notify }) {
  if (cache.result && Date.now() - cache.at < CACHE_MS) return cache.result;
  try {
    const checks = [
      await checkStripe(stripe),
      checkWebhook(),
      checkEmail(db, mail),
      checkNotices(notify, db),
      checkFiveNineEntry(),
    ];
    const result = { generatedAt: new Date().toISOString(), checks };
    cache = { at: Date.now(), result };
    return result;
  } catch (e) {
    console.error('Store health check failed:', e.message);
    return null;
  }
}

module.exports = { getStoreHealth };
