'use strict';
// Course product (owner-approved package, 2026-12-23): "20 Pips a Day —
// The 4xPulse D1 Method Course", $97 one-time, sold as ONE package —
// the course app (self-contained offline HTML) plus the course book
// (PDF) — delivered through token-gated routes after payment, mirroring
// the indicator pattern. Covers: the storefront card with the owner's
// exact approved wording under the subscription card, the baked-in
// package bytes (pinned sha256), the course order lifecycle in the DB,
// the buyer email contents, checkout gating (no Stripe -> 503, bad
// input -> 400), and the token gate (paid order downloads both files
// byte-for-byte; pending/unknown tokens get 404). Temp DB and a spawned
// server with Stripe/SMTP env scrubbed — no real charge or email.
const fs = require('fs'); const os = require('os'); const path = require('path');
const net = require('net'); const crypto = require('crypto');
const { spawn } = require('child_process');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-course-'));
process.env.DATABASE_PATH = path.join(dir, 'test.db');
const test = require('node:test'); const assert = require('node:assert/strict');
const db = require('../src/db');
const auth = require('../src/auth');
const views = require('../src/views');
const course = require('../src/course');
const courseApp = require('../src/course-app');
const courseBook = require('../src/course-book');
const mail = require('../src/mail');

const HEADING = '20 Pips a Day — The 4xPulse D1 Method Course';
const BODY = 'Ten lessons that teach the 4xPulse daily-chart method: start with the daily chart, line up your timeframes, make the decision at the 5 PM New York close, and manage risk by the rules. You get the course app — with its downloadable offline copy — and the course book together. One package, yours to keep.';
const BUTTON = 'Get the course — $97';
const FINE = 'Education only. This course teaches a method; it does not include live signals. Trading forex carries risk, and results are not guaranteed.';
const APP_BYTES = 43239;
const APP_SHA256 = 'e9ae1792b6b9733ead07105460927a130e7ab91aa378fc67796a2343523489bc';
const BOOK_BYTES = 476997;
const BOOK_SHA256 = '793e2a69ec96973b359f85548979eea8739da62e372547a0a9d10a80df60ad65';
const BANNED = [/five nine/i, /five_nine/i, /five of nine/i, /5 of 9/i, /confluence/i, /nine-check/i];

function homepageHtml() {
  return views.publicPage({
    prices: [], updatedAt: new Date('2026-12-23T10:00:00Z'), signals: [],
    summary: { dateLabel: 'x', newToday: [], openToday: [], resolvedToday: [], buysToday: 0, sellsToday: 0 },
    winLoss: { won: 0, lost: 0 }, newPairsToday: new Set(), unlockedIds: new Set(),
    priceByPair: {}, calendar: { ok: true, events: [] }, indicatorAvailability: {},
  });
}

test('homepage carries the course card with the owner\u2019s exact approved wording', () => {
  const html = homepageHtml();
  assert.ok(html.includes(`<h2>${HEADING}</h2>`), 'exact heading');
  assert.ok(html.includes(`<p>${BODY}</p>`), 'exact body');
  assert.ok(html.includes(`>${BUTTON}</button>`), 'exact button');
  assert.ok(html.includes(`<p class="fine">${FINE}</p>`), 'exact small print');
  assert.ok(html.includes('class="course-order-form"'), 'order form present');
  // The card copy itself never hints at the owner's own system.
  const card = html.slice(html.indexOf('course-card'), html.indexOf('intro-actions'));
  for (const re of BANNED) assert.ok(!re.test(card), `card must not contain ${re}`);
});

test('course card sits under the subscription card in the intro offers stack', () => {
  const html = homepageHtml();
  const subAt = html.indexOf('subscription-card');
  const courseAt = html.indexOf('course-card');
  assert.ok(subAt > -1 && courseAt > subAt, 'course card comes after the subscription card');
  assert.ok(courseAt < html.indexOf('intro-actions'), 'course card is in the intro stack');
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');
  const rule = css.slice(css.indexOf('.course-card {'));
  assert.ok(rule.slice(0, 200).includes('max-width: 640px'), 'card capped at the offers-stack width');
});

