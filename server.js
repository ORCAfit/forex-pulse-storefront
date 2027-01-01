'use strict';
/**
 * Forex Pulse — public storefront server.
 *
 * Public: live prices, locked $20 D1 signals, Stripe Checkout, automatic
 * unlock + buyer email. Owner: /owner (passcode from OWNER_PASSCODE env).
 *
 * Required env: STRIPE_SECRET_KEY (for checkout), BASE_URL (public URL,
 * e.g. https://4xpulse.com), OWNER_PASSCODE.
 * Optional env: STRIPE_WEBHOOK_SECRET, SMTP_* (buyer email),
 * DATABASE_PATH, PORT.
 */
const express = require('express');
const crypto = require('crypto');
const path = require('path');
const db = require('./src/db');
const prices = require('./src/prices');
const calendar = require('./src/calendar');
const views = require('./src/views');
const auth = require('./src/auth');
const mail = require('./src/mail');
const indicators = require('./src/indicators');
const stealthToken = require('./src/stealth-token');
const course = require('./src/course');
const agent = require('./src/agent');
const notify = require('./src/notify');
const health = require('./src/health');
const fiveNine = require('./src/five-nine-entry');
const { createSubscriptionService, subscriptionPeriodEndIso } = require('./src/subscriptions');
const subscriptions = createSubscriptionService({ db, mail });
const { createTp3RecommendationService } = require('./src/tp3-recommendation');
const tp3Recommendations = createTp3RecommendationService({ db, mail });
const { createLevelHitEmailService } = require('./src/level-hit-email');
const levelHitEmails = createLevelHitEmailService({ db, mail });
const { createDbBackupService } = require('./src/db-backup');
const DATA_DIR = path.dirname(process.env.DATABASE_PATH || path.join(__dirname, 'data', 'forex-pulse.db'));
const dbBackup = createDbBackupService({ db, mail, dir: path.join(DATA_DIR, 'backups') });
const { createSelfWatchService } = require('./src/self-watch');
const selfWatch = createSelfWatchService({ db, mail, prices, dataDir: DATA_DIR });
const { createWeeklyDigestService } = require('./src/weekly-digest');
const weeklyDigest = createWeeklyDigestService({ db, mail });
const { createRobotBuildService } = require('./src/robot-builds');
const robotBuilds = createRobotBuildService({ db, mail, storageDir: path.join(DATA_DIR, 'robot-builds') });
const pwa = require('./src/pwa');
const challengeWorkbook = require('./src/challenge-workbook');
const xpTools = require('./src/xp-tools');
const mt4Intro = require('./src/mt4-intro');
const cheatSheetImage = require('./src/cheat-sheet-image');
const challengeGuide = require('./src/challenge-guide');

// Fire-and-forget Owner notification for Five Nine price hits that
// evaluateSignals just recorded for the first time: one Owner email
// per level per signal. A failure here must never block the page or
// the price response — the recorded hit and its pending email row
// stay visible in the Owner area with a resend control.
function notifyLevelHits(newHits) {
  for (const hit of newHits || []) {
    levelHitEmails.notifyHit(hit.signalId, hit.level)
      .catch((e) => console.error('Level hit Owner email failed:', e.message));
  }
}

// Every path that posts a new signal announces it the same way: the
// direction-free Telegram / Discord / alert-email notice, plus the
// unlocked delivery email to every active monthly subscriber
// (src/subscriptions.js). Both are fire-and-forget — a failure in
// either can never block posting the signal.
function announceNewSignal(signal) {
  notify.postSignalNotice(signal).catch((e) => console.error('Signal notice failed:', e.message));
  subscriptions.deliverSignalToSubscribers(signal)
    .catch((e) => console.error('Subscriber delivery failed:', e.message));
}

const app = express();
const PORT = Number(process.env.PORT || 3000);
const BASE_URL = (process.env.BASE_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const SIGNAL_PRICE_CENTS = 2000; // $20 per signal, no sales tax collected
const SUBSCRIPTION_PRICE_CENTS = 19900; // $199/month, every D1 signal included

// First-purchase bonus: the Forex Pulse Profit Calculator (.xlsx) is free
// with a buyer's FIRST paid signal order only (a $49 value). The file
// lives in downloads/ next to the indicator zips; it is never served
// from a public URL — only through the token-gated /calculator/:token
// route, which re-checks the first-purchase rule server-side on every
// hit. The bonus link goes everywhere the signal itself is delivered —
// the success page, the unlock page and the unlock email — so the buyer
// gets it automatically the moment the first payment clears, with no
// manual step for the owner and nothing the buyer has to ask for.
const CALCULATOR_FILE = 'Forex_Pulse_Profit_Calculator.xlsx';

let stripe = null;
if (process.env.STRIPE_SECRET_KEY) {
  stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
} else {
  console.warn('WARNING: STRIPE_SECRET_KEY not set — checkout is disabled until it is configured.');
}

// Minimal cookie parsing (no extra dependency).
app.use((req, res, next) => {
  req.cookies = {};
  const header = req.headers.cookie;
  if (header) {
    header.split(';').forEach((part) => {
      const i = part.indexOf('=');
      if (i > 0) req.cookies[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
    });
  }
  next();
});

// Stripe webhook needs the raw body — register before express.json().
app.post('/webhooks/stripe', express.raw({ type: 'application/json' }), async (req, res) => {
  if (!stripe || !process.env.STRIPE_WEBHOOK_SECRET) return res.status(400).send('Webhook not configured');
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], process.env.STRIPE_WEBHOOK_SECRET);
  } catch (e) {
    console.error('Webhook signature verification failed:', e.message);
    return res.status(400).send('Bad signature');
  }
  if (event.type === 'checkout.session.completed') {
    const session = event.data.object;
    // Signal orders, indicator orders and subscriptions share the
    // webhook; metadata.kind (set when the Checkout session is created)
    // tells them apart.
    if (session.metadata && session.metadata.kind === 'indicator') {
      await fulfillIndicatorOrder(session, 'webhook');
    } else if (session.metadata && session.metadata.kind === 'course') {
      await fulfillCourseOrder(session, 'webhook');
    } else if (session.metadata && session.metadata.kind === 'subscription') {
      await activateSubscriptionFromSession(session, 'webhook');
    } else {
      await fulfillOrder(session, 'webhook');
    }
  }
  // Subscription lifecycle: keep the local row's status and
  // current_period_end current so the access rule (active, or
  // cancelled with paid time left) is always read from fresh data.
  if (event.type === 'customer.subscription.updated') {
    subscriptions.handleSubscriptionUpdated(event.data.object);
  }
  if (event.type === 'customer.subscription.deleted') {
    subscriptions.handleSubscriptionDeleted(event.data.object);
  }
  if (event.type === 'invoice.payment_failed') {
    subscriptions.handleInvoicePaymentFailed(event.data.object);
  }
  res.json({ received: true });
});

// --- Five Nine Entry ingest (MT4 indicator -> Owner draft) ----------------
// Contract in src/five-nine-entry.js. Registered before the global JSON
// parser so this route keeps its own small body limit, and the key is
// checked before the body is even read. Disabled (503) until
// FIVE_NINE_ENTRY_INGEST_KEY is set to at least 24 characters; a wrong
// key is a generic 401 and a bad record a generic 400. No level, key or
// draft detail is ever logged or echoed — success says only the draft's
// status. A record lands as a private Owner draft (or updates TP3 on
// the draft / published signal it belongs to) — unless the owner's
// auto-publish switch is ON, in which case a brand-new draft
// publishes itself on arrival (see the auto-publish block below).
const fiveNineJson = express.json({ limit: '8kb' });
app.post('/api/five-nine-entry/records', (req, res) => {
  if (!fiveNine.ingestConfigured()) return res.status(503).json({ ok: false, error: 'Unavailable.' });
  if (!fiveNine.ingestKeyOk(req.headers['x-five-nine-entry-key'])) {
    return res.status(401).json({ ok: false, error: 'Unauthorized.' });
  }
  return fiveNineJson(req, res, async (err) => {
    if (err) return res.status(400).json({ ok: false, error: 'Invalid record.' });
    const record = fiveNine.validateRecord(req.body);
    if (!record) return res.status(400).json({ ok: false, error: 'Invalid record.' });
    try {
      const before = db.getFiveNineDraftByClientId(record.client_id);
      const beforeSignal = before && before.signal_id ? db.getSignal(before.signal_id) : null;
      // A floor event for a published record must also be valid against
      // the published signal itself, checked BEFORE any upsert: claimed
      // resend levels cannot arm/trigger it or rewrite the signal.
      if (record.tp2_floor_reached && before && before.status === 'published' &&
          !fiveNine.tp2FloorValidForSignal(beforeSignal, record)) {
        return res.status(400).json({ ok: false, error: 'Invalid record.' });
      }
      let { draft, created, ignored } = db.upsertFiveNineDraft(record);
      let siteStatus = record.tp2_floor_reached ? 'tp2_floor_received'
        : record.tp3_status === 'flipped' ? 'tp3_received' : 'draft_received';
      if (ignored) {
        // Later TP3/floor event for a deleted or unknown record: nothing
        // stored, no draft/signal/email. The whitelisted received ack lets
        // the Sender mark it sent instead of retrying forever.
        return res.status(200).json({ ok: true, status: 'discarded', site_status: siteStatus });
      }
      // Auto-publish (owner's switch on the Owner page, 2026-12-30):
      // when it is ON, a brand-new plain draft publishes itself in
      // this same request — the same publish gates and the same
      // announce as his Publish click, so one MT4 tap does all
      // three: draft in, bridge sent (by the Sender), signal live.
      // When it is OFF (the default), or a gate blocks the draft,
      // the draft simply waits, exactly as before. A publish
      // failure never fails the ingest: the draft stays waiting
      // and he can publish it by hand.
      if (created && draft.status === 'draft' &&
          record.tp3_status !== 'flipped' && !record.tp2_floor_reached &&
          db.getSetting('five_nine_auto_publish') === 'on' &&
          !fiveNine.publishBlockReason(draft)) {
        try {
          const pub = db.publishFiveNineDraft(draft.id, fiveNine.publicPair(draft.pair));
          if (pub && pub.signal) {
            if (pub.created) announceNewSignal(pub.signal);
            draft = db.getFiveNineDraft(draft.id) || draft;
          }
        } catch (e) {
          console.error('Five Nine Entry auto-publish failed; draft left waiting.');
        }
      }
      if (draft.status === 'published' && draft.signal_id && record.tp3_status === 'flipped') {
        // Transition and retries both enter the unique-row service; a
        // retry returns the existing state and can never duplicate mail.
        // A signal already completed before publication has no control
        // row created by a later retry.
        const existing = db.getTp3RecommendationForSignal(draft.signal_id);
        if (existing || (beforeSignal && beforeSignal.tp3_status !== 'flipped')) {
          const recommendation = await tp3Recommendations.handleSignal(draft.signal_id, undefined,
            record.tp2_floor_reached
              ? { price: record.tp2_floor_price, time: record.tp2_floor_time } : null);
          siteStatus = tp3Recommendations.acknowledgement(recommendation || existing, !!record.tp2_floor_reached);
        }
      }
      return res.status(created ? 201 : 200).json({ ok: true, status: draft.status, site_status: siteStatus });
    } catch (e) {
      console.error('Five Nine Entry ingest failed to store a record.');
      return res.status(500).json({ ok: false, error: 'Unavailable.' });
    }
  });
});

// --- Compile worker API (auto-compile robot delivery) --------------------
// The worker program on the owner's VPS polls this API for queued
// robot builds, compiles each personal Executor in MetaEditor, and
// posts the .ex4 back. Auth mirrors the Bridge server's scheme:
// HMAC-SHA256 hex over the raw request body in an
// X-4xPulse-Signature header, keyed by COMPILE_WORKER_SECRET (server
// env only; the same value lives in the worker's config on the VPS —
// it never appears in any page, email or repo file). Disabled (503)
// until the secret is at least 24 characters; an unsigned or
// bad-signature request gets a 403 and no data. Full account numbers
// are exposed ONLY here — every page masks them. Registered before
// the global JSON parser so the completion post (a base64 .ex4) keeps
// its own larger body limit and its raw bytes for the signature.
const compileJson = express.json({
  limit: '6mb',
  verify: (req, res, buf) => { req.rawBody = buf; },
});
function compileWorkerConfigured() {
  return String(process.env.COMPILE_WORKER_SECRET || '').length >= 24;
}
function compileSignatureOk(req) {
  const given = String(req.headers['x-4xpulse-signature'] || '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(given)) return false;
  const expected = crypto.createHmac('sha256', String(process.env.COMPILE_WORKER_SECRET))
    .update(req.rawBody || Buffer.alloc(0)).digest('hex');
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(given));
}
function requireCompileWorker(req, res, next) {
  if (!compileWorkerConfigured()) return res.status(503).json({ ok: false, error: 'Unavailable.' });
  if (!compileSignatureOk(req)) return res.status(403).json({ ok: false, error: 'Invalid signature' });
  return next();
}

