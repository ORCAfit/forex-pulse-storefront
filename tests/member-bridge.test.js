'use strict';
// Member Bridge path (owner order 2026-12-28): the 4xPulse MT4 Bridge
// is free with the $199/month membership, so an ACTIVE subscriber's
// personal token also opens the Bridge package download at
// /bridge/:token (page) and /bridge/:token/download (the zip only),
// re-checked against the subscription access rule on every hit, and
// unlocks the Tech Support answers through /api/support/unlock.
// Cross-access is refused both ways: a purchase token (signal,
// indicator — including a Bridge purchase — or course) opens nothing
// on the member path, and a subscriber token opens no indicator or
// course download. The welcome email carries the Bridge link. Temp DB
// only; the server test spawns server.js on a local port with
// Stripe/SMTP env scrubbed — no real subscription, charge or email.
const fs = require('fs'); const os = require('os'); const path = require('path');
const net = require('net');
const { spawn } = require('child_process');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-member-bridge-'));
process.env.DATABASE_PATH = path.join(dir, 'test.db');
const test = require('node:test'); const assert = require('node:assert/strict');
const db = require('../src/db');
const mailReal = require('../src/mail');
const views = require('../src/views');
const indicators = require('../src/indicators');
const { createSubscriptionService } = require('../src/subscriptions');

const sent = { welcome: [] };
const mail = {
  sendSubscriptionWelcomeEmail: async (x) => { sent.welcome.push(x); return { sent: true }; },
  sendUnlockEmail: async () => ({ sent: true }),
};
const subs = createSubscriptionService({ db, mail });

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

test('welcome email carries the Bridge download link for the member token', async () => {
  const before = sent.welcome.length;
  const sub = await activate('bridge-member@example.test');
  assert.equal(sent.welcome.length, before + 1, 'exactly one welcome email');
  const w = sent.welcome[sent.welcome.length - 1];
  assert.equal(w.bridgeUrl, `https://4xpulse.com/bridge/${sub.access_token}`, 'welcome email carries the member Bridge link');
  assert.equal(subs.bridgeLink(sub), w.bridgeUrl, 'service bridgeLink matches the emailed link');
});

test('welcome email html: Bridge block with the link; no block without a link', () => {
  const html = mailReal.subscriptionWelcomeEmailHtml({
    subscriberLink: 'https://4xpulse.com/s/TOK', calculatorUrl: null,
    manageUrl: 'https://4xpulse.com/subscription/manage/TOK',
    bridgeUrl: 'https://4xpulse.com/bridge/TOK',
  });
  assert.ok(html.includes('Included with your membership: the 4xPulse MT4 Bridge'), 'bridge heading present');
  assert.ok(html.includes('https://4xpulse.com/bridge/TOK'), 'bridge download link present');
  // Auto-compile delivery (2026-12-28): the member enters their
  // account numbers on the Bridge page — nobody replies with numbers.
  assert.ok(html.includes('Your robot is built for your own MT4 accounts. On your Bridge page, enter your MT4 account numbers — up to three. Your robot is built for those accounts and emailed to you. It runs while your membership runs.'), 'robot account-number block present');
  assert.ok(!html.includes('reply to this email with your account number'), 'old reply-with-numbers line gone');
  const noBridge = mailReal.subscriptionWelcomeEmailHtml({
    subscriberLink: 'https://4xpulse.com/s/TOK', calculatorUrl: null,
    manageUrl: 'https://4xpulse.com/subscription/manage/TOK',
  });
  assert.ok(!noBridge.includes('/bridge/'), 'no bridge link when none is passed');
});

test('member download page lists the Bridge package and its contents', () => {
  const page = views.memberBridgeDownloadPage({ subscriber: { access_token: 'TOK' } });
  assert.ok(page.includes('4xPulse_MT4_Bridge.zip'), 'zip filename on the page');
  assert.ok(page.includes('/bridge/TOK/download'), 'download link for the member token');
  for (const item of indicators.PRODUCTS.bridge.contents) {
    assert.ok(page.includes(item), `package contents line shown: ${item.slice(0, 40)}…`);
  }
  const missing = views.memberBridgeDownloadPage({ subscriber: null });
  assert.ok(missing.includes('Download not found'), 'no subscriber — not-found page');
});