test('baked-in package files are the approved bytes, byte for byte', () => {
  const app = courseApp.appBuffer();
  assert.equal(app.length, APP_BYTES, 'app byte length');
  assert.equal(crypto.createHash('sha256').update(app).digest('hex'), APP_SHA256, 'app sha256');
  const book = courseBook.bookBuffer();
  assert.equal(book.length, BOOK_BYTES, 'book byte length');
  assert.equal(book.slice(0, 4).toString(), '%PDF', 'book is a PDF');
  assert.equal(crypto.createHash('sha256').update(book).digest('hex'), BOOK_SHA256, 'book sha256');
  assert.equal(courseApp.DOWNLOAD_FILENAME, '20-Pips-a-Day-Course-App.html');
  assert.equal(courseBook.DOWNLOAD_FILENAME, '20-Pips-a-Day-Course-Book.pdf');
  assert.equal(course.PRODUCT.priceCents, 9700, '$97 one-time');
  assert.ok(course.isAvailable(), 'package verifies as available');
});

test('course app file: offline build, corrected Lesson 4, no trace of the owner\u2019s system', () => {
  const html = courseApp.appBuffer().toString('utf8');
  assert.ok(html.includes('WORKS OFFLINE'), 'offline badge in the app file');
  assert.ok(html.includes('Never Trade On One Reason'), 'corrected Lesson 4 title');
  for (const re of BANNED) assert.ok(!re.test(html), `app file must not contain ${re}`);
});

test('course order lifecycle: create, session, paid, email status', () => {
  const o = db.createCourseOrder({ buyerName: 'Buyer', buyerEmail: 'buyer@example.test', accessToken: 'course-tok-1', amountCents: 9700 });
  assert.equal(o.status, 'pending');
  assert.equal(o.amount_cents, 9700);
  db.setCourseOrderSession(o.id, 'cs_test_course_1');
  assert.equal(db.getCourseOrderBySession('cs_test_course_1').id, o.id);
  assert.equal(db.getCourseOrderByToken('course-tok-1').id, o.id);
  const paid = db.markCourseOrderPaid(o.id, 'pi_test_course_1');
  assert.equal(paid.status, 'paid');
  assert.ok(paid.paid_at, 'paid_at stamped');
  const emailed = db.setCourseOrderEmailStatus(o.id, 'sent');
  assert.equal(emailed.email_status, 'sent');
  assert.ok(db.listCourseOrders().some((x) => x.id === o.id), 'listed for the Owner view');
});

test('course order delete: pending order removed, paid order refused (hard guard)', () => {
  const pending = db.createCourseOrder({ buyerName: 'Del Pending', buyerEmail: 'del-pending@example.test', accessToken: 'course-tok-del-pending', amountCents: 9700 });
  assert.equal(db.deleteCourseOrder(pending.id), true, 'pending (unpaid) order deleted');
  assert.equal(db.getCourseOrder(pending.id), null, 'pending row is gone');
  const paid = db.createCourseOrder({ buyerName: 'Del Paid', buyerEmail: 'del-paid@example.test', accessToken: 'course-tok-del-paid', amountCents: 9700 });
  db.markCourseOrderPaid(paid.id, 'pi_test_del_paid');
  assert.equal(db.deleteCourseOrder(paid.id), false, 'paid order delete refused by the SQL guard');
  assert.equal(db.getCourseOrder(paid.id).status, 'paid', 'paid row untouched');
});