app.get('/api/compile/jobs', requireCompileWorker, (req, res) => {
  const jobs = db.listQueuedRobotBuilds().map((j) => ({
    id: j.id, email: j.email, kind: j.kind, accounts: j.accounts, expiry: j.expiry || null,
  }));
  res.json({ ok: true, jobs });
});

app.post('/api/compile/jobs/:id/complete', compileJson, requireCompileWorker, async (req, res) => {
  const b64 = req.body && req.body.ex4_base64;
  if (!b64 || typeof b64 !== 'string') {
    return res.status(400).json({ ok: false, error: 'Missing compiled file.' });
  }
  const buf = Buffer.from(b64, 'base64');
  if (!buf.length) return res.status(400).json({ ok: false, error: 'Missing compiled file.' });
  const r = await robotBuilds.completeJob(Number(req.params.id), buf);
  if (!r.ok) return res.status(r.status || 500).json({ ok: false, error: r.error });
  return res.json({ ok: true, emailed: r.emailed });
});

app.post('/api/compile/jobs/:id/fail', compileJson, requireCompileWorker, async (req, res) => {
  const r = await robotBuilds.failJob(Number(req.params.id), req.body && req.body.reason);
  if (!r.ok) return res.status(r.status || 500).json({ ok: false, error: r.error });
  return res.json({ ok: true });
});

app.use(express.json());
app.use(express.urlencoded({ extended: false }));
app.use(express.static('public'));

// --- visitor counting (aggregate counts only) ---------------------------
// No cookies, no personal data, no IP addresses, no fingerprinting — just
// daily totals in the SQLite DB (see src/db.js). Counting must never
// break a page, so every call is wrapped in countSafe().
function countSafe(metric) {
  try { db.recordVisitorMetric(metric); } catch (e) { console.error('Visitor count failed:', e.message); }
}

// Light abuse guard for the client event endpoint: 30 events/min per IP.
const statHits = new Map(); // ip -> [timestamps]
function statThrottled(ip) {
  const now = Date.now();
  const key = ip || 'unknown';
  const hits = (statHits.get(key) || []).filter((t) => now - t < 60 * 1000);
  if (hits.length >= 30) return true;
  hits.push(now);
  statHits.set(key, hits);
  return false;
}

const NY = 'America/New_York';
function todayInNY(d = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: NY, year: 'numeric', month: '2-digit', day: 'numeric' }).format(d);
}
function isToday(iso) { return todayInNY(new Date(iso)) === todayInNY(); }

function unlockedSignalIds(req) {
  const ids = new Set();
  try {
    const tokens = JSON.parse(req.cookies.fp_unlocks || '[]');
    for (const t of tokens) {
      const o = db.getOrderByToken(t);
      if (o && o.status === 'paid') ids.add(o.signal_id);
    }
  } catch (_) { /* ignore bad cookie */ }
  // Monthly subscriber (personal link cookie, set by /s/:token): while
  // their access is live, every open signal renders unlocked for them.
  // An inactive or expired subscription adds nothing — the normal
  // locked view, exactly as for everyone else.
  try {
    const sub = db.getSubscriberByToken(req.cookies.fp_sub || '');
    if (sub && db.subscriberHasAccess(sub)) {
      for (const s of db.listSignals('open')) ids.add(s.id);
    }
  } catch (_) { /* ignore */ }
  return ids;
}

