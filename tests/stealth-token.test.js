'use strict';
// Stealth Mode token activation (owner order 2026-12-28, option 2):
// tokens are minted on the customer's own download page. Covers:
//  - src/stealth-token.js is a byte-exact port of the owner's Python
//    minting tool (make_stealth_token.py) — the same math the
//    Executor EA recomputes — proven by running the generator.
//  - The $99 add-on entitlement gates the Bridge download page:
//    no paid add-on, no mint form; a paid add-on unlocks minting for
//    up to three MT4 accounts (the Bridge licence cap).
//  - Members mint a kind-M token carrying the month their current
//    paid period ends; lapsed members can mint nothing.
//  - The Owner page alone shows the master token and the mint box.
// The master token's VALUE is compared in memory only: it is never
// printed, never asserted into a message, and the suite scans the
// repo to prove it is persisted nowhere.
const fs = require('fs'); const os = require('os'); const path = require('path');
const net = require('net');
const { spawn, execFileSync } = require('child_process');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-stealth-'));
process.env.DATABASE_PATH = path.join(dir, 'test.db');
const test = require('node:test'); const assert = require('node:assert/strict');
const db = require('../src/db');
const views = require('../src/views');
const stealth = require('../src/stealth-token');
const { createSubscriptionService } = require('../src/subscriptions');

const GEN = '/home/hatch/workspace/orca-bridge-v3-build/make_stealth_token.py';
const gen = (args) => execFileSync('python3', [GEN, ...args], { encoding: 'utf8' }).trim();

const mailStub = {
  sendSubscriptionWelcomeEmail: async () => ({ sent: true }),
  sendUnlockEmail: async () => ({ sent: true }),
};
const subs = createSubscriptionService({ db, mail: mailStub });

test('token module matches the Python generator (purchase + member vectors)', () => {
  assert.equal(stealth.mintStealthToken(123456, 'P'), gen(['123456', 'P']));
  assert.equal(stealth.mintStealthToken(9311232, 'M', 202701), gen(['9311232', 'M', '202701']));
  assert.equal(stealth.mintStealthToken(555001, 'P'), gen(['555001', 'P']));
  assert.equal(stealth.mintStealthToken(555001, 'M', 202612), gen(['555001', 'M', '202612']));
  assert.throws(() => stealth.mintStealthToken(0, 'P'));
  assert.throws(() => stealth.mintStealthToken(123, 'M'));
  assert.throws(() => stealth.mintStealthToken(123, 'M', 202713));
  assert.throws(() => stealth.mintStealthToken(123, 'X'));
});

test('master token: module equals the generator MASTER mode; value persisted nowhere', () => {
  const master = gen(['MASTER']);
  assert.equal(stealth.mintMasterToken(), master);
  // The value must not appear in any site file (it is computed at
  // runtime only). Scan the repo tree this test ships with.
  const roots = ['src', 'public', 'tests'];
  const files = [path.join(__dirname, '..', 'server.js'), path.join(__dirname, '..', 'package.json')];
  for (const r of roots) {
    for (const f of fs.readdirSync(path.join(__dirname, '..', r))) {
      if (/\.(js|css|html|json|md)$/.test(f)) files.push(path.join(__dirname, '..', r, f));
    }
  }
  for (const f of files) {
    assert.ok(!fs.readFileSync(f, 'utf8').includes(master), 'master token value leaked into a repo file');
  }
});

test('public and customer pages never contain the master token or the salt', () => {
  const master = stealth.mintMasterToken();
  const saltHex = '243F6A8885A308D3';
  const home = views.publicPage({
    prices: [], updatedAt: new Date(), signals: [],
    summary: { dateLabel: 'x', newToday: [], openToday: [], resolvedToday: [], buysToday: 0, sellsToday: 0 },
    winLoss: { won: 0, lost: 0 }, newPairsToday: new Set(), unlockedIds: new Set(),
    priceByPair: {}, calendar: { ok: true, events: [] }, indicatorAvailability: {},
  });
  assert.ok(home.includes('Stealth Mode: your stop loss and take-profit levels never reach your broker'), 'bridge bullet on the homepage');
  assert.ok(home.includes('Add it for $99, or free with membership.'), 'bridge bullet offer line');
  assert.ok(!home.includes(master), 'no master token on the homepage');
  assert.ok(!home.toUpperCase().includes(saltHex), 'no salt on the homepage');
  const dl = views.indicatorDownloadPage({ order: null });
  assert.ok(!dl.includes(master), 'no master token on the download page shell');
});