async function startServer() {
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
  for (let i = 0; ; i++) {
    try { if ((await fetch(base + '/healthz')).ok) break; } catch (_) { /* not up yet */ }
    if (i > 100 || child.exitCode !== null) throw new Error('server did not start: ' + log);
    await new Promise((r) => setTimeout(r, 50));
  }
  return { child, base };
}

test('server: member Bridge download follows the subscription access rule', async () => {
  const active = await activate('dl-active@example.test');
  const paidThrough = await activate('dl-paid-through@example.test', { status: 'canceled', periodEnd: future() });
  const lapsed = await activate('dl-lapsed@example.test');
  db.updateSubscriberFromStripe(lapsed.stripe_subscription_id, { status: 'canceled', currentPeriodEnd: past() });
  const zipBytes = fs.readFileSync(path.join(__dirname, '..', 'downloads', '4xPulse_MT4_Bridge.zip'));
  const { child, base } = await startServer();
  try {
    // Public Bridge section unchanged: order form + membership card.
    const home = await (await fetch(base + '/')).text();
    assert.ok(home.includes('data-product="bridge"'), 'bridge order form on the served homepage');
    assert.ok(home.includes('Free with membership'), 'membership card on the served homepage');

    // Active subscriber: page lists the package, file serves the zip.
    const pageRes = await fetch(base + '/bridge/' + active.access_token);
    assert.equal(pageRes.status, 200, 'active member download page opens');
    const pageHtml = await pageRes.text();
    assert.ok(pageHtml.includes('4xPulse_MT4_Bridge.zip'), 'package listed on the member page');
    assert.ok(pageHtml.includes(`/bridge/${active.access_token}/download`), 'zip link on the member page');
    const fileRes = await fetch(base + '/bridge/' + active.access_token + '/download');
    assert.equal(fileRes.status, 200, 'active member downloads the zip');
    assert.ok((fileRes.headers.get('content-disposition') || '').includes('filename="4xPulse_MT4_Bridge.zip"'));
    const body = Buffer.from(await fileRes.arrayBuffer());
    assert.ok(body.equals(zipBytes), 'served bytes are the Bridge package zip');

    // Cancelled but still inside the paid period: access runs on.
    assert.equal((await fetch(base + '/bridge/' + paidThrough.access_token)).status, 200, 'cancelled, paid through — page opens');
    assert.equal((await fetch(base + '/bridge/' + paidThrough.access_token + '/download')).status, 200, 'cancelled, paid through — zip serves');

    // Lapsed subscription: both routes refuse.
    assert.equal((await fetch(base + '/bridge/' + lapsed.access_token)).status, 404, 'lapsed member page refused');
    assert.equal((await fetch(base + '/bridge/' + lapsed.access_token + '/download')).status, 404, 'lapsed member download refused');

    // Unknown token: nothing.
    assert.equal((await fetch(base + '/bridge/not-a-real-token')).status, 404);
    assert.equal((await fetch(base + '/bridge/not-a-real-token/download')).status, 404);
  } finally {
    child.kill('SIGTERM');
  }
});

