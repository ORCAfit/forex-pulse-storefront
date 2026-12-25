'use strict';
// Monthly subscription (owner order 2026-12-20): $199/month via Stripe
// Checkout, activation from the webhook-shaped session data, the
// access rule (active, or cancelled with paid time left), delivery of
// each published signal to active subscribers, the Profit Calculator
// granted exactly once per email across the subscription and the
// first-$20-purchase paths, NO TP3 email to subscribers on a release
// (owner order 2026-12-21), and the locked view
// leaking nothing to anyone else. Temp DB only; the one server test
// spawns server.js on a local port with Stripe/SMTP env scrubbed —
// no real subscription, subscriber, charge or email anywhere.
const fs = require('fs'); const os = require('os'); const path = require('path');
const net = require('net');
const { spawn } = require('child_process');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-subscription-'));
process.env.DATABASE_PATH = path.join(dir, 'test.db');
const test = require('node:test'); const assert = require('node:assert/strict');
const db = require('../src/db');
const prices = require('../src/prices');
const mailReal = require('../src/mail');
const views = require('../src/views');
const { createSubscriptionService, subscriptionPeriodEndIso } = require('../src/subscriptions');
const { createTp3RecommendationService } = require('../src/tp3-recommendation');

const sent = { welcome: [], unlock: [], tp3: [], tp3Owner: [] };
const mail = {
  sendSubscriptionWelcomeEmail: async (x) => { sent.welcome.push(x); return { sent: true }; },
  sendUnlockEmail: async (x) => { sent.unlock.push(x); return { sent: true }; },
  sendTp3RecommendationEmail: async (x) => { sent.tp3.push(x); return { sent: true }; },
  sendTp3RecommendationOwnerEmail: async (x) => { sent.tp3Owner.push(x); return { sent: true }; },
  ownerEmailRecipients: () => ['owner@example.test'],
};
const subs = createSubscriptionService({ db, mail });
const tp3 = createTp3RecommendationService({ db, mail, subscriptions: subs });

let seq = 0;
const future = () => new Date(Date.now() + 30 * 864e5).toISOString();
const past = () => new Date(Date.now() - 864e5).toISOString();
async function activate(email, opts = {}) {
  seq += 1;
  return subs.activateFromCheckout({
    email, customerId: 'cus_' + seq, subscriptionId: 'sub_' + seq,
    status: opts.status || 'active', currentPeriodEnd: opts.periodEnd || future(),
  });
}
function paidSignalOrder(email) {
  const s = db.createSignal({ pair: 'GBP/USD', direction: 'BUY', entry: 1.27, takeProfit: 1.278, stopLoss: 1.265 });
  const o = db.createOrder({ signalId: s.id, buyerName: 'Buyer', buyerEmail: email, accessToken: 'tok-' + (++seq) + '-' + email });
  db.markOrderPaid(o.id, 'pi_test_' + seq);
  return { signal: s, order: db.getOrder(o.id) };
}

test('activation from a completed checkout: one welcome email, personal link, calculator granted', async () => {
  const before = sent.welcome.length;
  const sub = await activate('first@example.test');
  assert.equal(sub.status, 'active');
  assert.ok(sub.access_token && sub.access_token.length >= 32, 'unguessable token minted');
  assert.equal(sub.calculator_granted, 1, 'first subscription for this email grants the calculator');
  assert.equal(sub.welcome_email_status, 'sent');
  assert.equal(sent.welcome.length, before + 1, 'exactly one welcome email');
  const w = sent.welcome[sent.welcome.length - 1];
  assert.equal(w.buyerEmail, 'first@example.test');
  assert.equal(w.subscriberLink, `https://4xpulse.com/s/${sub.access_token}`);
  assert.equal(w.calculatorUrl, `https://4xpulse.com/calculator/${sub.access_token}`);
  assert.equal(w.manageUrl, `https://4xpulse.com/subscription/manage/${sub.access_token}`);
  // A webhook retry / success-page replay of the same checkout changes
  // nothing: same token, no second welcome email.
  const again = await subs.activateFromCheckout({
    email: 'first@example.test', customerId: sub.stripe_customer_id,
    subscriptionId: sub.stripe_subscription_id, status: 'active', currentPeriodEnd: future(),
  });
  assert.equal(again.access_token, sub.access_token);
  assert.equal(sent.welcome.length, before + 1, 'welcome email never sent twice');
});

