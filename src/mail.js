'use strict';
/**
 * Buyer confirmation email (nodemailer over SMTP).
 * SMTP is configured only through env vars. If no SMTP is configured the
 * caller must NOT fail the payment flow — it returns { sent: false,
 * reason: 'not_configured' } so the Orders page can show the manual-send
 * notice with the buyer's email and the unlocked signal details.
 *
 * Fallback route (2026-12-19): a second, independent SMTP configuration
 * (SMTP_FALLBACK_HOST / _PORT / _USER / _PASS / _FROM, set by hand in
 * Render) may be configured alongside the primary. Every send tries the
 * primary route first; only if that attempt throws — nothing was
 * delivered — does it retry once through the fallback, so a recipient
 * can never get the same email twice because of the retry. With no
 * fallback configured, behaviour is exactly the primary-only behaviour
 * this file has always had.
 */
const nodemailer = require('nodemailer');
const agent = require('./agent');
const fiveNine = require('./five-nine-entry');

const esc = (v) => String(v == null ? '' : v)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

// Target rows shared by the unlock and closing emails. Buyer mail shows
// TP3 status only: no trigger, price, time or strategy detail.
function targetRowsHtml(signal) {
  if (!fiveNine.isThreeTp(signal)) {
    return `<tr><td><b>Take profit</b></td><td>${esc(signal.take_profit)}</td></tr>`;
  }
  return `<tr><td><b>Take profit 1 (TP1)</b></td><td>${esc(signal.tp1)}</td></tr>
        <tr><td><b>Take profit 2 (TP2)</b></td><td>${esc(signal.tp2)}</td></tr>
        <tr><td><b>Take profit 3 (TP3)</b></td><td>${esc(fiveNine.customerTp3Label(signal))}</td></tr>`;
}

const BASE_URL = (process.env.BASE_URL || 'https://4xpulse.com').replace(/\/$/, '');

// One route = one complete SMTP configuration plus the From address
// that route sends as. A route exists only when its host, user and
// password are all set; a half-filled configuration counts as absent,
// never as a broken send.
function primarySmtpConfig(env = process.env) {
  if (!env.SMTP_HOST || !env.SMTP_USER || !env.SMTP_PASS) return null;
  return {
    name: 'primary',
    from: env.SMTP_FROM || env.SMTP_USER,
    transport: {
      host: env.SMTP_HOST,
      port: Number(env.SMTP_PORT || 587),
      secure: env.SMTP_SECURE === 'true',
      auth: { user: env.SMTP_USER, pass: env.SMTP_PASS },
    },
  };
}

function fallbackSmtpConfig(env = process.env) {
  if (!env.SMTP_FALLBACK_HOST || !env.SMTP_FALLBACK_USER || !env.SMTP_FALLBACK_PASS) return null;
  const port = Number(env.SMTP_FALLBACK_PORT || 587);
  return {
    name: 'fallback',
    from: env.SMTP_FALLBACK_FROM || env.SMTP_FALLBACK_USER,
    transport: {
      host: env.SMTP_FALLBACK_HOST,
      port,
      // The fallback env set has no separate secure flag: port 465 is
      // implicit TLS; any other port starts plain and upgrades via
      // STARTTLS when the server offers it (nodemailer's own rule).
      secure: port === 465,
      auth: { user: env.SMTP_FALLBACK_USER, pass: env.SMTP_FALLBACK_PASS },
    },
  };
}

// Configured routes in send order: primary first, fallback second.
function smtpRoutes(env = process.env) {
  return [primarySmtpConfig(env), fallbackSmtpConfig(env)].filter(Boolean);
}