function buildSummary(signals, priceByPair) {
  const newToday = signals.filter((s) => isToday(s.created_at));
  const openToday = signals.filter((s) => s.status === 'open').map((s) => ({
    ...s, pips: prices.pipsFor(s, priceByPair[s.pair]),
  }));
  const resolvedToday = signals.filter((s) => (s.status === 'won' || s.status === 'lost') && s.closed_at && isToday(s.closed_at));
  return {
    dateLabel: new Date().toLocaleDateString('en-US', { timeZone: NY, weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' }),
    newToday,
    buysToday: newToday.filter((s) => s.direction === 'BUY').length,
    sellsToday: newToday.filter((s) => s.direction === 'SELL').length,
    openToday,
    resolvedToday,
  };
}

async function sendUnlockEmailForOrder(order) {
  const signal = db.getSignal(order.signal_id);
  if (!signal) return;
  const unlockUrl = `${BASE_URL}/unlock/${order.access_token}`;
  // First purchase only: the calculator download link goes in the email
  // with the signal — same check as the success/unlock pages. A repeat
  // buyer never sees it here either. (Sends once SMTP is configured,
  // exactly like the signal unlock email itself.)
  const calculatorUrl = db.isFirstPaidSignalOrder(order)
    ? `${BASE_URL}/calculator/${order.access_token}` : null;
  const result = await mail.sendUnlockEmail({
    buyerName: order.buyer_name, buyerEmail: order.buyer_email, signal, unlockUrl, calculatorUrl,
  });
  if (result.sent) db.setOrderEmailStatus(order.id, 'sent');
  else if (result.reason === 'not_configured') db.setOrderEmailStatus(order.id, 'not_configured');
  else db.setOrderEmailStatus(order.id, 'failed', result.error || 'unknown error');
}

/** Mark an order paid (idempotent) and send the unlock email. */
async function fulfillOrder(session, source) {
  const order = db.getOrderBySession(session.id);
  if (!order) { console.error(`[${source}] No order for Stripe session ${session.id}`); return null; }
  if (order.status === 'paid') return order;
  const paid = db.markOrderPaid(order.id, session.payment_intent || null);
  await sendUnlockEmailForOrder(paid);
  console.log(`[${source}] Order #${paid.id} paid; signal #${paid.signal_id} unlocked for ${paid.buyer_email}`);
  return paid;
}

// --- indicator orders ------------------------------------------------------
// Same pattern as signals: mark paid (idempotent), then email the buyer a
// durable download link for the zip package(s).
async function sendIndicatorEmailForOrder(order) {
  const product = indicators.PRODUCTS[order.product];
  if (!product) return;
  const downloadUrl = `${BASE_URL}/download/${order.access_token}`;
  const packages = indicators.packageContents(product);
  const result = await mail.sendIndicatorEmail({
    buyerName: order.buyer_name,
    buyerEmail: order.buyer_email,
    productName: product.name,
    amountLabel: `$${(order.amount_cents / 100).toFixed(2)}`,
    downloadUrl,
    packages,
    // The Stealth Mode offer block rides only on the Bridge package
    // email (owner-approved copy, 2026-12-28).
    bridgeStealth: order.product === 'bridge',
    // The personal-robot block rides on the same Bridge email: the
    // buyer enters their account numbers on their download page and
    // the built robot is emailed to them (owner-approved copy).
    bridgeRobot: order.product === 'bridge',
  });
  if (result.sent) db.setIndicatorOrderEmailStatus(order.id, 'sent');
  else if (result.reason === 'not_configured') db.setIndicatorOrderEmailStatus(order.id, 'not_configured');
  else db.setIndicatorOrderEmailStatus(order.id, 'failed', result.error || 'unknown error');
}

/** Mark an indicator order paid (idempotent) and send the download email. */
async function fulfillIndicatorOrder(session, source) {
  const order = db.getIndicatorOrderBySession(session.id);
  if (!order) { console.error(`[${source}] No indicator order for Stripe session ${session.id}`); return null; }
  if (order.status === 'paid') return db.getIndicatorOrder(order.id);
  const paid = db.markIndicatorOrderPaid(order.id, session.payment_intent || null);
  await sendIndicatorEmailForOrder(paid);
  console.log(`[${source}] Indicator order #${paid.id} paid; ${paid.product} ($${(paid.amount_cents / 100).toFixed(2)}) for ${paid.buyer_email}`);
  return db.getIndicatorOrder(paid.id);
}

// --- course orders ---------------------------------------------------------
// Same pattern as indicators: mark paid (idempotent), then email the
// buyer a durable download link for the course package (course app +
// course book, served from the baked-in data in src/course.js).
async function sendCourseEmailForOrder(order) {
  const downloadUrl = `${BASE_URL}/course/${order.access_token}`;
  const result = await mail.sendCourseEmail({
    buyerName: order.buyer_name,
    buyerEmail: order.buyer_email,
    productName: course.PRODUCT.name,
    amountLabel: `$${(order.amount_cents / 100).toFixed(2)}`,
    downloadUrl,
    packages: course.packageContents(),
  });
  if (result.sent) db.setCourseOrderEmailStatus(order.id, 'sent');
  else if (result.reason === 'not_configured') db.setCourseOrderEmailStatus(order.id, 'not_configured');
  else db.setCourseOrderEmailStatus(order.id, 'failed', result.error || 'unknown error');
}

/** Mark a course order paid (idempotent) and send the download email. */
async function fulfillCourseOrder(session, source) {
  const order = db.getCourseOrderBySession(session.id);
  if (!order) { console.error(`[${source}] No course order for Stripe session ${session.id}`); return null; }
  if (order.status === 'paid') return db.getCourseOrder(order.id);
  const paid = db.markCourseOrderPaid(order.id, session.payment_intent || null);
  await sendCourseEmailForOrder(paid);
  console.log(`[${source}] Course order #${paid.id} paid; course package ($${(paid.amount_cents / 100).toFixed(2)}) for ${paid.buyer_email}`);
  return db.getCourseOrder(paid.id);
}

// --- monthly subscription --------------------------------------------------
// Activate a subscriber from a completed subscription Checkout session
// (webhook or the /success return — both call this, and the service is
// idempotent, so whichever lands second changes nothing). The Stripe
// subscription object is the source for status and the paid-through
// date; the email comes from the Checkout session.
async function activateSubscriptionFromSession(session, source) {
  if (!stripe || !session.subscription) return null;
  try {
    const sub = await stripe.subscriptions.retrieve(String(session.subscription));
    // Never activate (or welcome-email) a subscription Stripe has not
    // actually started collecting on.
    if (['incomplete', 'incomplete_expired', 'unpaid'].includes(sub.status)) {
      console.log(`[${source}] Subscription ${sub.id} not activated — Stripe status ${sub.status}.`);
      return null;
    }
    const email = session.customer_email
      || (session.customer_details && session.customer_details.email) || null;
    // Referral attribution carried through checkout: the Checkout
    // session metadata first, then the subscription's own metadata
    // (both were set from the same code at session creation).
    const referralCode = (session.metadata && session.metadata.referrer_code)
      || (sub.metadata && sub.metadata.referrer_code) || null;
    const subscriber = await subscriptions.activateFromCheckout({
      email,
      customerId: session.customer ? String(session.customer) : (sub.customer ? String(sub.customer) : null),
      subscriptionId: sub.id,
      status: sub.status,
      currentPeriodEnd: subscriptionPeriodEndIso(sub),
      referralCode,
    });
    if (subscriber) {
      console.log(`[${source}] Subscription ${sub.id} active for ${subscriber.email} (status ${sub.status}).`);
    }
    return subscriber;
  } catch (e) {
    console.error(`[${source}] Subscription activation failed:`, e.message);
    return null;
  }
}

// The $199/month Stripe Price, resolved once and reused: the env
// override wins, then the id cached in the DB settings, then a fresh
// Product + Price created through the existing secret key (and cached,
// so restarts and redeploys reuse the same Price). The secret key
// itself is never printed or stored anywhere new.
let subscriptionPriceIdPromise = null;
async function getSubscriptionPriceId() {
  if (process.env.STRIPE_SUBSCRIPTION_PRICE_ID) return process.env.STRIPE_SUBSCRIPTION_PRICE_ID;
  const cached = db.getSetting('stripe_subscription_price_id');
  if (cached) return cached;
  if (!subscriptionPriceIdPromise) {
    subscriptionPriceIdPromise = (async () => {
      const product = await stripe.products.create({
        name: '4xPulse Monthly Subscription',
        description: 'Every D1 signal, unlocked. Signals post Sunday–Thursday at 6 PM New York time.',
      });
      const price = await stripe.prices.create({
        product: product.id,
        currency: 'usd',
        unit_amount: SUBSCRIPTION_PRICE_CENTS,
        recurring: { interval: 'month' },
      });
      db.setSetting('stripe_subscription_price_id', price.id);
      return price.id;
    })().catch((e) => { subscriptionPriceIdPromise = null; throw e; });
  }
  return subscriptionPriceIdPromise;
}

// --- public routes ---------------------------------------------------------
app.get('/', async (req, res) => {
  countSafe('visit');
  try {
    const [{ prices: priceList, updatedAt }, cal] = await Promise.all([
      prices.getPrices(),
      calendar.getUpcomingEvents(),
    ]);
    notifyLevelHits(prices.evaluateSignals(db, priceList));
    const priceByPair = Object.fromEntries(priceList.map((p) => [p.pair, p.price]));
    const signals = db.listSignals();
    const summary = buildSummary(signals, priceByPair);
    const newPairsToday = new Set(signals.filter((s) => isToday(s.created_at)).map((s) => s.pair));
    res.send(views.publicPage({
      prices: priceList,
      updatedAt,
      signals,
      summary,
      winLoss: db.countWonLost(),
      newPairsToday,
      unlockedIds: unlockedSignalIds(req),
      priceByPair,
      calendar: cal,
      indicatorAvailability: indicators.availability(),
    }));
  } catch (e) {
    console.error('Homepage error:', e);
    res.status(500).send('Something went wrong loading Forex Pulse. Please try again.');
  }
});

app.get('/api/prices', async (req, res) => {
  try {
    const data = await prices.getPrices();
    notifyLevelHits(prices.evaluateSignals(db, data.prices));
    res.json(data);
  } catch (e) {
    res.status(500).json({ error: 'Price fetch failed' });
  }
});

// Landing-page assistant: answers from a fixed public knowledge base
// only (src/agent.js). It never reads the database, env vars, Owner
// routes, Stripe keys, or any locked signal data — public info only.
// Each answered question is counted (aggregate only, see countSafe).
// LEAD CAPTURE: if the visitor left an email address or Telegram handle
// in the chat, the agent flags it (out.leadContact) and the lead is
// stored here for the Owner view only — the visitor is never promised
// a signal, and the reply already says so.
app.post('/api/agent/chat', (req, res) => {
  const message = req.body && typeof req.body.message === 'string' ? req.body.message : '';
  // The client reports whether the app is already installed on this
  // device (standalone mode or the installed flag) and whether this
  // browser already heard the greeting's app line once, so the
  // assistant never pitches the app twice.
  const appInstalled = !!(req.body && req.body.appInstalled === true);
  const appLineHeard = !!(req.body && req.body.appLineHeard === true);
  // Listen-through: the client flags the spoken-tutorial flow so the
  // lessons play straight through (see src/agent.js tutorialReply).
  const listen = !!(req.body && req.body.listen === true);
  const out = agent.answer(message, req.ip, { appInstalled, appLineHeard, listen });
  if (out.status === 429) return res.status(429).json({ error: out.reply });
  if (out.leadContact) {
    try {
      db.createLead({ ...out.leadContact, note: String(message).slice(0, 200) });
      countSafe('lead');
    } catch (e) { console.error('Lead save failed:', e.message); }
  }
  countSafe('question');
  if (out.unanswered) countSafe('unanswered');
  if (out.contactIntent) countSafe('contact_intent');
  // scrollTo (e.g. the tutorial "read the written steps" reply) tells
  // the frontend to scroll the page to a section and open it.
  const chatOut = { reply: out.reply, suggestions: agent.SUGGESTIONS };
  if (out.scrollTo) chatOut.scrollTo = out.scrollTo;
  if (out.tutorial) chatOut.tutorial = out.tutorial;
  res.json(chatOut);
});

// Lead capture form (in the assistant panel): a visitor leaves an email
// address or a Telegram handle so the owner can get back to them about
// the 6 PM signal or an unanswered question. Stored for the Owner view
// only — never shown publicly, never used for anything else. No signal
// is ever promised here.
const leadHits = new Map(); // ip -> [timestamps]
function leadThrottled(ip) {
  const now = Date.now();
  const key = ip || 'unknown';
  const hits = (leadHits.get(key) || []).filter((t) => now - t < 60 * 1000);
  if (hits.length >= 10) return true;
  hits.push(now);
  leadHits.set(key, hits);
  return false;
}
const LEAD_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const LEAD_TELEGRAM_RE = /^@?[A-Za-z0-9_]{5,32}$/;
app.post('/api/agent/lead', (req, res) => {
  if (leadThrottled(req.ip)) return res.status(429).json({ error: 'Too many requests — please try again shortly.' });
  const rawContact = req.body && typeof req.body.contact === 'string' ? req.body.contact.trim() : '';
  const reason = req.body && ['signal_5pm', 'unanswered', 'other'].includes(req.body.reason) ? req.body.reason : 'other';
  let contact = null;
  let contactType = null;
  if (LEAD_EMAIL_RE.test(rawContact)) { contact = rawContact; contactType = 'email'; }
  else if (LEAD_TELEGRAM_RE.test(rawContact)) {
    contact = rawContact.startsWith('@') ? rawContact : '@' + rawContact;
    contactType = 'telegram';
  }
  if (!contact) return res.status(400).json({ error: 'Please enter a valid email address or Telegram handle (for example @yourname).' });
  try {
    db.createLead({ contact, contactType, reason, note: 'Left via the assistant panel.' });
    countSafe('lead');
    res.json({ ok: true });
  } catch (e) {
    console.error('Lead save failed:', e.message);
    res.status(500).json({ error: 'Could not save that — please try again.' });
  }
});

// Tech Support: a visitor with an MT4 or Bridge installation question
// leaves name + email + the question. Saved as a lead (reason
// "tech_support") so it lands in the Owner Leads view next to the other
// requests — no separate inbox. The page promises a reply within
// 24 hours (owner's word, 2026-12-27).
app.post('/api/support', (req, res) => {
  if (leadThrottled(req.ip)) return res.status(429).json({ error: 'Too many requests — please try again shortly.' });
  const name = req.body && typeof req.body.name === 'string' ? req.body.name.trim().slice(0, 80) : '';
  const email = req.body && typeof req.body.email === 'string' ? req.body.email.trim().slice(0, 120) : '';
  const message = req.body && typeof req.body.message === 'string' ? req.body.message.trim().slice(0, 500) : '';
  const problem = req.body && typeof req.body.problem === 'string' ? req.body.problem.trim().slice(0, 220) : '';
  if (!name) return res.status(400).json({ error: 'Please enter your name.' });
  if (!LEAD_EMAIL_RE.test(email)) return res.status(400).json({ error: 'Please enter a valid email address.' });
  if (!message) return res.status(400).json({ error: 'Please tell us what you are installing and where it stopped.' });
  try {
    db.createLead({ contact: email, contactType: 'email', reason: 'tech_support', note: problem ? `Tech support — ${problem} — ${name}: ${message}` : `Tech support — ${name}: ${message}` });
    countSafe('lead');
    res.json({ ok: true });
  } catch (e) {
    console.error('Support save failed:', e.message);
    res.status(500).json({ error: 'Could not send that — please try again.' });
  }
});

// --- Tech Support answers (customers only) --------------------------------
// The problem list on the page is public; the ANSWERS are never in the
// page — they are only sent after a customer unlock: a paid order token
// (signal, indicator/Bridge or course — the token in the buyer's
// purchase email) or a subscriber's personal token while their access
// is live. A successful unlock sets the fp_support cookie (same pattern
// as fp_sub) so the customer stays unlocked on this browser.
const SUPPORT_FAQ = require('./src/support-faq');

// The Owner's master token for the support answers: generated once,
// stored in settings, shown ONLY on the passcode-protected Owner page.
// The Owner pastes it into the same unlock box a customer uses and gets
// the same answers — the exact replies he sends customers. It is never
// in the repo, never emailed, and can be rotated by clearing the
// setting (a fresh one is generated on next use).
function supportMasterToken() {
  let t = db.getSetting('support_master_token');
  if (!t) {
    t = crypto.randomBytes(24).toString('hex');
    db.setSetting('support_master_token', t);
  }
  return t;
}

function supportAccess(req, bodyToken) {
  const tokens = [];
  if (bodyToken) tokens.push(bodyToken);
  if (req.cookies && req.cookies.fp_support) tokens.push(req.cookies.fp_support);
  if (req.cookies && req.cookies.fp_sub) tokens.push(req.cookies.fp_sub);
  for (const t of tokens) {
    if (typeof t !== 'string' || !t || t.length > 300) continue;
    if (t === supportMasterToken()) return t;
    const o = db.getOrderByToken(t);
    if (o && o.status === 'paid') return t;
    const io = db.getIndicatorOrderByToken(t);
    if (io && io.status === 'paid') return t;
    const co = db.getCourseOrderByToken(t);
    if (co && co.status === 'paid') return t;
    const sub = db.getSubscriberByToken(t);
    if (sub && db.subscriberHasAccess(sub)) return t;
  }
  return null;
}

app.post('/api/support/unlock', (req, res) => {
  if (leadThrottled(req.ip)) return res.status(429).json({ error: 'Too many requests — please try again shortly.' });
  const raw = req.body && typeof req.body.token === 'string' ? req.body.token.trim() : '';
  // Buyers often paste the whole link — pull the token out of it.
  const m = raw.match(/([a-f0-9]{32,})/i);
  const found = supportAccess(req, m ? m[1] : raw);
  if (!found) return res.status(403).json({ error: 'That token was not found. Use the token or the link from your purchase email — or leave your question in the form below and we will get back to you within 24 hours.' });
  res.cookie('fp_support', found, { httpOnly: true, maxAge: 365 * 24 * 60 * 60 * 1000, path: '/' });
  res.json({ ok: true, faq: SUPPORT_FAQ });
});

app.get('/api/support/faq', (req, res) => {
  const found = supportAccess(req, null);
  if (!found) return res.status(403).json({ error: 'locked' });
  res.json({ ok: true, faq: SUPPORT_FAQ });
});

// Beginner tutorial by email: the visitor leaves an email address in
// the tutorial section and gets the full 9-lesson tutorial emailed to
// them. Reuses the existing lead capture — the email is saved as a lead
// (Owner Leads, reason "other", note says tutorial) at the same time,
// so the owner can follow up. If SMTP is not configured the email is
// not sent yet, but the lead IS saved and the reply says so honestly;
// the owner sends it manually from Leads. Never fails the request
// because email is not configured.
const tutorialHits = new Map(); // ip -> [timestamps]
function tutorialThrottled(ip) {
  const now = Date.now();
  const key = ip || 'unknown';
  const hits = (tutorialHits.get(key) || []).filter((t) => now - t < 60 * 1000);
  if (hits.length >= 10) return true;
  hits.push(now);
  tutorialHits.set(key, hits);
  return false;
}
const TUTORIAL_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
app.post('/api/tutorial/email', async (req, res) => {
  if (tutorialThrottled(req.ip)) return res.status(429).json({ error: 'Too many requests — please try again shortly.' });
  const raw = req.body && typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  if (!TUTORIAL_EMAIL_RE.test(raw) || raw.length > 254) {
    return res.status(400).json({ error: 'Please enter a valid email address.' });
  }
  try {
    db.createLead({ contact: raw, contactType: 'email', reason: 'other', note: 'Beginner tutorial — asked for the tutorial by email.' });
    countSafe('lead');
  } catch (e) {
    console.error('Tutorial lead save failed:', e.message);
    return res.status(500).json({ error: 'Could not save that — please try again.' });
  }
  const result = await mail.sendTutorialEmail({ toEmail: raw });
  res.json({ ok: true, emailed: !!result.sent });
});

// Public signal-alert signup: the email option in the "Get signal
// alerts" box. The visitor picks ONE of Telegram, Discord or email;
// this endpoint serves the email choice. Stored for the Owner view
// only — never shown publicly — and used only to email one short alert
// when a new signal posts. The alert never promises the signal itself.
// A duplicate email is answered with the same success message, and a
// previously unsubscribed email is reactivated.
const alertHits = new Map(); // ip -> [timestamps]
function alertThrottled(ip) {
  const now = Date.now();
  const key = ip || 'unknown';
  const hits = (alertHits.get(key) || []).filter((t) => now - t < 60 * 1000);
  if (hits.length >= 10) return true;
  hits.push(now);
  alertHits.set(key, hits);
  return false;
}
const ALERT_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
app.post('/api/alerts/subscribe', (req, res) => {
  if (alertThrottled(req.ip)) return res.status(429).json({ error: 'Too many requests — please try again shortly.' });
  const raw = req.body && typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  if (!ALERT_EMAIL_RE.test(raw) || raw.length > 254) {
    return res.status(400).json({ error: 'Please enter a valid email address.' });
  }
  try {
    const { already } = db.subscribeAlert(raw);
    countSafe('alert_subscribe');
    res.json({ ok: true, already: !!already });
  } catch (e) {
    console.error('Alert subscribe failed:', e.message);
    res.status(500).json({ error: 'Could not save that — please try again.' });
  }
});

// --- Paid voice for the landing-page assistant (ElevenLabs) -------------
// POST /api/voice { text } -> audio/mpeg spoken by the ElevenLabs voice
// (Rachel by default). The key lives ONLY in the ELEVENLABS_API_KEY env
// var (set by hand in the Render dashboard) — it is never in code, logs,
// or the response. If the key is missing or ElevenLabs errors, this
// returns a clean JSON error and the browser falls back to
// speechSynthesis, so the assistant still speaks.
const ELEVENLABS_VOICE_ID = process.env.ELEVENLABS_VOICE_ID || '21m00Tcm4TlvDq8ikWAM'; // Rachel
const ELEVENLABS_MODEL_ID = 'eleven_flash_v2_5';
const VOICE_MAX_CHARS = 1000;

// Light abuse guard for the paid voice endpoint: 20 requests/min per IP,
// so one visitor cannot burn the month's ElevenLabs credits in a sitting.
const voiceHits = new Map(); // ip -> [timestamps]
function voiceThrottled(ip) {
  const now = Date.now();
  const key = ip || 'unknown';
  const hits = (voiceHits.get(key) || []).filter((t) => now - t < 60 * 1000);
  if (hits.length >= 20) return true;
  hits.push(now);
  voiceHits.set(key, hits);
  return false;
}

app.post('/api/voice', async (req, res) => {
  if (voiceThrottled(req.ip)) return res.status(429).json({ error: 'Too many voice requests — please try again shortly.' });
  const text = req.body && typeof req.body.text === 'string' ? req.body.text.trim() : '';
  if (!text) return res.status(400).json({ error: 'No text to speak.' });
  if (text.length > VOICE_MAX_CHARS) return res.status(400).json({ error: 'Text too long to speak.' });
  const apiKey = process.env.ELEVENLABS_API_KEY;
  if (!apiKey) return res.status(503).json({ error: 'Paid voice is not configured yet.' });
  try {
    const upstream = await fetch(
      `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(ELEVENLABS_VOICE_ID)}`,
      {
        method: 'POST',
        headers: {
          'xi-api-key': apiKey,
          'Content-Type': 'application/json',
          Accept: 'audio/mpeg',
        },
        body: JSON.stringify({
          text,
          model_id: ELEVENLABS_MODEL_ID,
          output_format: 'mp3_44100_128',
        }),
      },
    );
    if (!upstream.ok) {
      // Log the status only — never the upstream body.
      console.error('ElevenLabs voice error: HTTP', upstream.status);
      return res.status(502).json({ error: 'Voice service unavailable. Please try again.' });
    }
    const audio = Buffer.from(await upstream.arrayBuffer());
    if (!audio.length) return res.status(502).json({ error: 'Voice service returned no audio.' });
    res.set('Content-Type', 'audio/mpeg');
    res.set('Content-Length', String(audio.length));
    res.set('Cache-Control', 'no-store');
    res.send(audio);
  } catch (e) {
    console.error('ElevenLabs voice error:', e.message);
    res.status(502).json({ error: 'Voice service unavailable. Please try again.' });
  }
});

// Client-side visitor events: chat_open (Ask Forex Pulse panel opened)
// and buy_click (unlock button or a checkout submit). Aggregate counts
// only; the event name is whitelisted and nothing from the request is
// stored — no cookies, no personal data, no IP addresses.
app.post('/api/stats/event', (req, res) => {
  if (statThrottled(req.ip)) return res.status(429).json({ error: 'Too many events — please try again shortly.' });
  const event = req.body && req.body.event;
  if (event !== 'chat_open' && event !== 'buy_click') return res.status(400).json({ error: 'Unknown event.' });
  countSafe(event);
  res.json({ ok: true });
});

// Public aggregate-only visitor stats (no passkey needed) for the weekly
// check: totals only, nothing per-visitor and nothing identifiable.
app.get('/api/visitor-stats', (req, res) => {
  try {
    res.json({ totals: db.getVisitorStats(), generated_at: new Date().toISOString() });
  } catch (e) {
    res.status(500).json({ error: 'Stats unavailable' });
  }
});

// Create an order + Stripe Checkout session for a locked signal.
app.post('/api/orders', async (req, res) => {
  const { signal_id, name, email } = req.body || {};
  const signal = Number.isInteger(Number(signal_id)) ? db.getSignal(Number(signal_id)) : null;
  if (!signal || signal.status !== 'open') return res.status(404).json({ error: 'Signal not available.' });
  if (!name || typeof name !== 'string' || !email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    return res.status(400).json({ error: 'Please provide your name and a valid email.' });
  }
  if (!stripe) return res.status(503).json({ error: 'Payments are not configured yet. Please try again later.' });
  const token = crypto.randomBytes(24).toString('hex');
  const order = db.createOrder({ signalId: signal.id, buyerName: name.trim(), buyerEmail: email.trim(), accessToken: token });
  try {
    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      payment_method_types: ['card'],
      line_items: [{
        price_data: {
          currency: 'usd',
          unit_amount: SIGNAL_PRICE_CENTS,
          // Pair only: the buyer sees this name BEFORE paying, so the
            // direction stays locked here exactly as on the storefront.
            product_data: { name: `Forex Pulse Signal — ${signal.pair}` },
        },
        quantity: 1,
      }],
      metadata: { order_id: String(order.id), signal_id: String(signal.id) },
      customer_email: order.buyer_email,
      success_url: `${BASE_URL}/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${BASE_URL}/?checkout=cancelled`,
    });
    db.setOrderSession(order.id, session.id);
    res.json({ checkoutUrl: session.url });
  } catch (e) {
    console.error('Stripe checkout error:', e.message);
    res.status(500).json({ error: 'Could not start checkout. Please try again.' });
  }
});