test('welcome email html carries link, calculator and manage link', () => {
  const html = mailReal.subscriptionWelcomeEmailHtml({
    subscriberLink: 'https://4xpulse.com/s/TOK', calculatorUrl: 'https://4xpulse.com/calculator/TOK',
    manageUrl: 'https://4xpulse.com/subscription/manage/TOK',
  });
  assert.ok(html.includes('https://4xpulse.com/s/TOK'));
  assert.ok(html.includes('https://4xpulse.com/calculator/TOK'));
  assert.ok(html.includes('https://4xpulse.com/subscription/manage/TOK'));
  const noBonus = mailReal.subscriptionWelcomeEmailHtml({
    subscriberLink: 'https://4xpulse.com/s/TOK', calculatorUrl: null,
    manageUrl: 'https://4xpulse.com/subscription/manage/TOK',
  });
  assert.ok(!noBonus.includes('/calculator/'), 'no calculator link when not granted');
});

test('access rule: active now; cancelled with paid time left keeps access; period end stops it', async () => {
  const sub = await activate('access@example.test', { status: 'canceled', periodEnd: future() });
  assert.equal(db.subscriberHasAccess(sub), true, 'cancelled but paid through the month end');
  db.updateSubscriberFromStripe(sub.stripe_subscription_id, { currentPeriodEnd: past() });
  assert.equal(db.subscriberHasAccess(db.getSubscriber(sub.id)), false, 'paid period over — access stops');
  const live = await activate('live@example.test');
  assert.equal(db.subscriberHasAccess(live), true, 'active subscription has access');
});

test('stripe period end reads both API shapes', () => {
  const ts = 1893456000; // 2030-01-01T00:00:00Z
  assert.equal(subscriptionPeriodEndIso({ current_period_end: ts }), '2030-01-01T00:00:00.000Z');
  assert.equal(subscriptionPeriodEndIso({ items: { data: [{ current_period_end: ts }] } }), '2030-01-01T00:00:00.000Z');
  assert.equal(subscriptionPeriodEndIso({}), null);
  assert.equal(subscriptionPeriodEndIso(null), null);
});

test('lifecycle webhooks keep status and period end current', async () => {
  const sub = await activate('life@example.test');
  const end = future();
  subs.handleSubscriptionUpdated({ id: sub.stripe_subscription_id, status: 'past_due', current_period_end: Math.floor(new Date(end).getTime() / 1000) });
  let row = db.getSubscriber(sub.id);
  assert.equal(row.status, 'past_due');
  assert.equal(row.current_period_end, new Date(end).toISOString().replace(/\.\d{3}Z$/, '.000Z'));
  subs.handleInvoicePaymentFailed({ subscription: sub.stripe_subscription_id });
  assert.equal(db.getSubscriber(sub.id).status, 'past_due');
  subs.handleSubscriptionDeleted({ id: sub.stripe_subscription_id, status: 'canceled', current_period_end: Math.floor(Date.now() / 1000) });
  row = db.getSubscriber(sub.id);
  assert.equal(row.status, 'canceled');
  assert.equal(db.subscriberHasAccess(row), false, 'deleted subscription with no paid time left has no access');
});

test('calculator is granted exactly once per email across both purchase paths', async () => {
  // Path A: the $20 purchase came first — its first order carries the
  // grant, so the later subscription must NOT grant it again.
  const a = paidSignalOrder('path-a@example.test');
  assert.equal(db.isFirstPaidSignalOrder(a.order), true, 'first $20 order is the granting one');
  const subA = await activate('path-a@example.test');
  assert.equal(subA.calculator_granted, 0, 'subscription does not grant a second calculator');
  const wA = sent.welcome[sent.welcome.length - 1];
  assert.equal(wA.calculatorUrl, null, 'welcome email carries no calculator link for path A');
  // Path B: the subscription came first and granted it — a later first
  // $20 order must NOT count as a first purchase any more.
  const subB = await activate('path-b@example.test');
  assert.equal(subB.calculator_granted, 1);
  const b = paidSignalOrder('path-b@example.test');
  assert.equal(db.isFirstPaidSignalOrder(b.order), false, 'subscription grant blocks the purchase-path grant');
  // And an unrelated fresh email still gets its first-purchase grant.
  const c = paidSignalOrder('path-c@example.test');
  assert.equal(db.isFirstPaidSignalOrder(c.order), true);
});