// The one send path every email in this file goes through. Tries each
// configured route in order; a route's sendMail either resolves
// (delivered) or throws (nothing delivered), so moving on to the next
// route can never duplicate a send. Returns exactly the shapes callers
// have always seen: { sent: true }, { sent: false,
// reason: 'not_configured' }, or { sent: false, reason: 'send_failed',
// error }.
async function sendMailWithFallback(options) {
  const routes = smtpRoutes();
  if (!routes.length) return { sent: false, reason: 'not_configured' };
  let lastError = null;
  for (const route of routes) {
    try {
      const t = nodemailer.createTransport(route.transport);
      await t.sendMail({ ...options, from: route.from });
      if (route.name === 'fallback') {
        console.log('Mail: the primary SMTP route failed; this email was delivered via the fallback SMTP route.');
      }
      return { sent: true };
    } catch (e) {
      lastError = e;
      if (route.name === 'primary' && routes.length > 1) {
        console.error(`Mail: primary SMTP send failed (${e.message}); retrying via the fallback route.`);
      }
    }
  }
  return { sent: false, reason: 'send_failed', error: lastError ? lastError.message : 'send failed' };
}

function signalEmailHtml({ buyerName, signal, unlockUrl, calculatorUrl, viaSubscription }) {
  const dir = signal.direction === 'BUY' ? 'BUY signal' : 'SELL signal';
  const posted = new Date(signal.created_at).toLocaleString('en-US', { timeZone: 'America/New_York' });
  // First purchase only: calculatorUrl is set by the caller when this
  // order is the buyer's first-ever paid signal order, and left unset
  // for repeat buyers — so the bonus goes out with the signal
  // automatically, and never twice.
  const bonus = calculatorUrl ? `
      <h3 style="color:#b8860b">Your free bonus: Forex Pulse Profit Calculator (a $49 value)</h3>
      <p>Because this is your first signal purchase, the Forex Pulse Profit Calculator is yours free — a $49 value. Download it here: <a href="${calculatorUrl}">${calculatorUrl}</a></p>
      <p style="color:#666;font-size:13px">The calculator is a demonstration projection tool — it shows what compounding could look like at the inputs you choose. It is not a promise of results.</p>` : '';
  // A monthly subscriber gets the same unlocked signal with the same
  // rules (TP3 as a status word only — see targetRowsHtml); only the
  // payment line differs, because no $20 changed hands for this signal.
  const paidLine = viaSubscription
    ? 'Your 4xPulse Monthly Subscription covers this signal — no $20 per-signal charge. Your signal is now unlocked:'
    : 'Your $20 payment was received. Your signal is now unlocked:';
  return `
    <div style="font-family:Arial,sans-serif;color:#111;max-width:560px">
      <h2 style="color:#b8860b">Forex Pulse — your signal is unlocked</h2>
      <p>Hi ${buyerName},</p>
      <p>${paidLine}</p>
      <table cellpadding="6" cellspacing="0" border="1" style="border-collapse:collapse">
        <tr><td><b>Pair</b></td><td>${signal.pair}</td></tr>
        <tr><td><b>Direction</b></td><td>${dir}</td></tr>
        <tr><td><b>Entry price</b></td><td>${signal.entry}</td></tr>
        ${targetRowsHtml(signal)}
        <tr><td><b>Stop loss</b></td><td>${signal.stop_loss}</td></tr>
        <tr><td><b>Posted</b></td><td>${posted} (New York)</td></tr>
      </table>
      <p>You can view it any time here: <a href="${unlockUrl}">${unlockUrl}</a></p>
      ${bonus}
      <p style="color:#666;font-size:13px">Trading involves risk. Signals are not guaranteed. This is not financial advice.</p>
      <p>— Forex Pulse</p>
    </div>`;
}

async function sendUnlockEmail({ buyerName, buyerEmail, signal, unlockUrl, calculatorUrl, viaSubscription }) {
  return sendMailWithFallback({
    to: buyerEmail,
    subject: `Forex Pulse — your ${signal.pair} ${signal.direction} signal is unlocked`,
    html: signalEmailHtml({ buyerName, signal, unlockUrl, calculatorUrl, viaSubscription }),
  });
}