// Create an indicator order + Stripe Checkout session.
// GATED ON FILE PRESENCE: if the zip package(s) for the product are not
// in downloads/, checkout never starts — nobody can pay for a package
// that cannot be delivered.
app.post('/api/indicator-orders', async (req, res) => {
  const { product: productId, name, email } = req.body || {};
  const product = indicators.PRODUCTS[productId];
  if (!product) return res.status(404).json({ error: 'Indicator not available.' });
  if (!name || typeof name !== 'string' || !email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    return res.status(400).json({ error: 'Please provide your name and a valid email.' });
  }
  if (!indicators.isAvailable(product)) {
    return res.status(409).json({ error: 'This indicator is not available yet — its download file has not been published. Please check back soon.' });
  }
  if (!stripe) return res.status(503).json({ error: 'Payments are not configured yet. Please try again later.' });
  const token = crypto.randomBytes(24).toString('hex');
  const order = db.createIndicatorOrder({
    product: product.id, buyerName: name.trim(), buyerEmail: email.trim(),
    accessToken: token, amountCents: product.priceCents,
  });
  try {
    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      payment_method_types: ['card'],
      line_items: [{
        price_data: {
          currency: 'usd',
          unit_amount: product.priceCents,
          product_data: { name: product.id === 'stealth'
            ? 'Forex Pulse — Stealth Mode (4xPulse MT4 Bridge add-on)'
            : `Forex Pulse — ${product.name} (MT4 indicator)` },
        },
        quantity: 1,
      }],
      metadata: { order_id: String(order.id), kind: 'indicator', product: product.id },
      customer_email: order.buyer_email,
      success_url: `${BASE_URL}/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${BASE_URL}/?checkout=cancelled`,
    });
    db.setIndicatorOrderSession(order.id, session.id);
    res.json({ checkoutUrl: session.url });
  } catch (e) {
    console.error('Stripe indicator checkout error:', e.message);
    res.status(500).json({ error: 'Could not start checkout. Please try again.' });
  }
});

// Create a course order + Stripe Checkout session for the $97 course
// package (course app + course book, one payment). Mirrors the
// indicator checkout exactly. The package files are baked into the
// code (src/course.js), so availability is a data-integrity check: if
// the baked bytes ever failed to verify, checkout never starts —
// nobody can pay for a package that cannot be delivered whole.
app.post('/api/course-orders', async (req, res) => {
  const { name, email } = req.body || {};
  if (!name || typeof name !== 'string' || !email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    return res.status(400).json({ error: 'Please provide your name and a valid email.' });
  }
  if (!course.isAvailable()) {
    return res.status(409).json({ error: 'The course is not available yet — its download files have not been published. Please check back soon.' });
  }
  if (!stripe) return res.status(503).json({ error: 'Payments are not configured yet. Please try again later.' });
  const token = crypto.randomBytes(24).toString('hex');
  const order = db.createCourseOrder({
    buyerName: name.trim(), buyerEmail: email.trim(),
    accessToken: token, amountCents: course.PRODUCT.priceCents,
  });
  try {
    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      payment_method_types: ['card'],
      line_items: [{
        price_data: {
          currency: 'usd',
          unit_amount: course.PRODUCT.priceCents,
          product_data: { name: `Forex Pulse — ${course.PRODUCT.name}` },
        },
        quantity: 1,
      }],
      metadata: { order_id: String(order.id), kind: 'course' },
      customer_email: order.buyer_email,
      success_url: `${BASE_URL}/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${BASE_URL}/?checkout=cancelled`,
    });
    db.setCourseOrderSession(order.id, session.id);
    res.json({ checkoutUrl: session.url });
  } catch (e) {
    console.error('Stripe course checkout error:', e.message);
    res.status(500).json({ error: 'Could not start checkout. Please try again.' });
  }
});

// --- affiliate referrals (owner order 2027-01-01) --------------------------
// A member's referral link is /r/<referral code>: the code unlocks
// nothing (it is NOT their personal subscriber token), it only
// records who sent this visitor. Landing on it sets a 30-day
// referral cookie and lands on the homepage subscription card; the
// /api/subscribe route below carries the code into the Stripe
// Checkout session metadata (and the subscription's own metadata),
// and activation reads it back from there — so attribution survives
// the trip to Stripe and back. An unknown code sets nothing and
// lands in the same place, so a bad link reveals nothing.
app.get('/r/:code', (req, res) => {
  const referrer = db.getSubscriberByReferralCode(req.params.code);
  if (referrer) {
    res.cookie('fp_ref', referrer.referral_code, {
      httpOnly: true, sameSite: 'lax', secure: BASE_URL.startsWith('https'),
      maxAge: 1000 * 60 * 60 * 24 * 30, path: '/',
    });
  }
  res.redirect('/#subscribe');
});

// The referral block for a member's own pages: their shareable link
// plus their counts (src/views.js referralSection renders it).
function referralForMember(sub) {
  if (!sub) return null;
  const stats = db.getReferralStats(sub.id);
  return {
    link: subscriptions.referralLink(sub),
    paidReferrals: stats.paidReferrals,
    freeMonths: stats.freeMonths,
  };
}

// Start a monthly-subscription checkout: Stripe Checkout in
// subscription mode against the one $199/month Price. Mirrors the
// signal and indicator checkout shapes; the webhook and /success
// activate the subscriber from the completed session.
app.post('/api/subscribe', async (req, res) => {
  const name = String(req.body.name || '').trim();
  const email = String(req.body.email || '').trim().toLowerCase();
  if (!name || !email || !email.includes('@')) {
    return res.status(400).json({ error: 'Please enter your name and a valid email.' });
  }
  if (!stripe) {
    return res.status(503).json({ error: 'Checkout is not available right now. Please try again later.' });
  }
  try {
    const priceId = await getSubscriptionPriceId();
    // Referral attribution: the code the visitor arrived with (the
    // fp_ref cookie set by /r/<code>) rides in the Checkout session
    // metadata AND the subscription metadata, so both the webhook
    // and the /success return can read it back at activation. A code
    // naming the buyer's own email (self-referral) is dropped here
    // and again at activation.
    let referralCode = null;
    const refCookie = String(req.cookies.fp_ref || '').trim();
    if (refCookie) {
      const referrer = db.getSubscriberByReferralCode(refCookie);
      if (referrer && referrer.email.toLowerCase() !== email) referralCode = referrer.referral_code;
    }
    const session = await stripe.checkout.sessions.create({
      mode: 'subscription',
      line_items: [{ price: priceId, quantity: 1 }],
      customer_email: email,
      metadata: referralCode ? { kind: 'subscription', referrer_code: referralCode } : { kind: 'subscription' },
      subscription_data: { metadata: referralCode ? { kind: 'subscription', referrer_code: referralCode } : { kind: 'subscription' } },
      success_url: `${BASE_URL}/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${BASE_URL}/?checkout=cancelled`,
    });
    res.json({ checkoutUrl: session.url });
  } catch (e) {
    console.error('Subscribe error:', e.message);
    res.status(500).json({ error: 'Could not start checkout. Please try again.' });
  }
});

// Personal subscriber link: visiting it with a live subscription sets
// the subscriber cookie and lands on the homepage, where every open
// signal renders unlocked. An unknown, inactive or expired token sets
// nothing and lands on the same homepage in the normal locked view —
// the response is identical either way, so a bad link reveals nothing.
app.get('/s/:token', (req, res) => {
  const sub = db.getSubscriberByToken(req.params.token);
  if (sub && db.subscriberHasAccess(sub)) {
    res.cookie('fp_sub', sub.access_token, {
      httpOnly: true, sameSite: 'lax', secure: BASE_URL.startsWith('https'),
      maxAge: 1000 * 60 * 60 * 24 * 30, path: '/',
    });
  }
  res.redirect('/');
});

// Manage / cancel: sends the subscriber to Stripe's hosted customer
// portal for THEIR subscription (no login needed — the personal token
// is the credential, same as the unlock links). Needs the customer
// portal switched on in the Stripe dashboard; if Stripe refuses
// because it is not configured, the page says so plainly instead of
// erroring.
app.get('/subscription/manage/:token', async (req, res) => {
  const sub = db.getSubscriberByToken(req.params.token);
  if (!sub) return res.redirect('/');
  if (!stripe || !sub.stripe_customer_id) {
    return res.status(503).send(views.layout('Manage subscription', `<section class="card narrow"><h2>Manage your subscription</h2><p>Subscription management is not available right now. Please try again later.</p><p><a href="/">← Back to Forex Pulse</a></p></section>`));
  }
  try {
    const portal = await stripe.billingPortal.sessions.create({
      customer: sub.stripe_customer_id,
      return_url: `${BASE_URL}/`,
    });
    res.redirect(portal.url);
  } catch (e) {
    console.error('Billing portal error:', e.message);
    res.status(503).send(views.layout('Manage subscription', `<section class="card narrow"><h2>Manage your subscription</h2><p>Subscription management is not available right now. Please try again later.</p><p><a href="/">← Back to Forex Pulse</a></p></section>`));
  }
});

