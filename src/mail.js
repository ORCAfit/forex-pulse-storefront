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

// The setup levels block shared by the buyer unlock email and the
// detailed Owner email (owner's instruction, 2026-12-31): yesterday's
// D1 open / high / low / close, shown only when the signal carries all
// four (Entry v1.18 drafts). Same wording as the buyer setup box on the
// website.
function prevLevelsEmailBlock(signal) {
  const hasPrev = [signal.prev_open, signal.prev_high, signal.prev_low, signal.prev_close]
    .every((v) => v !== null && v !== undefined && Number(v) > 0);
  if (!hasPrev) return '';
  return `
      <h3 style="color:#b8860b">The setup behind this signal</h3>
      <p style="color:#666;font-size:13px">From yesterday's daily bar (D1)</p>
      <table cellpadding="6" cellspacing="0" border="1" style="border-collapse:collapse">
        <tr><td><b>Open</b></td><td>${esc(signal.prev_open)}</td></tr>
        <tr><td><b>High</b></td><td>${esc(signal.prev_high)}</td></tr>
        <tr><td><b>Low</b></td><td>${esc(signal.prev_low)}</td></tr>
        <tr><td><b>Close</b></td><td>${esc(signal.prev_close)}</td></tr>
      </table>`;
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
      ${prevLevelsEmailBlock(signal)}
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
// first-$20-signal rule), the Bridge package download link (included
// with the membership, owner order 2026-12-28), and the manage/cancel
// link (Stripe's hosted customer portal, through this site's
// redirect), and the affiliate welcome letter with the member's own
// referral link (owner order 2027-01-01). Same SMTP behaviour as
// every other send here.
function subscriptionWelcomeEmailHtml({ subscriberLink, calculatorUrl, manageUrl, bridgeUrl, boardUrl, referralUrl }) {
  const bonus = calculatorUrl ? `
      <h3 style="color:#b8860b">Your free bonus: Forex Pulse Profit Calculator (a $49 value)</h3>
      <p>Your subscription includes the Forex Pulse Profit Calculator free — a $49 value, the same bonus a first $20 signal purchase earns. Download it here: <a href="${calculatorUrl}">${calculatorUrl}</a></p>
      <p style="color:#666;font-size:13px">The calculator is a demonstration projection tool — it shows what compounding could look like at the inputs you choose. It is not a promise of results.</p>` : '';
  const bridge = bridgeUrl ? `
      <h3 style="color:#b8860b">Included with your membership: the 4xPulse MT4 Bridge</h3>
      <p>The 4xPulse MT4 Bridge is free with your subscription while it is active. Download the package here: <a href="${bridgeUrl}">${bridgeUrl}</a></p>
      <p>Your robot is built for your own MT4 accounts. On your Bridge page, enter your MT4 account numbers — up to three. Your robot is built for those accounts and emailed to you. It runs while your membership runs.</p>` : '';
  // Stealth Mode block (owner order 2026-12-28): rides under the
  // Bridge block — the member token is minted on the same Bridge
  // download page the block above links to.
  const bridgeStealth = bridgeUrl ? `
      <h3 style="color:#b8860b">Included with your membership: Stealth Mode</h3>
      <p>Your membership includes Stealth Mode, free while your membership runs. With it on, your stop loss and take-profit levels are never sent to your broker — the robot holds them on your machine and closes the trade itself when the price reaches them. It starts off; turn it on whenever you want it.</p>
      <p>Get your token on your Bridge download page: enter your MT4 account number and your Stealth token is created there. Paste it into the robot's Stealth Token setting and turn Stealth Mode on. A new token is created for each membership month.</p>
      <p>The warning: while Stealth Mode is on, your stop lives in the robot, not at the broker. If your MT4 or your computer is off when the price reaches your stop, nothing closes the trade. Keep MT4 running while a stealth trade is open.</p>` : '';
  // Forex 5 PM Rule board block (owner order 2026-12-29): rides
  // under the Bridge blocks — the board lives under the same member
  // token, at /bridge/<token>/board.
  const board = boardUrl ? `
      <h3 style="color:#b8860b">Included with your membership: the Forex 5 PM Rule board</h3>
      <p>Every session day, work your board before the 6 PM signals post: read each of the 16 family members — its key levels, its setup, its direction — and check it off. No signal is called until all 16 family members are read. Your board is here: <a href="${boardUrl}">${boardUrl}</a></p>
      <p>Your board saves to your membership, so it opens with your entries on any device.</p>` : '';
  // Affiliate welcome letter (owner order 2027-01-01): every new
  // subscriber is also a new affiliate, so the letter rides in this
  // welcome email under its own heading, with the member's own
  // referral link filled in. Owner-approved text — do not reword.
  const affiliate = referralUrl ? `
      <h3 style="color:#b8860b">Welcome to the 4xPulse Affiliate Program</h3>
      <p>Welcome aboard — as a 4xPulse Monthly Subscription member, you're now part of our affiliate program, and you can earn free months.</p>
      <p>Here's how it works:</p>
      <p>1. Share your personal referral link: <a href="${esc(referralUrl)}">${esc(referralUrl)}</a></p>
      <p>2. When someone subscribes through your link and their first payment clears, we add one free month to your membership — automatically. There's nothing to claim and no form to fill in.</p>
      <p>3. There's no limit. Every paid subscriber you bring in earns you another free month, and the free months stack.</p>
      <p>You'll know the moment it happens — we email you each time a free month lands, with your new membership end date. You can also watch your referrals and free months anytime on your member page.</p>
      <p>One caution: your referral link is safe to share — it unlocks nothing. Your personal subscriber link is different. Keep that one private.</p>
      <p>Thank you for spreading the word.</p>
      <p>— Forex Pulse</p>` : '';
  return `
    <div style="font-family:Arial,sans-serif;color:#111;max-width:560px">
      <h2 style="color:#b8860b">Forex Pulse — your subscription is active</h2>
      <p>Welcome to the 4xPulse Monthly Subscription — $199 a month. Every D1 signal is now unlocked for you while your subscription is active.</p>
      <p>Signals post Sunday–Thursday at 6 PM New York time and each new one is emailed to you unlocked — no $20 per signal, no checkout each day.</p>
      <p><b>Your personal subscriber link</b> (keep it private — anyone with it sees your unlocked signals):<br><a href="${subscriberLink}">${subscriberLink}</a><br>Open it once and this device will show every signal unlocked while your subscription is active.</p>
      ${bonus}
      ${bridge}
      ${bridgeStealth}
      ${board}
      ${affiliate}
      <p>Manage or cancel your subscription any time here: <a href="${manageUrl}">${manageUrl}</a></p>
      <p style="color:#666;font-size:13px">Renews monthly. Cancel anytime — your access runs to the end of the month you've paid for. Trading forex carries risk.</p>
      <p>— Forex Pulse</p>
    </div>`;
}

async function sendSubscriptionWelcomeEmail({ buyerEmail, subscriberLink, calculatorUrl, manageUrl, bridgeUrl, boardUrl, referralUrl }) {
  return sendMailWithFallback({
    to: buyerEmail,
    subject: 'Forex Pulse — your 4xPulse Monthly Subscription is active',
    html: subscriptionWelcomeEmailHtml({ subscriberLink, calculatorUrl, manageUrl, bridgeUrl, boardUrl, referralUrl }),
  });
}

// Buyer email for a paid indicator order: durable download link(s) for the
// zip package(s). Same SMTP / not-configured behaviour as signals.
// `packages` is [{ productId, filename, items }] from
// indicators.packageContents() — one entry per zip the order delivers.
function indicatorEmailHtml({ buyerName, productName, amountLabel, downloadUrl, packages, bridgeStealth, bridgeRobot }) {
  const blocks = packages.map((pkg) => {
    const items = pkg.items.map((it) => `<li>${it}</li>`).join('');
    return `<p><b>${pkg.filename}</b></p><ul>${items}</ul>`;
  }).join('');
  // Stealth Mode offer block (owner-approved copy, 2026-12-28): only
  // on the Bridge package email (the caller sets bridgeStealth for a
  // bridge order). The token itself is minted on the buyer's Bridge
  // download page after the $99 add-on payment — never in an email.
  const stealth = bridgeStealth ? `
      <h3 style="color:#b8860b">Add Stealth Mode to your Bridge — $99, one time</h3>
      <p>With Stealth Mode on, your stop loss and your take-profit levels are never sent to your broker. Your robot keeps the levels on your own machine and closes the trade itself when the price reaches them. Your broker sees the trade — it never sees where your stop or your targets sit.</p>
      <p>One warning, plainly: while Stealth Mode is on, your stop lives in the robot, not at the broker. If your MT4 or your computer is off when the price reaches your stop, nothing closes the trade. Keep your MT4 running while a stealth trade is open.</p>
      <p>After your $99 payment, go to your Bridge download page and enter your MT4 account number — your Stealth token is created there on the spot. Paste it into the robot's Stealth Token setting and turn Stealth Mode on.</p>` : '';
  // Personal robot block (owner-approved copy, 2026-12-28): Bridge
  // orders only. The buyer enters their MT4 account numbers on their
  // download page; the robot is compiled for those accounts by the
  // auto-compile worker and emailed — nobody replies with numbers
  // any more.
  const robot = bridgeRobot ? `
      <h3 style="color:#b8860b">Your personal robot</h3>
      <p>Your robot is built for your own MT4 accounts. Go to your download page and enter your MT4 account numbers — up to three. Your robot is built for those accounts and emailed to you.</p>` : '';
  return `
    <div style="font-family:Arial,sans-serif;color:#111;max-width:560px">
      <h2 style="color:#b8860b">Forex Pulse — your indicator download</h2>
      <p>Hi ${buyerName},</p>
      <p>Your ${amountLabel} payment was received. Here is your download:</p>
      <p><b>${productName}</b></p>
      ${blocks}
      <p>Download it any time here: <a href="${downloadUrl}">${downloadUrl}</a></p>
      ${robot}
      ${stealth}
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

async function sendIndicatorEmail({ buyerName, buyerEmail, productName, amountLabel, downloadUrl, packages, bridgeStealth, bridgeRobot }) {
  return sendMailWithFallback({
    to: buyerEmail,
    subject: `Forex Pulse — your ${productName} download`,
    html: indicatorEmailHtml({ buyerName, productName, amountLabel, downloadUrl, packages, bridgeStealth, bridgeRobot }),
  });
}

// Personal robot delivery email (auto-compile delivery, 2026-12-28):
// the compiled Executor .ex4 rides as an attachment — it is never
// hosted and never linked. Sent by src/robot-builds.js the moment the
// compile worker posts a finished build; the file the attachment is
// read from is deleted by the caller right after this send returns.
// Same SMTP behaviour as every other send here.
function robotEmailHtml({ buyerName, kind }) {
  const memberLine = kind === 'member'
    ? '<p>Your robot runs while your membership runs. When you renew, enter your account numbers on your Bridge page again and a fresh robot is built and emailed to you.</p>' : '';
  return `
    <div style="font-family:Arial,sans-serif;color:#111;max-width:560px">
      <h2 style="color:#b8860b">Forex Pulse — your 4xPulse MT4 Bridge robot</h2>
      <p>Hi ${esc(buyerName || 'there')},</p>
      <p>Your personal Bridge robot is built for your own MT4 account numbers and attached to this email: <b>4xPulse_Signal_Executor.ex4</b>. It runs only on the accounts you entered — keep the file private.</p>
      <p><b>Install it in MetaTrader 4:</b></p>
      <ol>
        <li>Save the attached file, <b>4xPulse_Signal_Executor.ex4</b>.</li>
        <li>In MT4, open <b>File → Open Data Folder</b>, then open the <b>MQL4</b> folder and the <b>Experts</b> folder inside it — put the file in <b>MQL4\\Experts</b>.</li>
        <li>Restart MT4 (or right-click <b>Expert Advisors</b> in the Navigator and choose Refresh), then drag the robot onto ONE chart and allow live trading.</li>
      </ol>
      ${memberLine}
      <p style="color:#666;font-size:13px">Copyright (C) 2026 DEUS. All rights reserved. Licensed for your own use only — you may run the robot on your own MT4 accounts, but may NOT copy, share, repost, resell or redistribute it, in whole or in part, without DEUS's written permission.</p>
      <p>— Forex Pulse</p>
    </div>`;
}

async function sendRobotEmail({ buyerName, buyerEmail, kind, filePath }) {
  return sendMailWithFallback({
    to: buyerEmail,
    subject: 'Forex Pulse — your 4xPulse MT4 Bridge robot',
    html: robotEmailHtml({ buyerName, kind }),
    attachments: [{ filename: '4xPulse_Signal_Executor.ex4', path: filePath }],
  });
}

// Private Owner email for a failed robot build (auto-compile
// delivery, 2026-12-28): the compile worker reported a failure, or
// the delivery email itself could not be sent. The customer is NEVER
// emailed about a failed build — this notice is the whole point of
// the failure path. Account numbers are masked to the last four
// digits, like the Owner page.
function maskAccountNumber(account) {
  const s = String(account == null ? '' : account);
  return s.length > 4 ? `••••${s.slice(-4)}` : '••••';
}

function robotBuildFailedOwnerEmailHtml({ job, reason }) {
  const accounts = (job.accounts || []).map(maskAccountNumber).join(', ');
  return `
    <div style="font-family:Arial,sans-serif;color:#111;max-width:560px">
      <h2 style="color:#b8860b">Forex Pulse Owner — robot build FAILED</h2>
      <p>Robot build job <b>#${esc(job.id)}</b> (${esc(job.kind === 'member' ? 'Member' : 'Purchase')}) for <b>${esc(job.email)}</b> failed.</p>
      <p><b>Reason:</b> ${esc(reason || 'Build failed.')}</p>
      <p>Accounts on the job: ${esc(accounts || '—')} (masked — the full numbers are on the job record).</p>
      <p>The customer has NOT been emailed anything. The job shows as FAILED in the Robot builds section of the Owner page. Fix the cause, then have the customer re-enter their account numbers on their download page — that queues a fresh build.</p>
      <p style="color:#666;font-size:13px">Private Owner email only.</p>
      <p>— Forex Pulse</p>
    </div>`;
}

// One recipient per call, like the other Owner emails.
async function sendRobotBuildFailedOwnerEmail({ to, job, reason }) {
  if (!smtpRoutes().length) return { sent: false, reason: 'not_configured', error: 'email not configured' };
  if (!validEmailAddress(to)) return { sent: false, reason: 'not_configured', error: 'owner email not configured' };
  return sendMailWithFallback({
    to,
    subject: `Forex Pulse Owner — robot build #${job.id} FAILED`,
    html: robotBuildFailedOwnerEmailHtml({ job, reason }),
  });
}