// Subscription welcome email (owner order 2026-12-20): sent once when a
// $199/month subscription activates. Carries the subscriber's personal
// link (which unlocks every signal on the site while the subscription
// is active), the free Profit Calculator link when this email earns the
// grant (the caller decides — once per email ever, shared with the
// first-$20-signal rule), and the manage/cancel link (Stripe's hosted
// customer portal, through this site's redirect). Same SMTP behaviour
// as every other send here.
function subscriptionWelcomeEmailHtml({ subscriberLink, calculatorUrl, manageUrl }) {
  const bonus = calculatorUrl ? `
      <h3 style="color:#b8860b">Your free bonus: Forex Pulse Profit Calculator (a $49 value)</h3>
      <p>Your subscription includes the Forex Pulse Profit Calculator free — a $49 value, the same bonus a first $20 signal purchase earns. Download it here: <a href="${calculatorUrl}">${calculatorUrl}</a></p>
      <p style="color:#666;font-size:13px">The calculator is a demonstration projection tool — it shows what compounding could look like at the inputs you choose. It is not a promise of results.</p>` : '';
  return `
    <div style="font-family:Arial,sans-serif;color:#111;max-width:560px">
      <h2 style="color:#b8860b">Forex Pulse — your subscription is active</h2>
      <p>Welcome to the 4xPulse Monthly Subscription — $199 a month. Every D1 signal is now unlocked for you while your subscription is active.</p>
      <p>Signals post Sunday–Thursday at 5 PM New York time and each new one is emailed to you unlocked — no $20 per signal, no checkout each day.</p>
      <p><b>Your personal subscriber link</b> (keep it private — anyone with it sees your unlocked signals):<br><a href="${subscriberLink}">${subscriberLink}</a><br>Open it once and this device will show every signal unlocked while your subscription is active.</p>
      ${bonus}
      <p>Manage or cancel your subscription any time here: <a href="${manageUrl}">${manageUrl}</a></p>
      <p style="color:#666;font-size:13px">Renews monthly. Cancel anytime — your access runs to the end of the month you've paid for. Trading forex carries risk.</p>
      <p>— Forex Pulse</p>
    </div>`;
}

async function sendSubscriptionWelcomeEmail({ buyerEmail, subscriberLink, calculatorUrl, manageUrl }) {
  return sendMailWithFallback({
    to: buyerEmail,
    subject: 'Forex Pulse — your 4xPulse Monthly Subscription is active',
    html: subscriptionWelcomeEmailHtml({ subscriberLink, calculatorUrl, manageUrl }),
  });
}

// Buyer email for a paid indicator order: durable download link(s) for the
// zip package(s). Same SMTP / not-configured behaviour as signals.
// `packages` is [{ productId, filename, items }] from
// indicators.packageContents() — one entry per zip the order delivers.
function indicatorEmailHtml({ buyerName, productName, amountLabel, downloadUrl, packages }) {
  const blocks = packages.map((pkg) => {
    const items = pkg.items.map((it) => `<li>${it}</li>`).join('');
    return `<p><b>${pkg.filename}</b></p><ul>${items}</ul>`;
  }).join('');
  return `
    <div style="font-family:Arial,sans-serif;color:#111;max-width:560px">
      <h2 style="color:#b8860b">Forex Pulse — your indicator download</h2>
      <p>Hi ${buyerName},</p>
      <p>Your ${amountLabel} payment was received. Here is your download:</p>
      <p><b>${productName}</b></p>
      ${blocks}
      <p>Download it any time here: <a href="${downloadUrl}">${downloadUrl}</a></p>
      <p><b>Install it in MetaTrader 4:</b></p>
      <ol>
        <li>Unzip the package, then copy the indicator file into your MT4 <b>MQL4/Indicators</b> folder.</li>
        <li>Copy the preset files (<b>.set</b>) into your MT4 <b>MQL4/Presets</b> folder. In MT4, attach the indicator to a chart, click <b>Load</b> in the inputs window and pick a preset (Standard is a good start).</li>
      </ol>
      <p>Full steps are in the <b>Installation_Guide.md</b> inside the package. After copying the files, restart MT4 or refresh the Navigator.</p>
      <p style="color:#666;font-size:13px">Copyright (C) 2026 DEUS. All rights reserved. Licensed for your own use only — you may run the indicator on your own charts, but may NOT copy, share, repost, resell or redistribute it, in whole or in part, without DEUS's written permission. One-time purchase, no expiration date. Analytical tools only — they never place trades and are not financial advice.</p>
      <p>— Forex Pulse</p>
    </div>`;
}