// Return from Stripe Checkout — verify payment server-side (covers webhooks
// that arrive late) and show the unlocked signal.
app.get('/success', async (req, res) => {
  const sessionId = req.query.session_id;
  if (!stripe || !sessionId) return res.send(views.successPage({ order: null, signal: null }));
  try {
    const session = await stripe.checkout.sessions.retrieve(String(sessionId));
    // Indicator purchase: fulfill the indicator order and show its download.
    if (session.metadata && session.metadata.kind === 'indicator') {
      const iorder = db.getIndicatorOrderBySession(session.id);
      if (session.payment_status === 'paid' && iorder) {
        const paid = await fulfillIndicatorOrder(session, 'success-page');
        return res.send(views.indicatorSuccessPage({ order: paid, emailSent: paid.email_status === 'sent' }));
      }
      return res.send(views.indicatorSuccessPage({ order: null }));
    }
    // Course purchase: fulfill the course order and show its download.
    if (session.metadata && session.metadata.kind === 'course') {
      const corder = db.getCourseOrderBySession(session.id);
      if (session.payment_status === 'paid' && corder) {
        const paid = await fulfillCourseOrder(session, 'success-page');
        return res.send(views.courseSuccessPage({ order: paid, emailSent: paid.email_status === 'sent' }));
      }
      return res.send(views.courseSuccessPage({ order: null }));
    }
    // Monthly subscription: activate the subscriber (idempotent with
    // the webhook), set their cookie on this device too, and show the
    // subscription confirmation with their personal link.
    if (session.metadata && session.metadata.kind === 'subscription') {
      const subscriber = await activateSubscriptionFromSession(session, 'success-page');
      if (subscriber && db.subscriberHasAccess(subscriber)) {
        res.cookie('fp_sub', subscriber.access_token, {
          httpOnly: true, sameSite: 'lax', secure: BASE_URL.startsWith('https'),
          maxAge: 1000 * 60 * 60 * 24 * 30, path: '/',
        });
      }
      // The referral cookie has done its job once a subscription
      // activates on this browser — clear it so a later signup from
      // the same browser is never attributed by accident.
      res.clearCookie('fp_ref', { path: '/' });
      return res.send(views.subscriptionSuccessPage({
        subscriber, referral: subscriber ? referralForMember(subscriber) : null,
      }));
    }
    let order = db.getOrderBySession(session.id);
    if (session.payment_status === 'paid' && order) {
      order = await fulfillOrder(session, 'success-page');
      const signal = db.getSignal(order.signal_id);
      // Remember this unlock in a cookie so the signal shows unlocked on the storefront.
      try {
        const existing = JSON.parse(req.cookies.fp_unlocks || '[]');
        const merged = [...new Set([...existing, order.access_token])];
        res.cookie('fp_unlocks', JSON.stringify(merged), { httpOnly: true, maxAge: 365 * 24 * 60 * 60 * 1000, path: '/' });
      } catch (_) {
        res.cookie('fp_unlocks', JSON.stringify([order.access_token]), { httpOnly: true, maxAge: 365 * 24 * 60 * 60 * 1000, path: '/' });
      }
      return res.send(views.successPage({ order, signal, emailSent: order.email_status === 'sent', isFirstPurchase: db.isFirstPaidSignalOrder(order) }));
    }
    return res.send(views.successPage({ order: null, signal: null }));
  } catch (e) {
    console.error('Success page error:', e.message);
    return res.send(views.successPage({ order: null, signal: null }));
  }
});

// Durable unlock link (also sent in the buyer email).
app.get('/unlock/:token', (req, res) => {
  const order = db.getOrderByToken(req.params.token);
  const signal = order ? db.getSignal(order.signal_id) : null;
  if (order && order.status === 'paid') {
    try {
      const existing = JSON.parse(req.cookies.fp_unlocks || '[]');
      const merged = [...new Set([...existing, order.access_token])];
      res.cookie('fp_unlocks', JSON.stringify(merged), { httpOnly: true, maxAge: 365 * 24 * 60 * 60 * 1000, path: '/' });
    } catch (_) { /* ignore */ }
  }
  res.send(views.unlockPage({ order, signal, isFirstPurchase: order && order.status === 'paid' ? db.isFirstPaidSignalOrder(order) : false }));
});

// --- Stealth Mode tokens (owner order 2026-12-28) --------------------------
// Stealth tokens are minted ON the customer's own download page
// (option 2 — no token ever travels by email). A token is a pure
// checksum over the MT4 account number (src/stealth-token.js, the
// same math as the Executor EA and the owner's minting tool), so the
// site stores only the account numbers a buyer minted for and
// recomputes the token on every render. Entitlement: a PAID $99
// stealth add-on order for the buyer's email, the add-on order's own
// page, or an active membership. The Bridge licence covers up to
// three MT4 accounts, so minting is capped at three per buyer.
const STEALTH_MAX_ACCOUNTS = 3;

function parseStealthAccount(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!/^\d{1,12}$/.test(s)) return null;
  const n = Number(s);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

// Stealth section data for a purchaser download page, or null when
// the page carries no Stealth section (non-Bridge products).
function stealthForIndicatorOrder(order) {
  if (!order || (order.product !== 'bridge' && order.product !== 'stealth')) return null;
  const entitled = order.product === 'stealth' || db.hasPaidStealthOrder(order.buyer_email);
  const data = { entitled, formAction: `/download/${order.access_token}/stealth-token`, mints: [] };
  if (entitled) {
    data.mints = db.listStealthMints(order.buyer_email, 'P')
      .map((m) => ({ account: m.account, token: stealthToken.mintStealthToken(m.account, 'P') }));
  } else {
    data.buyForm = `<form class="indicator-order-form" data-product="stealth">
        <input type="text" name="name" placeholder="Your name" value="${views.esc(order.buyer_name || '')}" required>
        <input type="email" name="email" placeholder="Your email" value="${views.esc(order.buyer_email || '')}" required>
        <button type="submit" class="btn btn-gold">Add Stealth Mode — $99</button>
        <p class="form-hint">One-time purchase. You will be taken to secure Stripe Checkout. After payment, come back to this page and create your Stealth token here.</p>
      </form>`;
  }
  return data;
}

// Stealth section data for the member Bridge page: the member token
// for the month the current paid period ends.
function stealthForMember(sub) {
  const expiry = stealthToken.memberExpiryYYYYMM(sub.current_period_end);
  const mints = db.listStealthMints(sub.email, 'M')
    .map((m) => ({ account: m.account, token: stealthToken.mintStealthToken(m.account, 'M', expiry) }));
  return { entitled: true, formAction: `/bridge/${sub.access_token}/stealth-token`, mints };
}

// Shared mint validation: returns an error string, or null when the
// account may be recorded. Re-minting an existing account is fine.
function stealthMintError(email, kind, account) {
  if (account === null) return 'Enter a valid MT4 account number (digits only).';
  const existing = db.listStealthMints(email, kind);
  if (existing.some((m) => m.account === account)) return null;
  if (existing.length >= STEALTH_MAX_ACCOUNTS) {
    return 'Your Bridge licence covers up to three MT4 accounts — all three already have a token.';
  }
  return null;
}

// --- Personal robot builds (auto-compile delivery, 2026-12-28) -----------
// Bridge buyers and members enter their MT4 account numbers (up to
// three) on their download page / Bridge page; the site queues ONE
// robot-build job per customer (src/db.js), the VPS compile worker
// builds the robot for those accounts, and the site emails it. The
// form lives beside the Stealth section on both pages.

// Parse the three account fields of the robot form. Returns
// { accounts: [n, ...] } or { error }.
function parseRobotAccounts(body) {
  const accounts = [];
  for (const field of ['account1', 'account2', 'account3']) {
    const s = String((body && body[field]) == null ? '' : body[field]).trim();
    if (!s) continue;
    const n = parseStealthAccount(s);
    if (n === null) return { error: 'Account numbers are digits only — check the numbers and try again.' };
    if (!accounts.includes(n)) accounts.push(n);
  }
  if (!accounts.length) return { error: 'Enter at least one MT4 account number.' };
  return { accounts };
}

// Robot section data for a purchaser download page — Bridge orders
// only (the robot is a Bridge deliverable).
function robotForIndicatorOrder(order) {
  if (!order || order.product !== 'bridge') return null;
  return {
    formAction: `/download/${order.access_token}/robot`,
    job: db.getLatestRobotBuild(order.buyer_email, 'purchase'),
  };
}

// Robot section data for the member Bridge page. The job carries the
// member's current paid period end — the worker derives the licence
// expiry from it, the same period end the member Stealth token uses.
function robotForMember(sub) {
  return {
    formAction: `/bridge/${sub.access_token}/robot`,
    job: db.getLatestRobotBuild(sub.email, 'member'),
  };
}

// --- indicator downloads (token-gated, zip packages only) -----------------
// Durable download page for a paid indicator order (also emailed to the
// buyer). Lists one download link per zip package the order includes.
app.get('/download/:token', (req, res) => {
  const order = db.getIndicatorOrderByToken(req.params.token);
  if (!order || order.status !== 'paid') {
    return res.status(404).send(views.indicatorDownloadPage({ order: null }));
  }
  res.send(views.indicatorDownloadPage({
    order, stealth: stealthForIndicatorOrder(order), robot: robotForIndicatorOrder(order),
  }));
});

// Queue (or update) the buyer's personal robot build from the
// account numbers on their download page. Bridge orders only.
app.post('/download/:token/robot', (req, res) => {
  const order = db.getIndicatorOrderByToken(req.params.token);
  if (!order || order.status !== 'paid' || order.product !== 'bridge') {
    return res.status(404).send(views.indicatorDownloadPage({ order: null }));
  }
  const parsed = parseRobotAccounts(req.body);
  if (parsed.error) {
    return res.status(400).send(views.indicatorDownloadPage({
      order, stealth: stealthForIndicatorOrder(order),
      robot: { ...robotForIndicatorOrder(order), error: parsed.error },
    }));
  }
  db.queueRobotBuild({
    email: order.buyer_email, buyerName: order.buyer_name, kind: 'purchase', accounts: parsed.accounts,
  });
  res.redirect(`/download/${order.access_token}`);
});

// Mint a purchase Stealth token from the buyer's own download page
// (Bridge purchasers with the $99 add-on, and the add-on order's own
// page). The token is recomputed and shown by the page render after
// the redirect — it is never emailed and never stored.
app.post('/download/:token/stealth-token', (req, res) => {
  const order = db.getIndicatorOrderByToken(req.params.token);
  if (!order || order.status !== 'paid' || (order.product !== 'bridge' && order.product !== 'stealth')) {
    return res.status(404).send(views.indicatorDownloadPage({ order: null }));
  }
  const data = stealthForIndicatorOrder(order);
  if (!data.entitled) {
    return res.status(403).send(views.indicatorDownloadPage({
      order, stealth: { ...data, error: 'Stealth Mode is not active for this purchase yet — add it first, then create your token.' },
    }));
  }
  const account = parseStealthAccount(req.body && req.body.account);
  const err = stealthMintError(order.buyer_email, 'P', account);
  if (err) {
    return res.status(400).send(views.indicatorDownloadPage({ order, stealth: { ...data, error: err } }));
  }
  db.addStealthMint({ buyerEmail: order.buyer_email, account, kind: 'P' });
  res.redirect(`/download/${order.access_token}`);
});

// Serve one zip package. The product id is checked against the
// order (a single-indicator order downloads only its own package; a
// bundle downloads either), and the filename comes from a whitelist in
// src/indicators.js — never from the request — so no other file, and
// never the .mq4 source, can be reached through this route.
app.get('/download/:token/:product', (req, res) => {
  const order = db.getIndicatorOrderByToken(req.params.token);
  if (!order || order.status !== 'paid') {
    return res.status(404).send('Download not found. If you paid for an indicator, check your confirmation email for the correct link.');
  }
  const productId = req.params.product;
  const allowed = order.product === 'bundle'
    ? ['flr', 'fbpi', 'cheatsheet'].includes(productId)
    : order.product === productId;
  if (!allowed) return res.status(404).send('Download not found.');
  // The FLR - FBPI Cheat Sheet is baked into the code (src/cheat-sheet.js),
  // not a zip on disk: bundle orders only, served from the baked data,
  // exactly like the course files. A single-indicator order never
  // reaches this branch — 'cheatsheet' is not its product id.
  if (productId === 'cheatsheet') {
    const sheet = indicators.cheatSheet;
    const buf = sheet.sheetBuffer();
    res.setHeader('Content-Type', sheet.CONTENT_TYPE);
    res.setHeader('Content-Disposition', `attachment; filename="${sheet.DOWNLOAD_FILENAME}"`);
    res.setHeader('Content-Length', buf.length);
    return res.end(buf);
  }
  const fullPath = indicators.downloadPath(productId);
  if (!fullPath) {
    return res.status(404).send('This download is not available yet. Please contact Forex Pulse — your payment is recorded and the file will be sent to you.');
  }
  const filename = indicators.PRODUCTS[productId].file;
  res.download(fullPath, filename, (err) => {
    if (err && !res.headersSent) res.status(404).send('Download not available. Please try again or contact Forex Pulse.');
  });
});

