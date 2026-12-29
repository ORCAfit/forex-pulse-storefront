'use strict';
// Member Forex 5 PM Rule board (owner order 2026-12-29): the board
// is a member benefit under the subscriber's personal token, at
// /bridge/:token/board, re-checked against the subscription access
// rule on every hit — page and data alike. The board holds the
// member's OWN reads for one session date; entries are sanitized on
// save (16 pairs only, three directions only, a pair is read only
// with direction + levels + setup). Temp DB only; the server test
// spawns server.js on a local port with Stripe/SMTP env scrubbed.
const fs = require('fs'); const os = require('os'); const path = require('path');
const net = require('net');
const { spawn } = require('child_process');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-member-board-'));
process.env.DATABASE_PATH = path.join(dir, 'test.db');
const test = require('node:test'); const assert = require('node:assert/strict');
const db = require('../src/db');
const mailReal = require('../src/mail');
const views = require('../src/views');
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

test('welcome email carries the board link for the member token', async () => {
  const sub = await activate('board-member@example.test');
  const w = sent.welcome[sent.welcome.length - 1];
  assert.equal(w.boardUrl, `https://4xpulse.com/bridge/${sub.access_token}/board`, 'welcome email carries the member board link');
  assert.equal(subs.boardLink(sub), w.boardUrl, 'service boardLink matches the emailed link');
});

test('welcome email html: board block with the link; no block without a link', () => {
  const html = mailReal.subscriptionWelcomeEmailHtml({
    subscriberLink: 'https://4xpulse.com/s/TOK', calculatorUrl: null,
    manageUrl: 'https://4xpulse.com/subscription/manage/TOK',
    bridgeUrl: 'https://4xpulse.com/bridge/TOK',
    boardUrl: 'https://4xpulse.com/bridge/TOK/board',
  });
  assert.ok(html.includes('Included with your membership: the Forex 5 PM Rule board'), 'board heading present');
  assert.ok(html.includes('https://4xpulse.com/bridge/TOK/board'), 'board link present');
  const noBoard = mailReal.subscriptionWelcomeEmailHtml({
    subscriberLink: 'https://4xpulse.com/s/TOK', calculatorUrl: null,
    manageUrl: 'https://4xpulse.com/subscription/manage/TOK',
    bridgeUrl: 'https://4xpulse.com/bridge/TOK',
  });
  assert.ok(!noBoard.includes('/board'), 'no board link when none is passed');
});

test('board page carries the owner board text and all 16 pairs; not-found without a subscriber', () => {
  const page = views.memberBoardPage({ subscriber: { access_token: 'TOK' } });
  assert.ok(page.includes('Forex 5 PM Rule'), 'board title');
  assert.ok(page.includes('No signal is called until all 16 family members are read'), 'the rule, verbatim');
  for (const pair of views.BOARD_PAIRS) assert.ok(page.includes(pair), `pair on the page: ${pair}`);
  assert.equal(views.BOARD_PAIRS.length, 16, 'exactly 16 pairs');
  assert.ok(page.includes('/board/data') && page.includes('"TOK"'), 'page talks to its own data route with its token');
  const missing = views.memberBoardPage({ subscriber: null });
  assert.ok(missing.includes('Board not found'), 'no subscriber — not-found page');
});

test('member Bridge page links the board; the purchaser download page does not', () => {
  const member = views.memberBridgeDownloadPage({ subscriber: { access_token: 'TOK' } });
  assert.ok(member.includes('Your Forex 5 PM Rule board'), 'board block on the member page');
  assert.ok(member.includes('/bridge/TOK/board'), 'board link on the member page');
  const purchaser = views.indicatorDownloadPage({ order: { access_token: 'PTOK', product: 'bridge', amount_cents: 49900, paid_at: null, created_at: new Date().toISOString() } });
  assert.ok(!purchaser.includes('5 PM Rule board'), 'no member board block on the purchaser page');
});

test('db round-trip: save and read a board; a second save replaces it', () => {
  const entries = { EURUSD: { dir: 'BUY', levels: '1.0800', setup: 'bounce', read: true } };
  db.saveMemberBoard(987001, '2026-12-29', entries);
  assert.deepEqual(db.getMemberBoard(987001, '2026-12-29'), entries);
  db.saveMemberBoard(987001, '2026-12-29', {});
  assert.deepEqual(db.getMemberBoard(987001, '2026-12-29'), {});
  assert.equal(db.getMemberBoard(987001, '2026-12-30'), null, 'other date untouched');
  assert.equal(db.getMemberBoard(987002, '2026-12-29'), null, 'other member untouched');
});

test('server: board page + data are member-only and the save is sanitized', async () => {
  const active = await activate('board-live@example.test');
  const lapsed = await activate('board-lapsed@example.test');
  db.updateSubscriberFromStripe(lapsed.stripe_subscription_id, { status: 'canceled', currentPeriodEnd: past() });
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
    // Unknown token: page and data both refuse.
    assert.equal((await fetch(base + '/bridge/NOPE/board')).status, 404, 'unknown token — no board page');
    assert.equal((await fetch(base + '/bridge/NOPE/board/data?date=2026-12-29')).status, 404, 'unknown token — no board data');
    // Lapsed member: same refusal.
    assert.equal((await fetch(base + `/bridge/${lapsed.access_token}/board`)).status, 404, 'lapsed member — no board page');
    // Active member: page renders.
    const page = await fetch(base + `/bridge/${active.access_token}/board`);
    assert.equal(page.status, 200, 'active member gets the board page');
    assert.ok((await page.text()).includes('THE 5 PM RULE'), 'board page carries the rule');
    // Empty board first.
    const empty = await (await fetch(base + `/bridge/${active.access_token}/board/data?date=2026-12-29`)).json();
    assert.deepEqual(empty.entries, {}, 'no entries before the first save');
    // Save with junk mixed in: unknown pair, bad direction, and a
    // read flag with missing fields must all be cleaned.
    const post = await fetch(base + `/bridge/${active.access_token}/board/data`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ date: '2026-12-29', entries: {
        EURUSD: { dir: 'BUY', levels: '1.0800 / 1.0750', setup: 'bounce off the level', read: true },
        GBPUSD: { dir: 'SIDEWAYS', levels: 'x', setup: 'y', read: true },
        XXXYYY: { dir: 'BUY', levels: '1', setup: 's', read: true },
        USDJPY: { dir: 'SELL', levels: '', setup: '', read: true },
      } }),
    });
    assert.equal(post.status, 200, 'save accepted');
    const saved = (await post.json()).entries;
    assert.deepEqual(saved.EURUSD, { dir: 'BUY', levels: '1.0800 / 1.0750', setup: 'bounce off the level', read: true }, 'clean entry kept whole');
    assert.equal(saved.GBPUSD.dir, '', 'bad direction dropped');
    assert.equal(saved.GBPUSD.read, false, 'read dropped with a bad direction');
    assert.equal(saved.XXXYYY, undefined, 'unknown pair dropped');
    assert.equal(saved.USDJPY.read, false, 'read dropped without levels and setup');
    // And it persists for the next load.
    const loaded = await (await fetch(base + `/bridge/${active.access_token}/board/data?date=2026-12-29`)).json();
    assert.deepEqual(loaded.entries, saved, 'saved board reloads exactly');
    // Bad date refused.
    assert.equal((await fetch(base + `/bridge/${active.access_token}/board/data?date=soon`)).status, 400, 'bad date refused');
  } finally {
    child.kill('SIGTERM');
  }
});