async function sendIndicatorEmail({ buyerName, buyerEmail, productName, amountLabel, downloadUrl, packages }) {
  return sendMailWithFallback({
    to: buyerEmail,
    subject: `Forex Pulse — your ${productName} download`,
    html: indicatorEmailHtml({ buyerName, productName, amountLabel, downloadUrl, packages }),
  });
}

// Fully generic alert email for signal-alert subscribers (owner's
// instruction, 2026-12-18): says only that a new signal has been posted
// on Forex Pulse, with a link to the storefront. NEVER names the pair,
// and never includes direction, entry, take profit or stop loss — those
// stay locked until purchase. Same SMTP / not-configured behaviour as
// the buyer emails: the caller must not fail the signal post when email
// is not set up.
const SIGNAL_ALERT_SUBJECT = '4xPulse — new signal alert';
function signalAlertEmailHtml({ signal }) {
  const posted = new Date(signal.created_at).toLocaleString('en-US', { timeZone: 'America/New_York' });
  return `
    <div style="font-family:Arial,sans-serif;color:#111;max-width:560px">
      <h2 style="color:#b8860b">4xPulse — new signal alert</h2>
      <p>A new signal has been posted on 4xPulse (${posted} New York).</p>
      <p>View it here: <a href="${BASE_URL}">${BASE_URL}</a></p>
      <p>Signals post Sunday through Thursday at 5:00 PM New York time and cost $20 each. The direction, entry, take profit and stop loss stay locked until purchase.</p>
      <p style="color:#666;font-size:13px">Trading involves risk. Signals are not guaranteed. This is not financial advice.</p>
      <p style="color:#666;font-size:13px">You signed up for signal alerts on 4xpulse.com. Reply to this email if you no longer want these alerts.</p>
      <p>— 4xPulse</p>
    </div>`;
}

// Nightly database backup email (Build Two, 2026-12-19): the SQLite
// snapshot rides as an attachment to the owner's own recipients only,
// so a copy always exists off the site in his mailbox. The date is in
// the subject. Same not-configured behaviour as every other send here.
async function sendDbBackupEmail({ toEmail, filename, filePath, dateLabel, sizeBytes }) {
  const sizeNote = sizeBytes != null ? ` (${Math.max(1, Math.round(sizeBytes / 1024))} KB)` : '';
  return sendMailWithFallback({
    to: toEmail,
    subject: `4xPulse database backup — ${dateLabel}`,
    html: `
    <div style="font-family:Arial,sans-serif;color:#111;max-width:560px">
      <h2 style="color:#b8860b">4xPulse — nightly database backup</h2>
      <p>The nightly snapshot of the 4xPulse database is attached: <b>${filename}</b>${sizeNote}.</p>
      <p>Keep this email — it is the off-site copy. A rotation of the last 7 snapshots is also kept on the site disk.</p>
      <p>— 4xPulse</p>
    </div>`,
    attachments: [{ filename, path: filePath }],
  });
}