// --- course downloads (token-gated, baked-in package files) ---------------
// Durable download page for a paid course order (also emailed to the
// buyer). Lists one download link per file in the package.
app.get('/course/:token', (req, res) => {
  const order = db.getCourseOrderByToken(req.params.token);
  if (!order || order.status !== 'paid') {
    return res.status(404).send(views.courseDownloadPage({ order: null }));
  }
  res.send(views.courseDownloadPage({ order }));
});

// Serve one package file. The file key is checked against the fixed
// package list in src/course.js ('app' or 'book') — never a path from
// the request — and the bytes come from the baked-in data modules, so
// nothing else on disk can be reached through this route. The paid
// order is re-checked on every hit, exactly like the indicator and
// calculator downloads.
app.get('/course/:token/:file', (req, res) => {
  const order = db.getCourseOrderByToken(req.params.token);
  if (!order || order.status !== 'paid') {
    return res.status(404).send('Download not found. If you paid for the course, check your confirmation email for the correct link.');
  }
  const file = course.fileByKey(req.params.file);
  if (!file) return res.status(404).send('Download not found.');
  const buf = file.buffer();
  res.setHeader('Content-Type', file.contentType);
  res.setHeader('Content-Disposition', `attachment; filename="${file.filename}"`);
  res.setHeader('Content-Length', buf.length);
  res.end(buf);
});

// --- 20 Pip Challenge Instructional Guide (token-gated, baked-in PDF) ----
// Owner order 2027-01-01: the guide is a customer/subscriber file —
// it is linked at the top of the buyer download page and the member
// Bridge page and served from the baked-in data module
// (src/challenge-guide.js), never from a public URL. The gate accepts
// an active subscriber's personal token or ANY paid order's token
// (signal, indicator or course); the access is re-checked on every
// hit, exactly like the course and Bridge routes, so a lapsed member
// and an unpaid order are refused the same way.
function challengeGuideAccess(token) {
  if (!token) return false;
  if (activeSubscriberForToken(token)) return true;
  const order = db.getOrderByToken(token);
  if (order && order.status === 'paid') return true;
  const indicatorOrder = db.getIndicatorOrderByToken(token);
  if (indicatorOrder && indicatorOrder.status === 'paid') return true;
  const courseOrder = db.getCourseOrderByToken(token);
  if (courseOrder && courseOrder.status === 'paid') return true;
  return false;
}

app.get('/challenge-guide/:token', (req, res) => {
  if (!challengeGuideAccess(req.params.token)) {
    return res.status(404).send('Download not found. If you are a customer or subscriber, check your email for the correct link.');
  }
  const buf = challengeGuide.guideBuffer();
  res.setHeader('Content-Type', challengeGuide.CONTENT_TYPE);
  res.setHeader('Content-Disposition', `attachment; filename="${challengeGuide.DOWNLOAD_FILENAME}"`);
  res.setHeader('Content-Length', buf.length);
  return res.end(buf);
});

// --- member Bridge download (token-gated, subscription re-checked) -------
// The Bridge is free with the $199/month membership (owner order
// 2026-12-28), so an active subscriber's personal token — the same one
// behind /s/:token — also opens the Bridge package download. No
// purchase order is involved. Access is re-checked on every hit,
// exactly like the course routes: a cancelled subscription keeps the
// download only to the end of the paid period, then both routes
// refuse. Only the Bridge zip is served, through the whitelist in
// src/indicators.js — never a path from the request. A purchase token
// (signal, indicator or course) is not a subscriber token and gains
// nothing here, and a subscriber token opens no indicator or course
// download (those routes check their own order tables only).
function activeSubscriberForToken(token) {
  const sub = db.getSubscriberByToken(token);
  return sub && db.subscriberHasAccess(sub) ? sub : null;
}

// Durable download page for an active subscriber (also emailed to the
// member in the subscription welcome email). Lists the Bridge package
// and its contents.
app.get('/bridge/:token', (req, res) => {
  const sub = activeSubscriberForToken(req.params.token);
  if (!sub) {
    return res.status(404).send(views.memberBridgeDownloadPage({ subscriber: null }));
  }
  res.send(views.memberBridgeDownloadPage({
    subscriber: sub, stealth: stealthForMember(sub), robot: robotForMember(sub),
    referral: referralForMember(sub),
  }));
});

// Queue (or update) the member's personal robot build from the
// account numbers on their Bridge page. Same access rule as the page
// itself; the job carries the current paid period end as its expiry.
app.post('/bridge/:token/robot', (req, res) => {
  const sub = activeSubscriberForToken(req.params.token);
  if (!sub) {
    return res.status(404).send(views.memberBridgeDownloadPage({ subscriber: null }));
  }
  const parsed = parseRobotAccounts(req.body);
  if (parsed.error) {
    return res.status(400).send(views.memberBridgeDownloadPage({
      subscriber: sub, stealth: stealthForMember(sub),
      robot: { ...robotForMember(sub), error: parsed.error },
      referral: referralForMember(sub),
    }));
  }
  db.queueRobotBuild({
    email: sub.email, kind: 'member', accounts: parsed.accounts, expiry: sub.current_period_end || null,
  });
  res.redirect(`/bridge/${sub.access_token}`);
});

// Mint a member Stealth token from the member's own Bridge page.
// Same access rule as the page itself — a lapsed member gets the
// same 404 and can mint nothing. The token carries the month the
// current paid period ends, so it dies with the membership month.
app.post('/bridge/:token/stealth-token', (req, res) => {
  const sub = activeSubscriberForToken(req.params.token);
  if (!sub) {
    return res.status(404).send(views.memberBridgeDownloadPage({ subscriber: null }));
  }
  const account = parseStealthAccount(req.body && req.body.account);
  const err = stealthMintError(sub.email, 'M', account);
  if (err) {
    return res.status(400).send(views.memberBridgeDownloadPage({
      subscriber: sub, stealth: { ...stealthForMember(sub), error: err },
      referral: referralForMember(sub),
    }));
  }
  db.addStealthMint({ buyerEmail: sub.email, account, kind: 'M' });
  res.redirect(`/bridge/${sub.access_token}`);
});

// Serve the Bridge zip package to an active subscriber. The filename
// comes from src/indicators.js (PRODUCTS.bridge), never from the
// request, so nothing else in downloads/ can be reached through here.
app.get('/bridge/:token/download', (req, res) => {
  const sub = activeSubscriberForToken(req.params.token);
  if (!sub) {
    return res.status(404).send('Download not found. If you are a subscriber, check your welcome email for the correct link.');
  }
  const fullPath = indicators.downloadPath('bridge');
  if (!fullPath) {
    return res.status(404).send('This download is not available yet. Please contact Forex Pulse — your subscription is recorded and the file will be sent to you.');
  }
  res.download(fullPath, indicators.PRODUCTS.bridge.file, (err) => {
    if (err && !res.headersSent) res.status(404).send('Download not available. Please try again or contact Forex Pulse.');
  });
});

// --- member Forex 5 PM Rule board (token-gated, subscription re-checked) --
// Owner order 2026-12-29: the Forex 5 PM Rule board is a member
// benefit on the same rails as the Bridge page — an active
// subscriber's personal token opens it, re-checked on every hit
// (page and data alike); anyone else gets the not-found page / 404.
// The board holds the member's OWN reads (direction, key levels,
// setup, read state for the 16 pairs) for one session date per row
// in member_boards; it never shows another member's board or the
// owner's. Entries are sanitized here before saving: only the 16
// pairs, only the three directions, short text fields, and a pair
// counts as read only with a direction, levels and a setup present.
const BOARD_PAIRS = views.BOARD_PAIRS;
function boardDateOk(s) {
  return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
}
function sanitizeBoardEntries(input) {
  const out = {};
  if (!input || typeof input !== 'object') return out;
  for (const pair of BOARD_PAIRS) {
    const e = input[pair];
    if (!e || typeof e !== 'object') continue;
    const dir = ['BUY', 'SELL', 'NO TRADE'].includes(e.dir) ? e.dir : '';
    const levels = String(e.levels || '').slice(0, 200);
    const setup = String(e.setup || '').slice(0, 200);
    const read = e.read === true && dir !== '' && levels.trim() !== '' && setup.trim() !== '';
    out[pair] = { dir, levels, setup, read };
  }
  return out;
}

app.get('/bridge/:token/board', (req, res) => {
  const sub = activeSubscriberForToken(req.params.token);
  if (!sub) {
    return res.status(404).send(views.memberBoardPage({ subscriber: null }));
  }
  res.send(views.memberBoardPage({ subscriber: sub }));
});

app.get('/bridge/:token/board/data', (req, res) => {
  const sub = activeSubscriberForToken(req.params.token);
  if (!sub) return res.status(404).json({ error: 'not_found' });
  const date = req.query.date;
  if (!boardDateOk(date)) return res.status(400).json({ error: 'bad_date' });
  res.json({ date, entries: db.getMemberBoard(sub.id, date) || {} });
});

app.post('/bridge/:token/board/data', (req, res) => {
  const sub = activeSubscriberForToken(req.params.token);
  if (!sub) return res.status(404).json({ error: 'not_found' });
  const body = req.body || {};
  if (!boardDateOk(body.date)) return res.status(400).json({ error: 'bad_date' });
  const saved = db.saveMemberBoard(sub.id, body.date, sanitizeBoardEntries(body.entries));
  res.json({ date: body.date, entries: saved || {} });
});

// --- first-purchase bonus download (Forex Pulse Profit Calculator) -------
// Token-gated like the indicator downloads: the token is the paid signal
// order's access_token, and the first-purchase rule is re-checked here
// on every request — a repeat buyer gets a 404 even with a valid token
// from a later order, and the file has no public direct URL. The file
// is served only when it is present in downloads/; until it is
// published there, a first-time buyer sees a "not available yet" message
// instead of a broken download.
app.get('/calculator/:token', (req, res) => {
  const order = db.getOrderByToken(req.params.token);
  // A monthly subscriber reaches this same gated route with their
  // personal token when the subscription granted them the calculator
  // (decided once per email ever at activation — src/subscriptions.js).
  // The order side is unchanged, and isFirstPaidSignalOrder now also
  // refuses an email that already holds a subscription grant, so the
  // calculator can never be granted twice across the two paths.
  const sub = !order ? db.getSubscriberByToken(req.params.token) : null;
  const eligible = (order && order.status === 'paid' && db.isFirstPaidSignalOrder(order))
    || (sub && sub.calculator_granted === 1);
  if (!eligible) {
    return res.status(404).send('Download not found. The Forex Pulse Profit Calculator is free with your first $20 signal purchase — if this was your first purchase, use the download link from your success page or unlock link.');
  }
  const fullPath = path.join(indicators.DOWNLOADS_DIR, CALCULATOR_FILE);
  if (!indicators.filePresent(CALCULATOR_FILE)) {
    return res.status(404).send('This download is not available yet. Please contact Forex Pulse — your payment is recorded and the file will be sent to you.');
  }
  res.download(fullPath, CALCULATOR_FILE, (err) => {
    if (err && !res.headersSent) res.status(404).send('Download not available. Please try again or contact Forex Pulse.');
  });
});

// --- free download: 4xPulse 20 Pip Challenge workbook ----------------------
// The site's first free offer (owner order 2026-12-19): anyone can
// download the Challenge workbook — no token, no email gate, no login,
// deliberately unlike the token-gated calculator bonus above. The file
// itself is baked into src/challenge-workbook.js as base64 (the codebase
// pattern for binary assets, since code snapshots are UTF-8 only) and
// served from this one clean public route; the download filename is the
// workbook's real name, "4xPulse 20 Pip Challenge.xlsx".
app.get('/downloads/4xpulse-20-pip-challenge.xlsx', (req, res) => {
  const buf = challengeWorkbook.workbookBuffer();
  res.setHeader('Content-Type', challengeWorkbook.XLSX_CONTENT_TYPE);
  res.setHeader('Content-Disposition', `attachment; filename="${challengeWorkbook.DOWNLOAD_FILENAME}"`);
  res.setHeader('Content-Length', buf.length);
  res.end(buf);
});

// --- free download: 4XP Tools (owner order 2026-12-29) ----------------------
// Second free offer: anyone can download the 4XP Tools page — no token,
// no email gate, no login, same as the Challenge above. The file itself
// is baked into src/xp-tools.js as base64 (the codebase pattern for
// shipped assets, since code snapshots are UTF-8 only) and served from
// this one clean public route; the download filename is "4XP Tools.html".
app.get('/downloads/4xp-tools.html', (req, res) => {
  const buf = xpTools.toolsBuffer();
  res.setHeader('Content-Type', xpTools.HTML_CONTENT_TYPE);
  res.setHeader('Content-Disposition', `attachment; filename="${xpTools.DOWNLOAD_FILENAME}"`);
  res.setHeader('Content-Length', buf.length);
  res.end(buf);
});