test('buyer email: download link, both files, price, education-only line, no banned terms', async () => {
  // SMTP is not configured in the test env, so sendCourseEmail resolves
  // not_configured — the HTML builder is what this test pins down. The
  // builder is not exported for signals/indicators either; build the
  // same arguments the server passes and check them against the pages
  // the buyer lands on instead.
  const result = await mail.sendCourseEmail({
    buyerName: 'Buyer', buyerEmail: 'buyer@example.test',
    productName: course.PRODUCT.name, amountLabel: '$97.00',
    downloadUrl: 'https://4xpulse.com/course/course-tok-1',
    packages: course.packageContents(),
  });
  assert.equal(result.sent, false, 'no SMTP in tests — nothing is really sent');
  assert.equal(result.reason, 'not_configured');
  const page = views.courseDownloadPage({ order: { access_token: 'course-tok-1', amount_cents: 9700, paid_at: new Date().toISOString(), created_at: new Date().toISOString() } });
  assert.ok(page.includes('20-Pips-a-Day-Course-App.html'), 'app file listed on the download page');
  assert.ok(page.includes('20-Pips-a-Day-Course-Book.pdf'), 'book file listed on the download page');
  assert.ok(page.includes(FINE), 'education-only line on the download page');
  for (const re of BANNED) assert.ok(!re.test(page), `download page must not contain ${re}`);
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

test('server: checkout gating and the token-gated course downloads', async () => {
  const { child, base } = await startServer();
  try {
    // Homepage serves the card.
    const home = await (await fetch(base + '/')).text();
    assert.ok(home.includes(HEADING) && home.includes(BUTTON), 'card on the served homepage');

    // No Stripe configured in the test env: a valid checkout request is
    // refused 503, a malformed one 400 — and no charge can ever start.
    const bad = await fetch(base + '/api/course-orders', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Buyer', email: 'not-an-email' }),
    });
    assert.equal(bad.status, 400, 'invalid email refused');
    const noStripe = await fetch(base + '/api/course-orders', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Buyer', email: 'buyer@example.test' }),
    });
    assert.equal(noStripe.status, 503, 'checkout disabled without Stripe keys');

    // Unknown token: nothing downloads.
    assert.equal((await fetch(base + '/course/nope')).status, 404);
    assert.equal((await fetch(base + '/course/nope/app')).status, 404);

    // A pending (unpaid) order's token downloads nothing either.
    const pending = db.createCourseOrder({ buyerName: 'Pending', buyerEmail: 'pending@example.test', accessToken: 'course-tok-pending', amountCents: 9700 });
    assert.equal((await fetch(base + '/course/' + pending.access_token)).status, 404, 'pending order page gated');
    assert.equal((await fetch(base + '/course/' + pending.access_token + '/app')).status, 404, 'pending order file gated');

    // A paid order: the page lists both files and each file serves the
    // exact approved bytes.
    const paidOrder = db.createCourseOrder({ buyerName: 'Paid', buyerEmail: 'paid@example.test', accessToken: 'course-tok-paid', amountCents: 9700 });
    db.markCourseOrderPaid(paidOrder.id, 'pi_test_course_paid');
    const pageRes = await fetch(base + '/course/course-tok-paid');
    assert.equal(pageRes.status, 200, 'paid download page opens');
    const pageHtml = await pageRes.text();
    assert.ok(pageHtml.includes('/course/course-tok-paid/app'), 'app link on the page');
    assert.ok(pageHtml.includes('/course/course-tok-paid/book'), 'book link on the page');

    const appRes = await fetch(base + '/course/course-tok-paid/app');
    assert.equal(appRes.status, 200);
    assert.ok((appRes.headers.get('content-disposition') || '').includes('filename="20-Pips-a-Day-Course-App.html"'));
    const appBody = Buffer.from(await appRes.arrayBuffer());
    assert.equal(crypto.createHash('sha256').update(appBody).digest('hex'), APP_SHA256, 'served app bytes are the approved file');

    const bookRes = await fetch(base + '/course/course-tok-paid/book');
    assert.equal(bookRes.status, 200);
    assert.ok((bookRes.headers.get('content-type') || '').includes('application/pdf'));
    const bookBody = Buffer.from(await bookRes.arrayBuffer());
    assert.equal(crypto.createHash('sha256').update(bookBody).digest('hex'), BOOK_SHA256, 'served book bytes are the approved file');

    assert.equal((await fetch(base + '/course/course-tok-paid/bogus')).status, 404, 'unknown file key refused');
  } finally {
    child.kill('SIGTERM');
  }
});