// Buyer email for a paid course order (owner-approved package,
// 2026-12-23): durable download link for the course download page,
// which serves the two package files (course app HTML + course book
// PDF). Same SMTP / not-configured behaviour as the indicator email.
// `packages` is [{ key, filename, items }] from
// course.packageContents(). Education only — no signals, no levels,
// no promise of results, and nothing about any other product's method.
function courseEmailHtml({ buyerName, productName, amountLabel, downloadUrl, packages }) {
  const blocks = packages.map((pkg) => {
    const items = pkg.items.map((it) => `<li>${it}</li>`).join('');
    return `<p><b>${pkg.filename}</b></p><ul>${items}</ul>`;
  }).join('');
  return `
    <div style="font-family:Arial,sans-serif;color:#111;max-width:560px">
      <h2 style="color:#b8860b">Forex Pulse — your course download</h2>
      <p>Hi ${buyerName},</p>
      <p>Your ${amountLabel} payment was received. Here is your course:</p>
      <p><b>${productName}</b></p>
      ${blocks}
      <p>Download both files any time here: <a href="${downloadUrl}">${downloadUrl}</a></p>
      <p><b>How to use it:</b></p>
      <ol>
        <li>Download the course app file and open it in any web browser — it works offline, and your lesson check-offs save on your device.</li>
        <li>Open the course book PDF to read the same ten lessons in print, or print it and work through it on paper.</li>
        <li>Work one lesson at a time, in order, and check each lesson off in the app as you finish it.</li>
      </ol>
      <p style="color:#666;font-size:13px">Education only. This course teaches a method; it does not include live signals. Trading forex carries risk, and results are not guaranteed. This is not financial advice.</p>
      <p style="color:#666;font-size:13px">Copyright (C) 2026 DEUS. All rights reserved. Licensed for your own use only — you may NOT copy, share, repost, resell or redistribute the course, in whole or in part, without DEUS's written permission. One-time purchase, no expiration date.</p>
      <p>— Forex Pulse</p>
    </div>`;
}