test('entitlement: only a PAID stealth order for the buyer email unlocks minting', () => {
  const email = 'gate@example.test';
  assert.equal(db.hasPaidStealthOrder(email), false, 'no orders yet');
  const pending = db.createIndicatorOrder({ product: 'stealth', buyerName: 'G', buyerEmail: email, accessToken: 'stealth-pending-tok', amountCents: 9900 });
  assert.equal(db.hasPaidStealthOrder(email), false, 'pending add-on is not an entitlement');
  db.markIndicatorOrderPaid(pending.id, 'pi_stealth_gate');
  assert.equal(db.hasPaidStealthOrder(email), true, 'paid add-on is the entitlement');
  assert.equal(db.hasPaidStealthOrder('GATE@EXAMPLE.TEST'), true, 'email match is case-insensitive');
  assert.equal(db.hasPaidStealthOrder('someone-else@example.test'), false, 'another email gains nothing');
});

test('bridge download page: offer without entitlement, mint form + token with it', () => {
  const order = db.createIndicatorOrder({ product: 'bridge', buyerName: 'Bridge Buyer', buyerEmail: 'page@example.test', accessToken: 'bridge-page-tok', amountCents: 49900 });
  db.markIndicatorOrderPaid(order.id, 'pi_bridge_page');
  const paid = db.getIndicatorOrder(order.id);

  // No add-on yet — the route passes entitled:false with a buy form.
  const noEnt = views.indicatorDownloadPage({ order: paid, stealth: { entitled: false, formAction: '/download/x/stealth-token', mints: [], buyForm: '<form class="indicator-order-form" data-product="stealth"></form>' } });
  assert.ok(noEnt.includes('data-product="stealth"'), 'add-on checkout offered');
  assert.ok(!noEnt.includes('Create my Stealth token'), 'no mint form before entitlement');

  // With a mint recorded, the page shows the recomputed token.
  db.addStealthMint({ buyerEmail: 'page@example.test', account: 424242, kind: 'P' });
  const withMint = views.indicatorDownloadPage({
    order: paid,
    stealth: {
      entitled: true, formAction: '/download/x/stealth-token',
      mints: [{ account: 424242, token: stealth.mintStealthToken(424242, 'P') }],
    },
  });
  assert.ok(withMint.includes(gen(['424242', 'P'])), 'minted purchase token shown, matching the generator');
  assert.ok(withMint.includes("Paste it into the robot's Stealth Token setting and turn Stealth Mode on."), 'paste instruction shown');
});

test('member expiry month comes from the current period end', () => {
  assert.equal(stealth.memberExpiryYYYYMM('2027-01-20T00:00:00.000Z'), 202701);
  assert.equal(stealth.memberExpiryYYYYMM('2026-12-01T00:00:00.000Z'), 202612);
  assert.equal(stealth.memberExpiryYYYYMM(null), null);
  assert.equal(stealth.memberExpiryYYYYMM('not-a-date'), null);
});