// Self-watch emails (Build Three, 2026-12-19): sent to the owner
// recipients only, once per state transition — a check newly failing,
// or everything back to normal. Owner-operational only; no customer
// data, no signal details.
async function sendWatchAlertEmail({ toEmail, failures, atLabel }) {
  const lines = failures.map((f) => `<li><b>${f.label}:</b> ${f.detail}</li>`).join('');
  return sendMailWithFallback({
    to: toEmail,
    subject: '4xPulse store watch — problem detected',
    html: `
    <div style="font-family:Arial,sans-serif;color:#111;max-width:560px">
      <h2 style="color:#b8860b">4xPulse — store watch</h2>
      <p>The automatic store watch found a problem at ${atLabel} (New York):</p>
      <ul>${lines}</ul>
      <p>You will get one more email when it is back to normal — no repeat warnings while it stays down.</p>
      <p>— 4xPulse</p>
    </div>`,
  });
}

async function sendWatchRecoveryEmail({ toEmail, recovered, atLabel }) {
  const lines = recovered.map((f) => `<li><b>${f.label}</b> is working again.</li>`).join('');
  return sendMailWithFallback({
    to: toEmail,
    subject: '4xPulse store watch — back to normal',
    html: `
    <div style="font-family:Arial,sans-serif;color:#111;max-width:560px">
      <h2 style="color:#b8860b">4xPulse — store watch</h2>
      <p>Back to normal at ${atLabel} (New York):</p>
      <ul>${lines}</ul>
      <p>— 4xPulse</p>
    </div>`,
  });
}

// Monday weekly digest (Build Five, 2026-12-19): owner recipients
// only; subject/text/html are built by src/weekly-digest.js.
async function sendWeeklyDigestEmail({ toEmail, subject, text, html }) {
  return sendMailWithFallback({ to: toEmail, subject, text, html });
}

async function sendSignalAlertEmail({ toEmail, signal }) {
  return sendMailWithFallback({
    to: toEmail,
    subject: SIGNAL_ALERT_SUBJECT,
    html: signalAlertEmailHtml({ signal }),
  });
}

// Closing email: sent only to a paid buyer of exactly this signal, when
// the owner closes it by hand (won, lost or closed). It carries the
// buyer's own unlocked levels — all three targets for a Five Nine Entry
// signal, the one take profit for a legacy signal — and never goes to
// anyone who did not pay for this signal. Same SMTP behaviour as the
// other buyer emails: not configured returns cleanly so the caller can
// keep the email pending in the Owner area instead of claiming it sent.
function closingEmailHtml({ buyerName, signal, result }) {
  const dir = signal.direction === 'BUY' ? 'BUY signal' : 'SELL signal';
  const word = result === 'won' ? 'Won' : result === 'lost' ? 'Lost' : 'Closed';
  const closed = signal.closed_at
    ? new Date(signal.closed_at).toLocaleString('en-US', { timeZone: 'America/New_York' }) : '';
  return `
    <div style="font-family:Arial,sans-serif;color:#111;max-width:560px">
      <h2 style="color:#b8860b">Forex Pulse — your ${esc(signal.pair)} signal is ${word.toLowerCase()}</h2>
      <p>Hi ${esc(buyerName)},</p>
      <p>The signal you purchased has been closed by Forex Pulse. Here is the result:</p>
      <table cellpadding="6" cellspacing="0" border="1" style="border-collapse:collapse">
        <tr><td><b>Pair</b></td><td>${esc(signal.pair)}</td></tr>
        <tr><td><b>Result</b></td><td>${word}</td></tr>
        <tr><td><b>Direction</b></td><td>${dir}</td></tr>
        <tr><td><b>Entry price</b></td><td>${esc(signal.entry)}</td></tr>
        <tr><td><b>Stop loss</b></td><td>${esc(signal.stop_loss)}</td></tr>
        ${targetRowsHtml(signal)}
        <tr><td><b>Closed</b></td><td>${esc(closed)} (New York)</td></tr>
      </table>
      <p style="color:#666;font-size:13px">Trading involves risk. Signals are not guaranteed, and past results never promise future ones. This is not financial advice.</p>
      <p>— Forex Pulse</p>
    </div>`;
}