// Third free offer (owner order 2026-12-30): the Introduction to MT4
// page — an original plain-language beginner tool, baked into
// src/mt4-intro.js as base64 and served from this public route, no
// token, no email gate, no login, same as the offers above. The
// homepage card sits directly under the MT4 Bridge section, right
// above Tech Support.
app.get('/downloads/introduction-to-mt4.html', (req, res) => {
  const buf = mt4Intro.introBuffer();
  res.setHeader('Content-Type', mt4Intro.HTML_CONTENT_TYPE);
  res.setHeader('Content-Disposition', `attachment; filename="${mt4Intro.DOWNLOAD_FILENAME}"`);
  res.setHeader('Content-Length', buf.length);
  res.end(buf);
});

// --- the FLR - FBPI Cheat Sheet picture (owner order 2026-12-31) -----------
// The owner's own screenshot of the session board, used AS IS — the
// photo itself never changes; it is shown on the homepage directly
// under the FLR + FBPI bundle card, inside a navy-and-gold frame.
// Nothing else on the page changes. Baked into src/cheat-sheet-image.js
// as base64 (the codebase pattern for shipped assets) and served
// inline from this one public route — it is a page picture, not a
// download, so no Content-Disposition.
app.get('/flr-fbpi-cheat-sheet.jpg', (req, res) => {
  const buf = cheatSheetImage.imageBuffer();
  res.setHeader('Content-Type', cheatSheetImage.CONTENT_TYPE);
  res.setHeader('Content-Length', buf.length);
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.end(buf);
});



// --- owner routes ----------------------------------------------------------
app.get('/owner/login', (req, res) => {
  if (auth.ownerLoggedIn(req)) return res.redirect('/owner');
  res.send(views.ownerLoginPage(null));
});

app.post('/owner/login', (req, res) => {
  if (auth.passcodeOk(req.body.passcode)) {
    res.cookie('fp_owner', auth.makeOwnerCookie(), { httpOnly: true, maxAge: 12 * 60 * 60 * 1000, path: '/' });
    return res.redirect('/owner');
  }
  res.status(401).send(views.ownerLoginPage('Incorrect passcode. Try again.'));
});

app.get('/owner/logout', (req, res) => {
  res.clearCookie('fp_owner', { path: '/' });
  res.redirect('/');
});

app.get('/owner', auth.requireOwner, async (req, res) => {
  const allSignals = db.listSignals();
  // Today's finished signals per pair, for the daily summary (New York day).
  const todayStats = {};
  for (const s of allSignals) {
    if ((s.status === 'won' || s.status === 'lost') && s.closed_at && isToday(s.closed_at)) {
      todayStats[s.pair] = todayStats[s.pair] || { won: 0, lost: 0 };
      todayStats[s.pair][s.status === 'won' ? 'won' : 'lost'] += 1;
    }
  }
  // Store health must never break the Owner page — a failed check just
  // shows as unavailable in the view.
  let storeHealth = null;
  try {
    storeHealth = await health.getStoreHealth({ stripe, mail, db, notify });
  } catch (e) { console.error('Store health failed:', e.message); }
  res.send(views.ownerPage({
    signals: allSignals,
    orders: db.listOrders(),
    indicatorOrders: db.listIndicatorOrders(),
    courseOrders: db.listCourseOrders(),
    leads: db.listLeads(),
    alertSubscribers: db.listAlertSubscribers(),
    subscribers: db.listSubscribers(),
    affiliates: db.listReferralAffiliates(),
    pairStats: db.pairWinLoss(),
    todayPairStats: todayStats,
    // Owner-only auto-built daily summary (same builder as the public
    // "Today" card, but with per-pair win/loss for finished signals).
    // No live prices here, so open-signal pips read null — the Owner
    // page shows direction and levels, never the public locked view.
    dailySummary: buildSummary(allSignals, {}),
    storeHealth,
    smtpConfigured: mail.smtpConfigured(),
    fiveNineDrafts: db.listFiveNineDrafts(),
    fiveNineAutoPublish: db.getSetting('five_nine_auto_publish') === 'on',
    tp3Recommendations: db.listTp3Recommendations(),
    tp3RecommendationOwnerEmails: db.listAllTp3RecommendationOwnerEmails(),
    levelHitEmails: db.listAllLevelHitEmails(),
    appAnnouncements: db.getLatestAppAnnouncements(),
    supportMasterToken: supportMasterToken(),
    // Stealth master token: computed at render, Owner page only —
    // never stored, never logged, never on any other page.
    stealthMasterToken: stealthToken.mintMasterToken(),
    // Robot build jobs (auto-compile delivery): account numbers are
    // masked by the view — the full numbers never render on a page.
    robotBuilds: db.listRobotBuilds(50),
    notice: req.query.notice || null,
    error: req.query.error || null,
  }));
});

// Owner-only Stealth mint box (support cases): mint a purchase or
// member token for one customer account and show it once on the
// result page. The token is never stored or logged.
app.post('/owner/stealth-mint', auth.requireOwner, (req, res) => {
  const account = parseStealthAccount(req.body && req.body.account);
  if (account === null) {
    return res.status(400).send(views.ownerStealthMintPage({ error: 'Enter a valid MT4 account number (digits only).' }));
  }
  const kind = req.body && req.body.kind === 'M' ? 'M' : 'P';
  if (kind === 'M') {
    const expiry = Number(String(req.body.month || '').trim());
    if (!stealthToken.validYyyymm(expiry)) {
      return res.status(400).send(views.ownerStealthMintPage({ error: 'Member tokens need the last valid month as YYYYMM (e.g. 202701).' }));
    }
    return res.send(views.ownerStealthMintPage({
      account, kind, expiry, token: stealthToken.mintStealthToken(account, 'M', expiry),
    }));
  }
  res.send(views.ownerStealthMintPage({
    account, kind, expiry: 0, token: stealthToken.mintStealthToken(account, 'P'),
  }));
});

function validSignalInput(direction, pair, entry, tp, sl) {
  if (!prices.PAIRS.some((p) => p.pair === pair)) return 'Unknown pair.';
  const e = Number(entry), t = Number(tp), s = Number(sl);
  if (![e, t, s].every((v) => Number.isFinite(v) && v > 0)) return 'Entry, take profit and stop loss must be positive numbers.';
  if (direction === 'BUY' && !(t > e && s < e)) return 'For a BUY, take profit must be above entry and stop loss below entry.';
  if (direction === 'SELL' && !(t < e && s > e)) return 'For a SELL, take profit must be below entry and stop loss above entry.';
  return null;
}

app.post('/owner/signals', auth.requireOwner, (req, res) => {
  const { direction, pair, entry, take_profit, stop_loss } = req.body;
  const err = validSignalInput(direction, pair, entry, take_profit, stop_loss);
  if (err) return res.redirect(`/owner?error=${encodeURIComponent(err)}`);
  const signal = db.createSignal({ pair, direction, entry: Number(entry), takeProfit: Number(take_profit), stopLoss: Number(stop_loss) });
  // 6 PM notice to Telegram + Discord (direction-free; see src/notify.js),
  // plus the unlocked email to every active monthly subscriber.
  // Fire and forget — a notice failure must never block posting the signal.
  announceNewSignal(signal);
  res.redirect('/owner?notice=' + encodeURIComponent(`${direction} signal for ${pair} posted.`));
});

// Owner-only: announce the installable app to Telegram + Discord with
// one fixed message (src/notify.js postAppAnnouncement). Sent only on
// this deliberate press — every press posts again and is recorded per
// channel in app_announcements, with the last result shown in the
// Owner view under the button. Never part of the automatic signal
// notice flow, and never on a public page.
app.post('/owner/announce-app', auth.requireOwner, async (req, res) => {
  const r = await notify.postAppAnnouncement();
  const word = (s) => (s === 'sent' ? 'posted' : s === 'not_configured' ? 'not configured' : 'FAILED');
  res.redirect('/owner?notice=' + encodeURIComponent(`App announcement — Telegram: ${word(r.telegram)} · Discord: ${word(r.discord)}.`));
});

// --- Manual closing ----------------------------------------------------------
// A Five Nine Entry signal the automatic rules have not decided is
// closed ONLY here, by hand. Legacy signals can be closed here too.
// Only the FIRST open -> won/lost/closed transition does anything: a
// repeated click on a finished signal changes nothing. The close also
// cancels any unsent TP3 recommendation for the signal.
// No closing email is created or sent to buyers (owner order,
// 2026-12-21): an email announcing the result would tell the buyer the
// pair finished — the same leak as a TP3/flip email. Buyers see the
// result in the public Performance Log on the website.
function manualClose(status) {
  return async (req, res) => {
    const signal = db.getSignal(Number(req.params.id));
    if (!signal) return res.redirect('/owner?error=' + encodeURIComponent('Signal not found.'));
    if (signal.status !== 'open') {
      return res.redirect('/owner?notice=' + encodeURIComponent(`${signal.pair} is already ${signal.status} — nothing changed.`));
    }
    db.setSignalStatus(signal.id, status);
    tp3Recommendations.cancelForManualClose(signal.id);
    const word = status === 'closed' ? 'closed' : `marked ${status}`;
    return res.redirect('/owner?notice=' + encodeURIComponent(`${signal.pair} ${word}. No buyer email is sent — the result shows in the Performance Log.`));
  };
}
app.post('/owner/signals/:id/close', auth.requireOwner, manualClose('closed'));
app.post('/owner/signals/:id/won', auth.requireOwner, manualClose('won'));
app.post('/owner/signals/:id/lost', auth.requireOwner, manualClose('lost'));


app.post('/owner/tp3-recommendations/:id/release', auth.requireOwner, async (req, res) => {
  const row = await tp3Recommendations.release(Number(req.params.id));
  if (!row) return res.redirect('/owner?error=' + encodeURIComponent('TP3 close recommendation not found.'));
  const msg = row.status === 'ready'
    ? 'TP3 close recommendation released. No customer email is sent on a release — only the private Owner email (check its rows: pending or failed has NOT sent).'
    : `TP3 close recommendation is ${row.status} — nothing was sent by this action.`;
  return res.redirect('/owner?notice=' + encodeURIComponent(msg));
});
// Private Owner TP3 email resends: one recipient row, or every unsent
// configured recipient for a released recommendation. Sent rows are
// never resent, and queued/held/cancelled recommendations send nothing.
app.post('/owner/tp3-recommendation-owner-emails/:id/resend', auth.requireOwner, async (req, res) => {
  const before = db.getTp3RecommendationOwnerEmail(Number(req.params.id));
  if (!before) return res.redirect('/owner?error=' + encodeURIComponent('Owner TP3 email not found.'));
  if (before.status === 'sent') return res.redirect('/owner?notice=' + encodeURIComponent('That Owner TP3 email was already sent — it was not sent again.'));
  const after = await tp3Recommendations.resendOwnerEmail(before.id);
  const msg = after && after.status === 'sent' ? 'Owner TP3 email sent.'
    : `Owner TP3 email still ${after ? after.status : 'pending'} — it has NOT sent.`;
  return res.redirect('/owner?notice=' + encodeURIComponent(msg));
});
app.post('/owner/tp3-recommendations/:id/owner-email/resend', auth.requireOwner, async (req, res) => {
  const row = db.getTp3Recommendation(Number(req.params.id));
  if (!row) return res.redirect('/owner?error=' + encodeURIComponent('TP3 close recommendation not found.'));
  if (row.status !== 'ready') return res.redirect('/owner?notice=' + encodeURIComponent('The private Owner email sends only when a TP3 recommendation is released — nothing was sent.'));
  const rows = await tp3Recommendations.resendOwnerEmails(row.id);
  const msg = !rows.length
    ? 'Owner TP3 email still pending — it has NOT sent (owner email not configured).'
    : rows.every((r) => r.status === 'sent')
      ? 'Owner TP3 email sent to every configured Owner address.'
      : 'Check the Owner email rows: pending or failed has NOT sent.';
  return res.redirect('/owner?notice=' + encodeURIComponent(msg));
});

// Private Owner price-hit email resends (Five Nine level tracking):
// one recipient row, or every configured recipient for one hit level
// of one signal (the second also picks up recipients configured after
// the hit). Sent rows are never resent. Owner-only — a hit email never
// goes to a buyer.
app.post('/owner/level-hit-emails/:id/resend', auth.requireOwner, async (req, res) => {
  const before = db.getLevelHitEmail(Number(req.params.id));
  if (!before) return res.redirect('/owner?error=' + encodeURIComponent('Price-hit Owner email not found.'));
  if (before.status === 'sent') return res.redirect('/owner?notice=' + encodeURIComponent('That price-hit Owner email was already sent — it was not sent again.'));
  const after = await levelHitEmails.resendEmail(before.id);
  const msg = after && after.status === 'sent' ? 'Price-hit Owner email sent.'
    : `Price-hit Owner email still ${after ? after.status : 'pending'} — it has NOT sent.`;
  return res.redirect('/owner?notice=' + encodeURIComponent(msg));
});
app.post('/owner/signals/:id/level-hits/:level/resend', auth.requireOwner, async (req, res) => {
  const signal = db.getSignal(Number(req.params.id));
  const level = String(req.params.level || '');
  if (!signal) return res.redirect('/owner?error=' + encodeURIComponent('Signal not found.'));
  if (!['tp1', 'tp2', 'sl'].includes(level)) return res.redirect('/owner?error=' + encodeURIComponent('Unknown price-hit level.'));
  const hitAt = level === 'tp1' ? signal.tp1_hit_at : level === 'tp2' ? signal.tp2_hit_at : signal.sl_hit_at;
  if (!hitAt) return res.redirect('/owner?notice=' + encodeURIComponent('That level has not been hit yet — nothing was sent.'));
  const rows = await levelHitEmails.notifyHit(signal.id, level);
  const msg = !rows.length
    ? 'Price-hit Owner email still pending — it has NOT sent (owner email not configured).'
    : rows.every((r) => r.status === 'sent')
      ? 'Price-hit Owner email sent to every configured Owner address.'
      : 'Check the price-hit email rows: pending or failed has NOT sent.';
  return res.redirect('/owner?notice=' + encodeURIComponent(msg));
});