test('emails carry the approved Stealth blocks', () => {
  const mail = require('../src/mail');
  const bridgeMail = mail.indicatorEmailHtml({
    buyerName: 'B', productName: '4xPulse MT4 Bridge', amountLabel: '$499.00',
    downloadUrl: 'https://4xpulse.com/download/TOK', packages: [], bridgeStealth: true,
  });
  assert.ok(bridgeMail.includes('Add Stealth Mode to your Bridge — $99, one time'), 'bridge email offer heading');
  assert.ok(bridgeMail.includes('One warning, plainly:'), 'bridge email warning');
  assert.ok(bridgeMail.includes('your Stealth token is created there on the spot'), 'bridge email points at the download page');
  const flrMail = mail.indicatorEmailHtml({
    buyerName: 'B', productName: 'Forex Level Radar Pro', amountLabel: '$149.00',
    downloadUrl: 'https://4xpulse.com/download/TOK', packages: [],
  });
  assert.ok(!flrMail.includes('Stealth Mode'), 'no stealth block on a non-Bridge email');
  const welcome = mail.subscriptionWelcomeEmailHtml({
    subscriberLink: 'https://4xpulse.com/s/TOK', calculatorUrl: null,
    manageUrl: 'https://4xpulse.com/subscription/manage/TOK',
    bridgeUrl: 'https://4xpulse.com/bridge/TOK',
  });
  assert.ok(welcome.includes('Included with your membership: Stealth Mode'), 'member stealth heading');
  assert.ok(welcome.includes('A new token is created for each membership month.'), 'member monthly token line');
  assert.ok(welcome.includes('The warning:'), 'member warning');
  const noBridge = mail.subscriptionWelcomeEmailHtml({
    subscriberLink: 'https://4xpulse.com/s/TOK', calculatorUrl: null,
    manageUrl: 'https://4xpulse.com/subscription/manage/TOK',
  });
  assert.ok(!noBridge.includes('Stealth Mode'), 'no stealth block without the Bridge block');
});

// --- spawned-server flows ---------------------------------------------------
async function startServer(extraEnv = {}) {
  const port = await new Promise((resolve, reject) => {
    const srv = net.createServer(); srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
  });
  const env = { ...process.env, PORT: String(port), DATABASE_PATH: process.env.DATABASE_PATH,
    BASE_URL: `http://127.0.0.1:${port}`, SESSION_SECRET: 'fake-test-secret', OWNER_PASSCODE: 'fake-test-passcode', ...extraEnv };
  for (const k of Object.keys(env)) if (/^(SMTP|STRIPE|TELEGRAM|DISCORD|ELEVENLABS)_/.test(k)) delete env[k];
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

const postForm = (base, pathName, body, cookie) => fetch(base + pathName, {
  method: 'POST', redirect: 'manual',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(cookie ? { Cookie: cookie } : {}) },
  body: new URLSearchParams(body).toString(),
});

let seq = 0;
async function activateMember(email, periodEndIso) {
  seq += 1;
  return subs.activateFromCheckout({
    email, customerId: 'cus_s' + seq, subscriptionId: 'sub_s' + seq,
    status: 'active', currentPeriodEnd: periodEndIso,
  });
}

test('server: member mints a month-bound token on the Bridge page; lapsed member refused', async () => {
  const member = await activateMember('mint-member@example.test', '2027-01-20T00:00:00.000Z');
  const { child, base } = await startServer();
  try {
    const page = await (await fetch(base + '/bridge/' + member.access_token)).text();
    assert.ok(page.includes('Create my Stealth token'), 'mint form on the member page');
    const post = await postForm(base, '/bridge/' + member.access_token + '/stealth-token', { account: '777001' });
    assert.equal(post.status, 302, 'mint redirects back to the page');
    const after = await (await fetch(base + '/bridge/' + member.access_token)).text();
    assert.ok(after.includes(gen(['777001', 'M', '202701'])), 'member token for the period-end month shown');
    // A bad account number is refused with the page + error.
    const bad = await postForm(base, '/bridge/' + member.access_token + '/stealth-token', { account: 'abc' });
    assert.equal(bad.status, 400, 'non-numeric account refused');
    // Lapsed member: no page, no minting. (Built the same way the
    // member-bridge suite builds a lapse: cancel with a past end.)
    const lapsed = await activateMember('mint-lapsed@example.test', '2027-01-20T00:00:00.000Z');
    db.updateSubscriberFromStripe(lapsed.stripe_subscription_id, { status: 'canceled', currentPeriodEnd: '2020-01-01T00:00:00.000Z' });
    assert.equal((await fetch(base + '/bridge/' + lapsed.access_token)).status, 404, 'lapsed member page refused');
    assert.equal((await postForm(base, '/bridge/' + lapsed.access_token + '/stealth-token', { account: '777001' })).status, 404, 'lapsed member mint refused');
  } finally { child.kill('SIGTERM'); }
});