async function sendClosingEmail({ buyerName, buyerEmail, signal, result }) {
  const word = result === 'won' ? 'won' : result === 'lost' ? 'lost' : 'closed';
  return sendMailWithFallback({
    to: buyerEmail,
    subject: `Forex Pulse — your ${signal.pair} signal is ${word}`,
    html: closingEmailHtml({ buyerName, signal, result }),
  });
}

// Generic TP3 close recommendation. Deliberately pair-only apart from
// the buyer's own name: no direction, levels, trigger price/time,
// indicator, settings or strategy explanation.
function tp3RecommendationEmailHtml({ buyerName, signal }) {
  return `
    <div style="font-family:Arial,sans-serif;color:#111;max-width:560px">
      <h2 style="color:#b8860b">Forex Pulse — signal completed</h2>
      <p>Hi ${esc(buyerName)},</p>
      <p><b>${esc(signal.pair)} — signal completed. Close recommendation for any remaining position.</b></p>
      <p>Please check your own account and manage your position promptly. Forex Pulse does not place or close trades for you.</p>
      <p style="color:#666;font-size:13px">Trading involves risk. Signals are not guaranteed, and past results never promise future ones. This is not financial advice.</p>
      <p>— Forex Pulse</p>
    </div>`;
}

async function sendTp3RecommendationEmail({ buyerName, buyerEmail, signal }) {
  return sendMailWithFallback({
    to: buyerEmail,
    subject: `Forex Pulse — ${signal.pair} signal completed`,
    html: tp3RecommendationEmailHtml({ buyerName, signal }),
  });
}

// Private Owner copy of a released TP3 close recommendation — Owner
// email only, never a public Telegram/Discord post. Recipients:
// OWNER_EMAIL, one or more plain addresses separated by commas (each
// validated, lowercased and deduped case-insensitively; an invalid entry
// is dropped, never guessed). Only when OWNER_EMAIL is absent does the
// address extracted from SMTP_FROM ("Forex Pulse <address>" or a plain
// address) stand in. SMTP_USER is deliberately never used: with many
// providers it is a username, not a mailbox. No address is hardcoded;
// with no recipient the caller keeps the Owner email pending and visible
// in the Owner area.
function validEmailAddress(value) {
  const v = String(value == null ? '' : value).trim().toLowerCase();
  return /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/.test(v) ? v : null;
}

function ownerEmailRecipients(env = process.env) {
  if (String(env.OWNER_EMAIL || '').trim()) {
    const out = [];
    for (const part of String(env.OWNER_EMAIL).split(',')) {
      const address = validEmailAddress(part);
      if (address && !out.includes(address)) out.push(address);
    }
    return out;
  }
  const from = String(env.SMTP_FROM || '').trim();
  const angled = from.match(/<([^<>]+)>/);
  const fallback = validEmailAddress(angled ? angled[1] : from);
  return fallback ? [fallback] : [];
}

// Owner-only, so the release reason may be named plainly — but still no
// levels, trigger price/time, buyer addresses or secrets: pair, signal
// id, status/reason and buyer-email counts are enough.
function tp3RecommendationOwnerEmailHtml({ signal, recommendation, buyerCounts }) {
  const reason = {
    tp2_floor: 'TP2 floor',
    next_cycle: 'next D1 posting cycle',
    no_replacement: 'no same-pair replacement',
    manual_emergency: 'emergency manual release',
  }[recommendation.release_reason] || 'released';
  const counts = buyerCounts || { total: 0, sent: 0, pending: 0, failed: 0 };
  const buyers = counts.total
    ? `${counts.total} paid buyer email${counts.total === 1 ? '' : 's'}: ${counts.sent} sent, ${counts.pending} pending, ${counts.failed} failed.`
    : 'No paid buyers for this signal, so no buyer email was sent.';
  return `
    <div style="font-family:Arial,sans-serif;color:#111;max-width:560px">
      <h2 style="color:#b8860b">Forex Pulse Owner — TP3 close recommendation released</h2>
      <p><b>${esc(signal.pair)} (signal #${esc(signal.id)})</b> — the TP3 close recommendation has been released (${esc(reason)}).</p>
      <p>${esc(buyers)}</p>
      <p>This recommendation did not close the signal and did not mark it won or lost — only you do that, in the Owner area.</p>
      <p style="color:#666;font-size:13px">Private Owner email only. This was not posted to the public Telegram or Discord.</p>
      <p>— Forex Pulse</p>
    </div>`;
}