test('subscriber unlock email: same rules as a buyer email, subscription wording, TP3 status word only', () => {
  const s = db.createSignal({ pair: 'AUD/JPY', direction: 'BUY', entry: 100.5, takeProfit: 101.3, stopLoss: 99.9 });
  db.db.prepare("UPDATE signals SET tp1 = 101.3, tp2 = 102.1, tp3_status = 'waiting', tp3_price = 101.99 WHERE id = ?").run(s.id);
  const signal = db.getSignal(s.id);
  const html = mailReal.signalEmailHtml({ buyerName: 'there', signal, unlockUrl: 'https://4xpulse.com/s/TOK', viaSubscription: true });
  assert.ok(html.includes('Monthly Subscription covers this signal'));
  assert.ok(!html.includes('Your $20 payment was received'));
  assert.ok(html.includes('Take profit 3 (TP3)'));
  assert.ok(html.includes('Open'), 'TP3 shown as the Open status word');
  assert.ok(!html.includes('101.99') && !html.includes('101.990'), 'no TP3 price anywhere');
  const buyer = mailReal.signalEmailHtml({ buyerName: 'Buyer', signal, unlockUrl: 'https://4xpulse.com/unlock/TOK' });
  assert.ok(buyer.includes('Your $20 payment was received.'), 'buyer email wording unchanged');
});

test('delivery on publish reaches active subscribers once; expired subscribers get nothing', async () => {
  const active = await activate('reader@example.test');
  const gone = await activate('gone@example.test');
  db.updateSubscriberFromStripe(gone.stripe_subscription_id, { status: 'canceled', currentPeriodEnd: past() });
  const signal = db.createSignal({ pair: 'USD/JPY', direction: 'SELL', entry: 155.5, takeProfit: 154.7, stopLoss: 156.0 });
  const before = sent.unlock.length;
  const out = await subs.deliverSignalToSubscribers(signal);
  // (This suite shares one DB, so subscribers activated by earlier
  // tests are active too and also receive the email — what matters is
  // who is and is not on the list.)
  const fresh = sent.unlock.slice(before);
  const toReader = fresh.filter((x) => x.buyerEmail === 'reader@example.test');
  assert.equal(toReader.length, 1, 'the active subscriber gets exactly one email');
  assert.equal(toReader[0].viaSubscription, true);
  assert.equal(toReader[0].unlockUrl, `https://4xpulse.com/s/${active.access_token}`);
  assert.ok(!fresh.some((x) => x.buyerEmail === 'gone@example.test'), 'expired subscriber receives nothing');
  assert.equal(out.sent, fresh.length);
  const rows = db.listSubscriberDeliveriesForSignal(signal.id);
  const readerRow = rows.find((r) => r.subscriber_id === active.id);
  assert.ok(readerRow && readerRow.email_status === 'sent', 'delivery recorded for the active subscriber');
  assert.ok(!rows.some((r) => r.subscriber_id === gone.id), 'no delivery row for the expired subscriber');
  await subs.deliverSignalToSubscribers(signal);
  assert.equal(sent.unlock.length, before + fresh.length, 'a publish retry never emails the same signal twice');
});