test('server: no cross-access between purchase tokens and the member path', async () => {
  const member = await activate('cross-member@example.test');
  // Paid purchase tokens of every other kind.
  const sig = db.createSignal({ pair: 'XAU/USD', direction: 'BUY', entry: 1.1111, takeProfit: 1.1222, stopLoss: 1.1001 });
  const sigOrder = db.createOrder({ signalId: sig.id, buyerName: 'Buyer', buyerEmail: 'cross-sig@example.test', accessToken: 'sig-cross-tok' });
  db.markOrderPaid(sigOrder.id, 'pi_cross_sig');
  const bridgeOrder = db.createIndicatorOrder({ product: 'bridge', buyerName: 'Buyer', buyerEmail: 'cross-bridge@example.test', accessToken: 'ind-bridge-tok', amountCents: 49900 });
  db.markIndicatorOrderPaid(bridgeOrder.id, 'pi_cross_bridge');
  const flrOrder = db.createIndicatorOrder({ product: 'flr', buyerName: 'Buyer', buyerEmail: 'cross-flr@example.test', accessToken: 'ind-flr-tok', amountCents: 14900 });
  db.markIndicatorOrderPaid(flrOrder.id, 'pi_cross_flr');
  const courseOrder = db.createCourseOrder({ buyerName: 'Buyer', buyerEmail: 'cross-course@example.test', accessToken: 'course-cross-tok', amountCents: 9700 });
  db.markCourseOrderPaid(courseOrder.id, 'pi_cross_course');
  const { child, base } = await startServer();
  try {
    // None of the purchase tokens opens the member Bridge path — not
    // even a paid Bridge purchase (purchasers use /download/:token).
    for (const tok of ['sig-cross-tok', 'ind-bridge-tok', 'ind-flr-tok', 'course-cross-tok']) {
      assert.equal((await fetch(base + '/bridge/' + tok)).status, 404, `purchase token ${tok} refused on the member page`);
      assert.equal((await fetch(base + '/bridge/' + tok + '/download')).status, 404, `purchase token ${tok} refused on the member download`);
    }
    // The Bridge purchaser's own path still works.
    assert.equal((await fetch(base + '/download/ind-bridge-tok')).status, 200, 'purchaser download page intact');
    assert.equal((await fetch(base + '/download/ind-bridge-tok/bridge')).status, 200, 'purchaser zip download intact');
    // The subscriber token opens no indicator or course download.
    assert.equal((await fetch(base + '/download/' + member.access_token)).status, 404, 'member token refused on the indicator page');
    assert.equal((await fetch(base + '/download/' + member.access_token + '/bridge')).status, 404, 'member token refused on the indicator file route');
    assert.equal((await fetch(base + '/course/' + member.access_token)).status, 404, 'member token refused on the course page');
    assert.equal((await fetch(base + '/course/' + member.access_token + '/app')).status, 404, 'member token refused on the course file route');
  } finally {
    child.kill('SIGTERM');
  }
});

test('server: an active subscription token unlocks the Tech Support answers', async () => {
  const member = await activate('support-member@example.test');
  const lapsed = await activate('support-lapsed@example.test');
  db.updateSubscriberFromStripe(lapsed.stripe_subscription_id, { status: 'canceled', currentPeriodEnd: past() });
  const { child, base } = await startServer();
  try {
    // Anonymous: locked.
    assert.equal((await fetch(base + '/api/support/faq')).status, 403, 'anonymous FAQ request locked');
    // Active member token: unlocks, sets the cookie, FAQ then serves.
    const unlock = await fetch(base + '/api/support/unlock', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: member.access_token }),
    });
    assert.equal(unlock.status, 200, 'active member token unlocks support');
    const unlockBody = await unlock.json();
    assert.ok(Array.isArray(unlockBody.faq) && unlockBody.faq.length > 0, 'FAQ returned on unlock');
    const cookie = (unlock.headers.get('set-cookie') || '').split(';')[0];
    assert.ok(cookie.startsWith('fp_support='), 'support cookie set');
    const faq = await fetch(base + '/api/support/faq', { headers: { Cookie: cookie } });
    assert.equal(faq.status, 200, 'FAQ serves with the support cookie');
    // Members paste their whole personal link — the token is pulled
    // out of it the same way as a purchase link.
    const byLink = await fetch(base + '/api/support/unlock', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: `https://4xpulse.com/s/${member.access_token}` }),
    });
    assert.equal(byLink.status, 200, 'member personal link unlocks support');
    // Lapsed member: refused.
    const gone = await fetch(base + '/api/support/unlock', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: lapsed.access_token }),
    });
    assert.equal(gone.status, 403, 'lapsed member token refused');
  } finally {
    child.kill('SIGTERM');
  }
});