// One recipient per call, so each configured Owner address keeps its own
// recorded result and one failure can never block or resend the other.
async function sendTp3RecommendationOwnerEmail({ to, signal, recommendation, buyerCounts }) {
  if (!smtpRoutes().length) return { sent: false, reason: 'not_configured', error: 'email not configured' };
  if (!validEmailAddress(to)) return { sent: false, reason: 'not_configured', error: 'owner email not configured' };
  return sendMailWithFallback({
    to,
    subject: `Forex Pulse Owner — ${signal.pair} TP3 close recommendation released`,
    html: tp3RecommendationOwnerEmailHtml({ signal, recommendation, buyerCounts }),
  });
}

// Private Owner email for a Five Nine price hit — the first time the
// live price touches TP1, TP2 or the stop loss of an open published
// Five Nine Entry signal (recorded by src/prices.js; sent and recorded
// per recipient by src/level-hit-email.js). Same recipients as the TP3
// Owner email (ownerEmailRecipients above). Owner-only: never to a
// buyer, never posted to the public Telegram or Discord. A hit never
// closes the signal and never marks it won or lost — this email only
// tells the owner the level was touched, with the hit time in New York.
const LEVEL_HIT_LABEL = { tp1: 'Take profit 1 (TP1)', tp2: 'Take profit 2 (TP2)', sl: 'Stop loss' };
const LEVEL_HIT_SHORT = { tp1: 'TP1', tp2: 'TP2', sl: 'Stop loss' };
function levelHitPrice(signal, level) {
  return level === 'tp1' ? signal.tp1 : level === 'tp2' ? signal.tp2 : signal.stop_loss;
}
function levelHitAt(signal, level) {
  return level === 'tp1' ? signal.tp1_hit_at : level === 'tp2' ? signal.tp2_hit_at : signal.sl_hit_at;
}
function levelHitOwnerEmailHtml({ signal, level }) {
  const hitAt = levelHitAt(signal, level);
  const when = hitAt ? new Date(hitAt).toLocaleString('en-US', { timeZone: 'America/New_York' }) : '';
  return `
    <div style="font-family:Arial,sans-serif;color:#111;max-width:560px">
      <h2 style="color:#b8860b">Forex Pulse Owner — ${esc(LEVEL_HIT_SHORT[level] || level)} hit</h2>
      <p><b>${esc(signal.pair)} (signal #${esc(signal.id)})</b> — ${esc(signal.direction)}</p>
      <table cellpadding="6" cellspacing="0" border="1" style="border-collapse:collapse">
        <tr><td><b>Pair</b></td><td>${esc(signal.pair)}</td></tr>
        <tr><td><b>Direction</b></td><td>${esc(signal.direction)}</td></tr>
        <tr><td><b>Level hit</b></td><td>${esc(LEVEL_HIT_LABEL[level] || level)}</td></tr>
        <tr><td><b>Level price</b></td><td>${esc(levelHitPrice(signal, level))}</td></tr>
        <tr><td><b>Entry price</b></td><td>${esc(signal.entry)}</td></tr>
        <tr><td><b>Hit time</b></td><td>${esc(when)} (New York)</td></tr>
      </table>
      <p>This is tracking only: the hit did not close the signal and did not mark it won or lost — only you do that, in the Owner area.</p>
      <p style="color:#666;font-size:13px">Private Owner email only. This was not posted to the public Telegram or Discord, and no buyer was emailed.</p>
      <p>— Forex Pulse</p>
    </div>`;
}