test('server: purchaser minting is gated by the $99 entitlement and capped at three accounts', async () => {
  const bridgeOrder = db.createIndicatorOrder({ product: 'bridge', buyerName: 'Buyer', buyerEmail: 'cap@example.test', accessToken: 'cap-bridge-tok', amountCents: 49900 });
  db.markIndicatorOrderPaid(bridgeOrder.id, 'pi_cap_bridge');
  const { child, base } = await startServer();
  try {
    // No add-on: page offers the checkout, minting is refused.
    const page = await (await fetch(base + '/download/cap-bridge-tok')).text();
    assert.ok(page.includes('data-product="stealth"'), 'add-on checkout offered on the Bridge page');
    assert.ok(!page.includes('Create my Stealth token'), 'no mint form before the add-on');
    assert.equal((await postForm(base, '/download/cap-bridge-tok/stealth-token', { account: '111' })).status, 403, 'mint refused before entitlement');

    // Buy the add-on (paid order for the same email): minting opens.
    const addon = db.createIndicatorOrder({ product: 'stealth', buyerName: 'Buyer', buyerEmail: 'cap@example.test', accessToken: 'cap-stealth-tok', amountCents: 9900 });
    db.markIndicatorOrderPaid(addon.id, 'pi_cap_stealth');
    for (const acct of ['1001', '1002', '1003']) {
      assert.equal((await postForm(base, '/download/cap-bridge-tok/stealth-token', { account: acct })).status, 302, `mint ${acct}`);
    }
    const after = await (await fetch(base + '/download/cap-bridge-tok')).text();
    assert.ok(after.includes(gen(['1002', 'P'])), 'purchase token shown, matching the generator');
    assert.equal((await postForm(base, '/download/cap-bridge-tok/stealth-token', { account: '1004' })).status, 400, 'fourth account refused — licence cap is three');
    // The add-on order's own page mints too (same entitlement).
    assert.equal((await postForm(base, '/download/cap-stealth-tok/stealth-token', { account: '1001' })).status, 302, 'add-on page re-mint of an existing account is fine');
  } finally { child.kill('SIGTERM'); }
});

test('server: Owner page shows the master token + mint box; mint route is owner-only', async () => {
  const { child, base } = await startServer();
  try {
    // Anonymous: the mint route bounces to the login, and the
    // homepage carries neither the master token nor a mint form.
    const anon = await postForm(base, '/owner/stealth-mint', { account: '123456', kind: 'P' });
    assert.equal(anon.status, 302, 'anonymous mint attempt redirected');
    assert.ok((anon.headers.get('location') || '').includes('/owner/login'), 'redirected to owner login');
    const home = await (await fetch(base + '/')).text();
    assert.ok(!home.includes(stealth.mintMasterToken()), 'master token absent from the homepage');

    // Log in as owner.
    const login = await postForm(base, '/owner/login', { passcode: 'fake-test-passcode' });
    const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
    assert.ok(cookie.startsWith('fp_owner='), 'owner cookie set');
    const owner = await (await fetch(base + '/owner', { headers: { Cookie: cookie } })).text();
    assert.ok(owner.includes(stealth.mintMasterToken()), 'master token displayed on the Owner page only');
    assert.ok(owner.includes('/owner/stealth-mint'), 'mint box on the Owner page');

    // Mint a purchase token through the box: equals the generator.
    const minted = await postForm(base, '/owner/stealth-mint', { account: '123456', kind: 'P' }, cookie);
    assert.equal(minted.status, 200);
    assert.ok((await minted.text()).includes(gen(['123456', 'P'])), 'owner-minted purchase token matches the generator');
    const mintedM = await postForm(base, '/owner/stealth-mint', { account: '9311232', kind: 'M', month: '202701' }, cookie);
    assert.ok((await mintedM.text()).includes(gen(['9311232', 'M', '202701'])), 'owner-minted member token matches the generator');
    const badMonth = await postForm(base, '/owner/stealth-mint', { account: '9311232', kind: 'M', month: '202713' }, cookie);
    assert.equal(badMonth.status, 400, 'bad member month refused');
  } finally { child.kill('SIGTERM'); }
});