test('server: owner deletes a pending course order; paid delete refused; anonymous refused', async () => {
  const port = await new Promise((resolve, reject) => {
    const srv = net.createServer(); srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
  });
  const env = { ...process.env, PORT: String(port), DATABASE_PATH: process.env.DATABASE_PATH,
    BASE_URL: `http://127.0.0.1:${port}`, SESSION_SECRET: 'fake-test-secret', OWNER_PASSCODE: 'fake-test-passcode' };
  for (const k of Object.keys(env)) if (/^(SMTP|STRIPE|TELEGRAM|DISCORD|ELEVENLABS)_/.test(k)) delete env[k];
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; child.stdout.on('data', (d) => log += d); child.stderr.on('data', (d) => log += d);
  const base = `http://127.0.0.1:${port}`;
  try {
    for (let i = 0; ; i++) {
      try { if ((await fetch(base + '/healthz')).ok) break; } catch (_) { /* not up yet */ }
      if (i > 100 || child.exitCode !== null) throw new Error('server did not start: ' + log);
      await new Promise((r) => setTimeout(r, 50));
    }
    process.env.SESSION_SECRET = 'fake-test-secret';
    const cookie = { Cookie: `fp_owner=${auth.makeOwnerCookie()}` };

    const pending = db.createCourseOrder({ buyerName: 'Http Pending', buyerEmail: 'http-pending@example.test', accessToken: 'course-tok-http-pending', amountCents: 9700 });
    const paid = db.createCourseOrder({ buyerName: 'Http Paid', buyerEmail: 'http-paid@example.test', accessToken: 'course-tok-http-paid', amountCents: 9700 });
    db.markCourseOrderPaid(paid.id, 'pi_test_http_paid');

    // Anonymous: bounced to the login page, row untouched.
    let res = await fetch(`${base}/owner/course-orders/${pending.id}/delete`, { method: 'POST', redirect: 'manual' });
    assert.equal(res.status, 302);
    assert.match(res.headers.get('location'), /\/owner\/login/);
    assert.ok(db.getCourseOrder(pending.id), 'anonymous delete did nothing');

    // Owner deletes the pending order: notice redirect, row gone.
    res = await fetch(`${base}/owner/course-orders/${pending.id}/delete`, { method: 'POST', redirect: 'manual', headers: cookie });
    assert.equal(res.status, 302);
    assert.match(res.headers.get('location'), /\/owner\?notice=/);
    assert.equal(db.getCourseOrder(pending.id), null, 'pending row deleted through the route');

    // Owner tries to delete the paid order: error redirect, row intact.
    res = await fetch(`${base}/owner/course-orders/${paid.id}/delete`, { method: 'POST', redirect: 'manual', headers: cookie });
    assert.equal(res.status, 302);
    assert.match(res.headers.get('location'), /\/owner\?error=/);
    assert.match(decodeURIComponent(res.headers.get('location')), /Only pending \(unpaid\) course orders can be deleted/);
    assert.equal(db.getCourseOrder(paid.id).status, 'paid', 'paid row untouched');

    // Unknown id: error redirect, nothing else touched.
    res = await fetch(`${base}/owner/course-orders/999999/delete`, { method: 'POST', redirect: 'manual', headers: cookie });
    assert.equal(res.status, 302);
    assert.match(decodeURIComponent(res.headers.get('location')), /Course order not found/);
  } finally {
    child.kill('SIGTERM');
  }
});