// One recipient per call, so each configured Owner address keeps its own
// recorded result and one failure can never block or resend the other.
async function sendLevelHitOwnerEmail({ to, signal, level }) {
  if (!smtpRoutes().length) return { sent: false, reason: 'not_configured', error: 'email not configured' };
  if (!validEmailAddress(to)) return { sent: false, reason: 'not_configured', error: 'owner email not configured' };
  return sendMailWithFallback({
    to,
    subject: `Forex Pulse Owner — ${signal.pair} ${LEVEL_HIT_SHORT[level] || level} hit`,
    html: levelHitOwnerEmailHtml({ signal, level }),
  });
}

module.exports = { sendTp3RecommendationEmail, tp3RecommendationEmailHtml, sendTp3RecommendationOwnerEmail, tp3RecommendationOwnerEmailHtml, ownerEmailRecipients, sendLevelHitOwnerEmail, levelHitOwnerEmailHtml, LEVEL_HIT_LABEL, LEVEL_HIT_SHORT, levelHitPrice, levelHitAt, sendUnlockEmail, sendIndicatorEmail, sendSubscriptionWelcomeEmail, subscriptionWelcomeEmailHtml, sendSignalAlertEmail, signalAlertEmailHtml, SIGNAL_ALERT_SUBJECT, sendDbBackupEmail,
  sendWatchAlertEmail, sendWatchRecoveryEmail, sendWeeklyDigestEmail, sendTutorialEmail, sendClosingEmail, indicatorEmailHtml, signalEmailHtml, closingEmailHtml,
  // Email counts as configured when EITHER route is set: with only the
  // fallback configured, sends still go out (via the fallback). The
  // fallback predicate exists separately so Store health can show the
  // fallback route's own line.
  smtpConfigured: () => smtpRoutes().length > 0,
  smtpFallbackConfigured: () => !!fallbackSmtpConfig() };

// Beginner tutorial by email: the full 9-lesson tutorial, written out
// (lesson bodies only — the spoken "type lesson 2" pointers are left
// out). Same SMTP / not-configured behaviour as the buyer emails: the
// caller must not fail when email is not set up — it returns
// { sent: false, reason: 'not_configured' } so the lead is still saved
// for the owner to send manually. Educational only, not financial
// advice; never includes signal direction, entry, take profit or stop
// loss.
function tutorialEmailHtml() {
  const lessons = agent.TUTORIAL_LESSONS.map((l) => `<h3>Lesson ${l.n} — ${l.title}</h3><p>${l.body}</p>`).join('');
  return `
    <div style="font-family:Arial,sans-serif;color:#111;max-width:560px">
      <h2 style="color:#b8860b">Forex Pulse — your free beginner forex tutorial</h2>
      <p>Here is the full beginner tutorial — 9 short lessons. You can also hear it spoken aloud by the Forex Pulse assistant on <a href="${BASE_URL}">${BASE_URL}</a>: tap "Start the spoken tutorial" in the Learn Forex section.</p>
      ${lessons}
      <p style="color:#666;font-size:13px">Trading involves risk. This tutorial is education only and is not financial advice. No signal, indicator or system can guarantee a profit, and past results never promise future ones. Only trade money you can afford to lose.</p>
      <p style="color:#666;font-size:13px">You asked for this tutorial on 4xpulse.com. Reply to this email if you no longer want messages from Forex Pulse.</p>
      <p>— Forex Pulse</p>
    </div>`;
}

async function sendTutorialEmail({ toEmail }) {
  return sendMailWithFallback({
    to: toEmail,
    subject: 'Forex Pulse — your free beginner forex tutorial',
    html: tutorialEmailHtml(),
  });
}