async function sendCourseEmail({ buyerName, buyerEmail, productName, amountLabel, downloadUrl, packages }) {
  return sendMailWithFallback({
    to: buyerEmail,
    subject: `Forex Pulse — your ${productName} download`,
    html: courseEmailHtml({ buyerName, productName, amountLabel, downloadUrl, packages }),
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
      <p>Signals post Sunday through Thursday at 6:00 PM New York time and cost $20 each. The direction, entry, take profit and stop loss stay locked until purchase.</p>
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

// Detailed Owner email for a newly posted signal (owner's instruction,
// 2026-12-31, replacing the identical generic owner copy of 2026-12-18):
// the owner alone receives the full signal — pair, direction, entry,
// targets, stop loss, and, when the signal carries them (Entry v1.18
// drafts), yesterday's D1 open / high / low / close, the same levels the
// buyer setup box shows. Owner-only: this email is never sent to
// customers or alert subscribers; their alert stays generic.
function ownerSignalPostedEmailHtml({ signal }) {
  const dir = signal.direction === 'BUY' ? 'BUY signal' : 'SELL signal';
  const posted = new Date(signal.created_at).toLocaleString('en-US', { timeZone: 'America/New_York' });
  const prevBlock = prevLevelsEmailBlock(signal);
  return `
    <div style="font-family:Arial,sans-serif;color:#111;max-width:560px">
      <h2 style="color:#b8860b">Forex Pulse Owner — new signal posted</h2>
      <table cellpadding="6" cellspacing="0" border="1" style="border-collapse:collapse">
        <tr><td><b>Pair</b></td><td>${esc(signal.pair)}</td></tr>
        <tr><td><b>Direction</b></td><td>${dir}</td></tr>
        <tr><td><b>Entry price</b></td><td>${esc(signal.entry)}</td></tr>
        ${targetRowsHtml(signal)}
        <tr><td><b>Stop loss</b></td><td>${esc(signal.stop_loss)}</td></tr>
        <tr><td><b>Posted</b></td><td>${posted} (New York)</td></tr>
      </table>
      ${prevBlock}
      <p style="color:#666;font-size:13px">Private Owner email only. This detailed copy is not sent to customers or alert subscribers.</p>
      <p>— Forex Pulse</p>
    </div>`;
}

async function sendOwnerSignalPostedEmail({ to, signal }) {
  if (!smtpRoutes().length) return { sent: false, reason: 'not_configured', error: 'email not configured' };
  if (!validEmailAddress(to)) return { sent: false, reason: 'not_configured', error: 'owner email not configured' };
  return sendMailWithFallback({
    to,
    subject: `Forex Pulse Owner — ${signal.pair} ${signal.direction} posted`,
    html: ownerSignalPostedEmailHtml({ signal }),
  });
}

// No customer email exists for a signal's result or its TP3 flip
// (owner order, 2026-12-21): a manual close sends nothing to buyers,
// and a TP3 release sends nothing to buyers or subscribers — any such
// email would tell them the pair flipped or finished, and a customer
// could ride the reversal without paying for the next signal. Results
// are public in the website's Performance Log; that is where customers
// see them. The only TP3 email is the private Owner copy below.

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
// id and status/reason are enough. Since 2026-12-21 a release sends no
// customer notification at all, so there are no buyer-email counts to
// report — the mail says so plainly instead.
function tp3RecommendationOwnerEmailHtml({ signal, recommendation }) {
  const reason = {
    tp2_floor: 'TP2 floor',
    next_cycle: 'next D1 posting cycle',
    no_replacement: 'no same-pair replacement',
    manual_emergency: 'emergency manual release',
  }[recommendation.release_reason] || 'released';
  return `
    <div style="font-family:Arial,sans-serif;color:#111;max-width:560px">
      <h2 style="color:#b8860b">Forex Pulse Owner — TP3 close recommendation released</h2>
      <p><b>${esc(signal.pair)} (signal #${esc(signal.id)})</b> — the TP3 close recommendation has been released (${esc(reason)}).</p>
      <p>The release has been recorded. No customer notification is sent — buyers and subscribers hear nothing about a signal's TP3 or flip; results appear in the Performance Log on the website.</p>
      <p>This recommendation did not close the signal and did not mark it won or lost — only you do that, in the Owner area.</p>
      <p style="color:#666;font-size:13px">Private Owner email only. This was not posted to the public Telegram or Discord.</p>
      <p>— Forex Pulse</p>
    </div>`;
}

// One recipient per call, so each configured Owner address keeps its own
// recorded result and one failure can never block or resend the other.
async function sendTp3RecommendationOwnerEmail({ to, signal, recommendation }) {
  if (!smtpRoutes().length) return { sent: false, reason: 'not_configured', error: 'email not configured' };
  if (!validEmailAddress(to)) return { sent: false, reason: 'not_configured', error: 'owner email not configured' };
  return sendMailWithFallback({
    to,
    subject: `Forex Pulse Owner — ${signal.pair} TP3 close recommendation released`,
    html: tp3RecommendationOwnerEmailHtml({ signal, recommendation }),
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

// Affiliate referral emails (owner order 2027-01-01): when a member
// earns a free month because a new paid subscriber joined through
// their referral link, the member is emailed the news with their new
// membership end date, and a confirmation copy of the payout goes to
// the owner's mailbox (admin@4xpulse.com — the caller passes it; no
// address is hardcoded here). Neither email carries any signal or
// trading content, and the new subscriber is never emailed about the
// referral. Same SMTP / not-configured behaviour as every send here.
function referralDateLabel(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-US', { timeZone: 'America/New_York', month: 'long', day: 'numeric', year: 'numeric' });
}

function referralRewardEmailHtml({ newPeriodEnd, referralLink, paidReferrals, freeMonths }) {
  const endLabel = referralDateLabel(newPeriodEnd);
  return `
    <div style="font-family:Arial,sans-serif;color:#111;max-width:560px">
      <h2 style="color:#b8860b">Forex Pulse — you earned a free month</h2>
      <p>Good news — a new paid subscriber joined the 4xPulse Monthly Subscription through your referral link.</p>
      <p>We have added <b>one free month</b> to your membership. Your membership now runs through <b>${esc(endLabel)}</b>.</p>
      <p>So far you have brought in <b>${esc(paidReferrals)}</b> paid subscriber${Number(paidReferrals) === 1 ? '' : 's'} and earned <b>${esc(freeMonths)}</b> free month${Number(freeMonths) === 1 ? '' : 's'}. There is no limit — every paid subscriber who joins through your link earns you another free month.</p>
      ${referralLink ? `<p>Your referral link:<br><a href="${esc(referralLink)}">${esc(referralLink)}</a></p>` : ''}
      <p style="color:#666;font-size:13px">Trading forex carries risk.</p>
      <p>— Forex Pulse</p>
    </div>`;
}

async function sendReferralRewardEmail({ to, newPeriodEnd, referralLink, paidReferrals, freeMonths }) {
  return sendMailWithFallback({
    to,
    subject: 'Forex Pulse — you earned a free month',
    html: referralRewardEmailHtml({ newPeriodEnd, referralLink, paidReferrals, freeMonths }),
  });
}

function referralAdminConfirmationEmailHtml({ referrerEmail, referredEmail, newPeriodEnd }) {
  const endLabel = referralDateLabel(newPeriodEnd);
  return `
    <div style="font-family:Arial,sans-serif;color:#111;max-width:560px">
      <h2 style="color:#b8860b">Forex Pulse Owner — referral free month granted</h2>
      <p>A referral reward has been recorded on 4xpulse.com:</p>
      <table cellpadding="6" cellspacing="0" border="1" style="border-collapse:collapse">
        <tr><td><b>Referring member</b></td><td>${esc(referrerEmail)}</td></tr>
        <tr><td><b>New paid subscriber</b></td><td>${esc(referredEmail)}</td></tr>
        <tr><td><b>Reward</b></td><td>One free month</td></tr>
        <tr><td><b>Member's new membership end</b></td><td>${esc(endLabel)}</td></tr>
      </table>
      <p>The full referral record is in the Affiliates section of the Owner page.</p>
      <p style="color:#666;font-size:13px">Private Owner email only — confirmation of a referral payout.</p>
      <p>— Forex Pulse</p>
    </div>`;
}

async function sendReferralAdminConfirmationEmail({ to, referrerEmail, referredEmail, newPeriodEnd }) {
  if (!smtpRoutes().length) return { sent: false, reason: 'not_configured', error: 'email not configured' };
  if (!validEmailAddress(to)) return { sent: false, reason: 'not_configured', error: 'owner email not configured' };
  return sendMailWithFallback({
    to,
    subject: 'Forex Pulse Owner — referral free month granted',
    html: referralAdminConfirmationEmailHtml({ referrerEmail, referredEmail, newPeriodEnd }),
  });
}

module.exports = { sendReferralRewardEmail, referralRewardEmailHtml, sendReferralAdminConfirmationEmail, referralAdminConfirmationEmailHtml, sendOwnerSignalPostedEmail, ownerSignalPostedEmailHtml, sendTp3RecommendationOwnerEmail, tp3RecommendationOwnerEmailHtml, ownerEmailRecipients, sendLevelHitOwnerEmail, levelHitOwnerEmailHtml, LEVEL_HIT_LABEL, LEVEL_HIT_SHORT, levelHitPrice, levelHitAt, sendUnlockEmail, signalEmailHtml, sendIndicatorEmail, sendCourseEmail, courseEmailHtml, sendSubscriptionWelcomeEmail, subscriptionWelcomeEmailHtml, sendSignalAlertEmail, signalAlertEmailHtml, SIGNAL_ALERT_SUBJECT, sendDbBackupEmail,
  sendRobotEmail, robotEmailHtml, sendRobotBuildFailedOwnerEmail, robotBuildFailedOwnerEmailHtml, maskAccountNumber,
  sendWatchAlertEmail, sendWatchRecoveryEmail, sendWeeklyDigestEmail, sendTutorialEmail, indicatorEmailHtml, signalEmailHtml,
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