// --- Five Nine Entry drafts (Owner view only) -------------------------------
// Publish keeps the site rule: D1 only, and only a pair the public page
// already carries (publishBlockReason says why in plain words). A valid
// draft publishes once — a second click returns the same signal with no
// duplicate and no second notice — and the first publish posts exactly
// like a hand-typed signal: locked $20 signal, NEW until midnight New
// York, and the same pair-only Telegram / Discord / email notice.
// Auto-publish switch (owner's order, 2026-12-30): one persistent
// setting, flipped only here on the Owner page. ON means every new
// Five Nine Entry draft publishes itself on arrival (see the ingest
// route); it stays on until he turns it off. Default is OFF.
app.post('/owner/five-nine-entry/auto-publish', auth.requireOwner, (req, res) => {
  const on = !!(req.body && req.body.auto_publish === 'on');
  db.setSetting('five_nine_auto_publish', on ? 'on' : 'off');
  return res.redirect('/owner?notice=' + encodeURIComponent(on
    ? 'Auto-publish is ON — each new Five Nine Entry draft will publish itself the moment it arrives.'
    : 'Auto-publish is OFF — drafts wait for your Publish or Discard click.'));
});

app.post('/owner/five-nine-entry/:id/publish', auth.requireOwner, (req, res) => {
  const draft = db.getFiveNineDraft(Number(req.params.id));
  if (!draft) return res.redirect('/owner?error=' + encodeURIComponent('Draft not found.'));
  if (draft.status === 'published') {
    return res.redirect('/owner?notice=' + encodeURIComponent('That draft is already published — nothing was posted again.'));
  }
  const block = fiveNine.publishBlockReason(draft);
  if (block) return res.redirect('/owner?error=' + encodeURIComponent(block));
  const { signal, created } = db.publishFiveNineDraft(draft.id, fiveNine.publicPair(draft.pair));
  if (!signal) return res.redirect('/owner?error=' + encodeURIComponent('That draft could not be published.'));
  if (created) {
    announceNewSignal(signal);
  }
  return res.redirect('/owner?notice=' + encodeURIComponent(`${signal.pair} D1 signal published from the Five Nine Entry draft.`));
});

app.post('/owner/five-nine-entry/:id/discard', auth.requireOwner, (req, res) => {
  const out = db.discardFiveNineDraft(Number(req.params.id));
  if (!out) return res.redirect('/owner?error=' + encodeURIComponent('Draft not found.'));
  const msg = out.deleted
    ? 'Draft discarded and deleted for good.'
    : 'Only a waiting draft can be discarded — nothing changed.';
  return res.redirect('/owner?notice=' + encodeURIComponent(msg));
});
app.post('/owner/signals/:id/delete', auth.requireOwner, (req, res) => {
  db.deleteSignal(Number(req.params.id));
  res.redirect('/owner');
});

app.post('/owner/orders/:id/resend', auth.requireOwner, async (req, res) => {
  const order = db.getOrder(Number(req.params.id));
  if (!order) return res.redirect('/owner?error=' + encodeURIComponent('Order not found.'));
  if (order.status !== 'paid') return res.redirect('/owner?error=' + encodeURIComponent('Only paid orders can be emailed.'));
  await sendUnlockEmailForOrder(order);
  const after = db.getOrder(order.id);
  const msg = after.email_status === 'sent'
    ? `Confirmation email sent to ${after.buyer_email}.`
    : `Email could not be sent (${after.email_status}). Buyer email and signal details are shown in Orders — send it manually.`;
  res.redirect('/owner?notice=' + encodeURIComponent(msg));
});

// Re-send the download email for a paid indicator order.
app.post('/owner/indicator-orders/:id/resend', auth.requireOwner, async (req, res) => {
  const order = db.getIndicatorOrder(Number(req.params.id));
  if (!order) return res.redirect('/owner?error=' + encodeURIComponent('Indicator order not found.'));
  if (order.status !== 'paid') return res.redirect('/owner?error=' + encodeURIComponent('Only paid orders can be emailed.'));
  await sendIndicatorEmailForOrder(order);
  const after = db.getIndicatorOrder(order.id);
  const product = indicators.PRODUCTS[after.product];
  const msg = after.email_status === 'sent'
    ? `Download email sent to ${after.buyer_email}.`
    : `Email could not be sent (${after.email_status}). Send the download link manually: ${BASE_URL}/download/${after.access_token} for ${product ? product.name : after.product}.`;
  res.redirect('/owner?notice=' + encodeURIComponent(msg));
});

app.post('/owner/course-orders/:id/resend', auth.requireOwner, async (req, res) => {
  const order = db.getCourseOrder(Number(req.params.id));
  if (!order) return res.redirect('/owner?error=' + encodeURIComponent('Course order not found.'));
  if (order.status !== 'paid') return res.redirect('/owner?error=' + encodeURIComponent('Only paid orders can be emailed.'));
  await sendCourseEmailForOrder(order);
  const after = db.getCourseOrder(order.id);
  const msg = after.email_status === 'sent'
    ? `Download email sent to ${after.buyer_email}.`
    : `Email could not be sent (${after.email_status}). Send the download link manually: ${BASE_URL}/course/${after.access_token} for ${course.PRODUCT.name}.`;
  res.redirect('/owner?notice=' + encodeURIComponent(msg));
});

// Delete a course order (Owner view only): only a pending (unpaid)
// order can be removed — a paid order is a sales record, so the
// delete is refused here and again by the SQL guard in
// db.deleteCourseOrder.
app.post('/owner/course-orders/:id/delete', auth.requireOwner, (req, res) => {
  const order = db.getCourseOrder(Number(req.params.id));
  if (!order) return res.redirect('/owner?error=' + encodeURIComponent('Course order not found.'));
  if (order.status !== 'pending') return res.redirect('/owner?error=' + encodeURIComponent('Only pending (unpaid) course orders can be deleted.'));
  db.deleteCourseOrder(order.id);
  res.redirect('/owner?notice=' + encodeURIComponent(`Pending course order #${order.id} (${order.buyer_email}) deleted.`));
});

// Leads (Owner view only): mark a lead contacted once the owner has
// replied, or delete it (e.g. spam). Leads are never shown publicly.
app.post('/owner/leads/:id/contacted', auth.requireOwner, (req, res) => {
  db.setLeadContacted(Number(req.params.id));
  res.redirect('/owner');
});
app.post('/owner/leads/:id/delete', auth.requireOwner, (req, res) => {
  db.deleteLead(Number(req.params.id));
  res.redirect('/owner');
});

// Signal alert subscribers (Owner view only): unsubscribe keeps the
// record (a re-subscribe reactivates it), delete removes the row.
app.post('/owner/alert-subscribers/:id/unsubscribe', auth.requireOwner, (req, res) => {
  db.setAlertSubscriberActive(Number(req.params.id), 0);
  res.redirect('/owner');
});
app.post('/owner/alert-subscribers/:id/resubscribe', auth.requireOwner, (req, res) => {
  db.setAlertSubscriberActive(Number(req.params.id), 1);
  res.redirect('/owner');
});
app.post('/owner/alert-subscribers/:id/delete', auth.requireOwner, (req, res) => {
  db.deleteAlertSubscriber(Number(req.params.id));
  res.redirect('/owner');
});

// Monthly subscribers (Owner view only): Resend link re-sends the
// welcome email (personal link, calculator link if granted, manage
// link). Revoke ends site access immediately (status 'revoked', paid
// period closed at the revoke moment) and asks Stripe to cancel the
// subscription so it cannot renew or reactivate the row.
app.post('/owner/subscribers/:id/resend-link', auth.requireOwner, async (req, res) => {
  const sub = db.getSubscriber(Number(req.params.id));
  if (!sub) return res.redirect('/owner?error=' + encodeURIComponent('Subscriber not found.'));
  const updated = await subscriptions.sendWelcome(sub, { force: true });
  if (updated && updated.welcome_email_status === 'sent') {
    return res.redirect('/owner?notice=' + encodeURIComponent(`Subscriber link re-sent to ${sub.email}.`));
  }
  return res.redirect('/owner?error=' + encodeURIComponent(`Could not send the subscriber link to ${sub.email} — check the welcome-email status in the Monthly subscribers list.`));
});

app.post('/owner/subscribers/:id/revoke', auth.requireOwner, async (req, res) => {
  const sub = db.getSubscriber(Number(req.params.id));
  if (!sub) return res.redirect('/owner?error=' + encodeURIComponent('Subscriber not found.'));
  db.revokeSubscriber(sub.id);
  if (stripe && sub.stripe_subscription_id) {
    try {
      await stripe.subscriptions.cancel(sub.stripe_subscription_id);
    } catch (e) {
      console.error(`Revoke: Stripe cancel for ${sub.stripe_subscription_id} failed:`, e.message);
      return res.redirect('/owner?notice=' + encodeURIComponent(`Access revoked for ${sub.email} on the site. The Stripe cancel did not go through — cancel subscription ${sub.stripe_subscription_id} in the Stripe dashboard to stop renewal.`));
    }
  }
  res.redirect('/owner?notice=' + encodeURIComponent(`Access revoked for ${sub.email}.`));
});

// Posting-window queue: recheck each minute and once at startup. The
// service itself decides what is due in America/New_York time.
function processTp3Queue() {
  tp3Recommendations.processDue().catch(() => console.error('TP3 recommendation queue failed.'));
}
processTp3Queue();
setInterval(processTp3Queue, 60 * 1000).unref();

// Nightly database backup (Build Two): 11:30 PM New York, snapshot
// emailed to the owner, last 7 kept on the disk. Fire-and-forget — a
// backup failure is logged and shows in Store health, never fatal.
dbBackup.start();

// Self-watch (Build Three): database / price feed / SMTP / disk check
// every 15 minutes; the owner is emailed once when a check newly
// fails and once when it recovers. State persists in the database.
selfWatch.start();

// Monday digest (Build Five): previous Mon–Sun week, emailed to the
// owner every Monday at 8:00 AM New York. Fire-and-forget.
weeklyDigest.start();

// Installable app (PWA, 2026-12-19): manifest + service worker. The
// worker source lives in src/pwa.js; its caching rules never store
// pages or /api/* responses — live prices and signals are always
// fetched fresh (see the hard rule at the top of that file).
app.get('/manifest.webmanifest', (req, res) => {
  res.type('application/manifest+json').send(JSON.stringify(pwa.MANIFEST));
});
app.get('/sw.js', (req, res) => {
  res.type('application/javascript').set('Cache-Control', 'no-cache').send(pwa.SERVICE_WORKER_SOURCE);
});
const pwaIcons = require('./src/pwa-icons');
app.get('/icons/:file', (req, res) => {
  const data = pwaIcons[req.params.file];
  if (!data) return res.status(404).send('Not found');
  res.type('image/png').set('Cache-Control', 'public, max-age=604800').send(Buffer.from(data, 'base64'));
});

// App install landing page (2026-12-19): the marketing link the
// owner shares outside the website — one page whose only job is
// installing the app (see views.appLandingPage).
app.get('/app', (req, res) => {
  res.send(views.appLandingPage());
});

app.get('/healthz', (req, res) => res.json({ ok: true }));

app.listen(PORT, () => {
  console.log(`Forex Pulse storefront listening on port ${PORT}`);
  console.log(`Stripe: ${stripe ? 'configured' : 'NOT configured (STRIPE_SECRET_KEY missing)'}`);
  console.log(`Voice: ${process.env.ELEVENLABS_API_KEY ? 'ElevenLabs configured' : 'NOT configured — assistant falls back to browser speech'}`);
  console.log(`Email: ${mail.smtpConfigured() ? 'SMTP configured' : 'NOT configured — buyer emails will show as manual-send in Orders'}`);
  console.log(`Five Nine Entry drafts: ${fiveNine.ingestConfigured() ? 'ingest configured' : 'NOT configured (FIVE_NINE_ENTRY_INGEST_KEY missing or too short) — endpoint disabled'}`);
  const noticeCfg = notify.configured();
  console.log(`6 PM notices: Telegram ${noticeCfg.telegram ? 'configured' : 'NOT configured (TELEGRAM_BOT_TOKEN / TELEGRAM_CHANNEL_ID missing)'}; Discord ${noticeCfg.discord ? 'configured' : 'NOT configured (DISCORD_WEBHOOK_URL missing)'}`);
});