test('TP3 release emails NO subscriber — delivered or not (2026-12-21); Owner email still goes out', async () => {
  const member = await activate('tp3-member@example.test');
  const ts = '2026-12-01T22:00:00.000Z';
  const r = db.db.prepare(`INSERT INTO signals (pair,direction,entry,take_profit,stop_loss,status,created_at,updated_at,tp1,tp2,tp3_status,tp3_price,tp3_time,timeframe,source) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run('EUR/USD', 'BUY', 1.08, 1.088, 1.075, 'open', ts, ts, 1.088, 1.096, 'flipped', 1.085, '2026.12.16 00:00:00', 'D1', 'five_nine_entry');
  const signal = db.getSignal(r.lastInsertRowid);
  await subs.deliverSignalToSubscribers(signal);
  const late = await activate('tp3-late@example.test'); // joined after the publish
  const outside = new Date('2026-12-16T15:00:00Z'); // Wed 10 AM ET, outside the posting window
  const beforeTp3 = sent.tp3.length, beforeOwner = sent.tp3Owner.length;
  const rec = await tp3.handleSignal(signal.id, outside);
  assert.equal(rec.status, 'ready');
  assert.equal(sent.tp3.length, beforeTp3, 'no TP3 email to any subscriber (or buyer) on release');
  assert.equal(db.listTp3RecommendationSubscriberEmails(rec.id).length, 0, 'no subscriber TP3 email rows are even created');
  assert.equal(db.listTp3RecommendationEmails(rec.id).length, 0, 'no buyer TP3 email rows either');
  assert.equal(sent.tp3Owner.length, beforeOwner + 1, 'the private Owner email still goes out');
  assert.ok(member.access_token.length >= 32 && late.access_token.length >= 32);
});

test('TP3 release after a TP1 win still emails no subscriber; result stays won/tp1', async () => {
  await activate('tp3-tp1-member@example.test');
  const ts = '2026-12-01T22:00:00.000Z';
  const r = db.db.prepare(`INSERT INTO signals (pair,direction,entry,take_profit,stop_loss,status,created_at,updated_at,tp1,tp2,tp3_status,tp3_price,tp3_time,timeframe,source) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run('NZD/JPY', 'BUY', 160, 160.8, 159.5, 'open', ts, ts, 160.8, 161.6, 'flipped', 160.5, '2026.12.16 00:00:00', 'D1', 'five_nine_entry');
  const signal = db.getSignal(r.lastInsertRowid);
  await subs.deliverSignalToSubscribers(signal);
  // A fresh TP1 hit decides the log result now (2026-12-21 rule).
  prices.evaluateSignals(db, [{ pair: 'NZD/JPY', price: 160.9 }]);
  const closed = db.getSignal(signal.id);
  assert.equal(closed.status, 'won'); assert.equal(closed.auto_result, 'tp1');
  // The TP3 flip is still processed (release recorded, Owner email
  // sent, win mark a no-op) — but the delivered subscriber hears
  // nothing about it (2026-12-21).
  const outside = new Date('2026-12-16T15:00:00Z'); // Wed 10 AM ET, outside the posting window
  const beforeTp3 = sent.tp3.length, beforeOwner = sent.tp3Owner.length;
  const rec = await tp3.handleSignal(signal.id, outside);
  assert.equal(rec.status, 'ready');
  assert.equal(sent.tp3.length, beforeTp3, 'delivered subscriber receives no TP3 email');
  assert.equal(db.listTp3RecommendationSubscriberEmails(rec.id).length, 0);
  assert.equal(sent.tp3Owner.length, beforeOwner + 1, 'the private Owner email still goes out');
  const after = db.getSignal(signal.id);
  assert.equal(after.status, 'won'); assert.equal(after.auto_result, 'tp1'); // not re-marked by the release
});

test('homepage: subscription card with the exact approved copy, below the Challenge card', () => {
  const html = views.publicPage({
    prices: [], updatedAt: new Date('2026-12-20T10:00:00Z'), signals: [],
    summary: { dateLabel: 'x', newToday: [], openToday: [], resolvedToday: [], buysToday: 0, sellsToday: 0 },
    winLoss: { won: 0, lost: 0 }, newPairsToday: new Set(), unlockedIds: new Set(),
    priceByPair: {}, calendar: { ok: true, events: [] }, indicatorAvailability: {},
  });
  assert.ok(html.includes('<h2>4xPulse Monthly Subscription — $199 a month</h2>'), 'exact heading');
  assert.ok(html.includes("Every D1 signal, unlocked. Signals post Sunday–Thursday at 6 PM New York time and go straight to your email — no $20 per signal, no checkout each day. Bought one at a time, a full month runs about $400. Subscribe and it's $199."), 'exact body');
  assert.ok(html.includes('>Subscribe — $199/month</button>'), 'exact button');
  assert.ok(html.includes("Renews monthly. Cancel anytime — your access runs to the end of the month you've paid for. Trading forex carries risk."), 'exact small print');
  const challengeAt = html.indexOf('challenge-card');
  const subAt = html.indexOf('subscription-card');
  assert.ok(challengeAt > -1 && subAt > challengeAt, 'subscription card sits below the Challenge card');
  assert.ok(subAt < html.indexOf('intro-actions'), 'inside the same intro offers stack');
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');
  const rule = css.slice(css.indexOf('.subscription-card {'));
  assert.ok(rule.slice(0, 200).includes('max-width: 640px'), 'same 640px width as the offers above it');
});

test('locked view leaks no direction or levels; unlocked view shows them', () => {
  const signal = db.createSignal({ pair: 'EUR/USD', direction: 'BUY', entry: 1.1111, takeProfit: 1.1222, stopLoss: 1.1001 });
  const base = {
    prices: [], updatedAt: new Date('2026-12-20T10:00:00Z'), signals: [signal],
    summary: { dateLabel: 'x', newToday: [], openToday: [], resolvedToday: [], buysToday: 0, sellsToday: 0 },
    winLoss: { won: 0, lost: 0 }, newPairsToday: new Set(),
    priceByPair: {}, calendar: { ok: true, events: [] }, indicatorAvailability: {},
  };
  const locked = views.publicPage({ ...base, unlockedIds: new Set() });
  for (const leak of ['1.1111', '1.1222', '1.1001']) {
    assert.ok(!locked.includes(leak), `locked view must not contain ${leak}`);
  }
  assert.ok(locked.includes('Entry, take profit and stop loss are locked until paid.'), 'locked card shown');
  assert.ok(!locked.includes('BUY signal'), 'locked view shows no direction');
  const unlocked = views.publicPage({ ...base, unlockedIds: new Set([signal.id]) });
  for (const shown of ['1.1111', '1.1222', '1.1001']) {
    assert.ok(unlocked.includes(shown), `unlocked view shows ${shown}`);
  }
});

test('owner page lists monthly subscribers with resend and revoke controls', async () => {
  const sub = await activate('owner-list@example.test');
  const html = views.ownerPage({
    signals: [], orders: [], indicatorOrders: [], leads: [], alertSubscribers: [],
    subscribers: db.listSubscribers(),
    pairStats: [], todayPairStats: [], dailySummary: null, storeHealth: null,
    smtpConfigured: false, fiveNineDrafts: [], closingEmails: [], tp3Recommendations: [],
    tp3RecommendationEmails: [], tp3RecommendationOwnerEmails: [], levelHitEmails: [],
    appAnnouncements: [], notice: '', error: '',
  });
  assert.ok(html.includes('Monthly subscribers — $199 plan'));
  assert.ok(html.includes('owner-list@example.test'));
  assert.ok(html.includes(`/owner/subscribers/${sub.id}/resend-link`));
  assert.ok(html.includes(`/owner/subscribers/${sub.id}/revoke`));
});

test('server: /s/<token> sets the cookie and unlocks; no cookie stays locked', async () => {
  const sub = await activate('cookie@example.test');
  // A pair outside the site's 16, so the spawned server's live-price
  // evaluation (which only prices the 16) can never close this signal
  // mid-test — the rendering path under test is identical.
  const signal = db.createSignal({ pair: 'XAU/USD', direction: 'BUY', entry: 1.1111, takeProfit: 1.1222, stopLoss: 1.1001 });
  const port = await new Promise((resolve, reject) => {
    const srv = net.createServer(); srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
  });
  const env = { ...process.env, PORT: String(port), DATABASE_PATH: process.env.DATABASE_PATH, BASE_URL: `http://127.0.0.1:${port}` };
  for (const k of Object.keys(env)) if (/^(SMTP|STRIPE|TELEGRAM|DISCORD|ELEVENLABS)_/.test(k)) delete env[k];
  delete env.OWNER_PASSCODE;
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; child.stdout.on('data', (d) => log += d); child.stderr.on('data', (d) => log += d);
  const base = `http://127.0.0.1:${port}`;
  try {
    for (let i = 0; ; i++) {
      try { if ((await fetch(base + '/healthz')).ok) break; } catch (_) { /* not up yet */ }
      if (i > 100 || child.exitCode !== null) throw new Error('server did not start: ' + log);
      await new Promise((r) => setTimeout(r, 50));
    }
    // No cookie: the signal stays locked, no levels anywhere.
    const anon = await (await fetch(base + '/')).text();
    assert.ok(!anon.includes('1.1222'), 'anonymous homepage leaks no take profit');
    assert.ok(anon.includes('4xPulse Monthly Subscription — $199 a month'), 'subscription card on the served homepage');
    // Unknown token: redirect home, no cookie set.
    const bad = await fetch(base + '/s/not-a-real-token', { redirect: 'manual' });
    assert.equal(bad.status, 302);
    assert.ok(!(bad.headers.get('set-cookie') || '').includes('fp_sub='), 'bad token sets no cookie');
    // Real token: cookie set, homepage renders the signal unlocked.
    const good = await fetch(base + '/s/' + sub.access_token, { redirect: 'manual' });
    assert.equal(good.status, 302);
    const cookie = (good.headers.get('set-cookie') || '').split(';')[0];
    assert.ok(cookie.startsWith('fp_sub='), 'subscriber cookie set');
    const member = await (await fetch(base + '/', { headers: { Cookie: cookie } })).text();
    assert.ok(member.includes('1.1222'), 'subscriber homepage shows the take profit');
    assert.ok(member.includes('1.1001'), 'subscriber homepage shows the stop loss');
    assert.ok(db.getSignal(signal.id).status === 'open');
  } finally {
    child.kill('SIGTERM');
  }
});
