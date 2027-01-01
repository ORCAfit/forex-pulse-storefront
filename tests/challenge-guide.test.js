'use strict';
// 20 Pip Challenge — Instructional Guide (owner order 2027-01-01): the
// 22-page guide PDF is a customer/subscriber file, baked into the code
// snapshot (src/challenge-guide.js) and served only by the token-gated
// /challenge-guide/:token route — an active subscriber's token or any
// paid order's token (signal, indicator or course) downloads it
// byte-for-byte; an unpaid order, a lapsed member and unknown tokens
// get 404. It is linked at the TOP of the buyer download page and the
// member Bridge page, with the owner's exact link wording. Temp DB
// and a spawned server with Stripe/SMTP env scrubbed.
const fs = require('fs'); const os = require('os'); const path = require('path');
const net = require('net'); const crypto = require('crypto');
const { spawn } = require('child_process');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-challenge-guide-'));
process.env.DATABASE_PATH = path.join(dir, 'test.db');
const test = require('node:test'); const assert = require('node:assert/strict');
const db = require('../src/db');
const views = require('../src/views');
const guide = require('../src/challenge-guide');
const { createSubscriptionService } = require('../src/subscriptions');

const GUIDE_BYTES = 275412;
const GUIDE_SHA256 = 'a57bd94ef8ae86e5bf5aeb4cff795ebe4b1817f4f060faf33acf41478bbc4ba3';
const LINK_TEXT = '20 Pip Challenge — Instructional Guide (PDF)';
const BANNED = [/five nine/i, /five_nine/i, /five of nine/i, /5 of 9/i];

const mail = {
  sendSubscriptionWelcomeEmail: async () => ({ sent: true }),
  sendUnlockEmail: async () => ({ sent: true }),
};
const subs = createSubscriptionService({ db, mail });
const future = () => new Date(Date.now() + 30 * 864e5).toISOString();
const past = () => new Date(Date.now() - 864e5).toISOString();

test('baked-in guide decodes to the pinned bytes', () => {
  const buf = guide.guideBuffer();
  assert.equal(buf.length, GUIDE_BYTES);
  assert.equal(crypto.createHash('sha256').update(buf).digest('hex'), GUIDE_SHA256);
  assert.equal(guide.isAvailable(), true);
  assert.equal(guide.DOWNLOAD_FILENAME, '20-Pip-Challenge-Instructional-Guide.pdf');
  assert.equal(guide.CONTENT_TYPE, 'application/pdf');
  assert.equal(buf.slice(0, 5).toString(), '%PDF-');
});

test('buyer download page links the guide at the top', () => {
  const order = { access_token: 'BTOK', product: 'bridge', amount_cents: 49900, paid_at: '2027-01-01T00:00:00Z', buyer_name: 'B', buyer_email: 'b@example.test' };
  const html = views.indicatorDownloadPage({ order });
  const linkAt = html.indexOf(`/challenge-guide/BTOK`);
  assert.ok(linkAt > -1, 'guide link present with the buyer token');
  assert.ok(html.includes(LINK_TEXT), 'exact link wording');
  assert.ok(linkAt < html.indexOf('/download/BTOK/'), 'guide link sits above the package downloads');
  for (const re of BANNED) assert.ok(!re.test(html), 'banned pattern leaked: ' + re);
});

test('member Bridge page links the guide at the top', () => {
  const html = views.memberBridgeDownloadPage({ subscriber: { access_token: 'MTOK' } });
  const linkAt = html.indexOf('/challenge-guide/MTOK');
  assert.ok(linkAt > -1, 'guide link present with the member token');
  assert.ok(html.includes(LINK_TEXT), 'exact link wording');
  assert.ok(linkAt < html.indexOf('/bridge/MTOK/download'), 'guide link sits above the Bridge package download');
  for (const re of BANNED) assert.ok(!re.test(html), 'banned pattern leaked: ' + re);
});

async function startServer() {
  const port = await new Promise((resolve, reject) => {
    const srv = net.createServer(); srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
  });
  const env = { ...process.env, PORT: String(port), DATABASE_PATH: process.env.DATABASE_PATH,
    BASE_URL: `http://127.0.0.1:${port}`, OWNER_PASSCODE: 'fake-test-passcode' };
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

async function expectGuide(base, token) {
  const res = await fetch(base + '/challenge-guide/' + token);
  assert.equal(res.status, 200, `token ${token} downloads the guide`);
  assert.ok((res.headers.get('content-type') || '').includes('application/pdf'));
  assert.ok((res.headers.get('content-disposition') || '').includes('20-Pip-Challenge-Instructional-Guide.pdf'));
  const bytes = Buffer.from(await res.arrayBuffer());
  assert.equal(bytes.length, GUIDE_BYTES);
  assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), GUIDE_SHA256, 'byte-for-byte the approved guide');
}

test('token gate: subscriber and paid orders download; unpaid, lapsed and unknown refused', async () => {
  const member = await subs.activateFromCheckout({
    email: 'guide-member@example.test', customerId: 'cus_guide', subscriptionId: 'sub_guide',
    status: 'active', currentPeriodEnd: future(),
  });
  db.upsertSubscriber({
    email: 'guide-lapsed@example.test', stripeCustomerId: 'cus_lapsed', stripeSubscriptionId: 'sub_lapsed',
    status: 'cancelled', currentPeriodEnd: past(), accessToken: 'lapsed-tok',
  });
  const sig = db.createSignal({ pair: 'XAU/USD', direction: 'BUY', entry: 1.1111, takeProfit: 1.1222, stopLoss: 1.1001 });
  const sigOrder = db.createOrder({ signalId: sig.id, buyerName: 'Buyer', buyerEmail: 'guide-sig@example.test', accessToken: 'sig-guide-tok' });
  db.markOrderPaid(sigOrder.id, 'pi_guide_sig');
  const indOrder = db.createIndicatorOrder({ product: 'bridge', buyerName: 'Buyer', buyerEmail: 'guide-ind@example.test', accessToken: 'ind-guide-tok', amountCents: 49900 });
  db.markIndicatorOrderPaid(indOrder.id, 'pi_guide_ind');
  const courseOrder = db.createCourseOrder({ buyerName: 'Buyer', buyerEmail: 'guide-course@example.test', accessToken: 'course-guide-tok', amountCents: 9700 });
  db.markCourseOrderPaid(courseOrder.id, 'pi_guide_course');
  const unpaid = db.createIndicatorOrder({ product: 'flr', buyerName: 'Buyer', buyerEmail: 'guide-unpaid@example.test', accessToken: 'unpaid-tok', amountCents: 14900 });

  const { child, base } = await startServer();
  try {
    await expectGuide(base, member.access_token);
    await expectGuide(base, 'sig-guide-tok');
    await expectGuide(base, 'ind-guide-tok');
    await expectGuide(base, 'course-guide-tok');
    assert.equal((await fetch(base + '/challenge-guide/unpaid-tok')).status, 404, 'unpaid order refused');
    assert.equal((await fetch(base + '/challenge-guide/lapsed-tok')).status, 404, 'lapsed member refused');
    assert.equal((await fetch(base + '/challenge-guide/not-a-real-token')).status, 404, 'unknown token refused');
  } finally {
    child.kill('SIGTERM');
  }
});
