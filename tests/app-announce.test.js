'use strict';
// Owner "Announce the app" button (owner order, 2026-12-19): one
// Owner-only button posts one fixed app-link message to Telegram and
// Discord through the existing notify channels, records each press per
// channel, and shows the last result in the Owner view. Fake channel
// functions and a temp DB only — no real network, no production data.
const fs = require('fs'); const os = require('os'); const path = require('path');
const net = require('net');
const { spawn, execFileSync } = require('child_process');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-app-announce-'));
process.env.DATABASE_PATH = path.join(dir, 'test.db');
for (const k of Object.keys(process.env)) if (/^(SMTP_|TELEGRAM_|DISCORD_)/.test(k)) delete process.env[k];
const test = require('node:test'); const assert = require('node:assert/strict');
const views = require('../src/views');
const notify = require('../src/notify');
const db = require('../src/db');
const auth = require('../src/auth');

const BUTTON = 'Post app link to Telegram & Discord';
const MESSAGE = '📲 The Forex Pulse app is here. Get daily D1 signals right on your phone — install it free: https://4xpulse.com/app';

function ownerHtml(extra = {}) {
  return views.ownerPage({
    signals: [], orders: [], indicatorOrders: [], leads: [], alertSubscribers: [],
    pairStats: {}, todayPairStats: {}, dailySummary: null, storeHealth: null,
    smtpConfigured: true, fiveNineDrafts: [], closingEmails: [], tp3Recommendations: [],
    tp3RecommendationEmails: [], tp3RecommendationOwnerEmails: [], levelHitEmails: [],
    notice: '', error: '', ...extra,
  });
}

test('Owner view carries the Announce the app block; the homepage does not', () => {
  const html = ownerHtml();
  assert.ok(html.includes('<h2>Announce the app</h2>'), 'block heading present');
  assert.ok(html.includes('action="/owner/announce-app"'), 'form posts to the owner route');
  assert.ok(html.includes(BUTTON), 'exact button label present');
  assert.ok(html.includes("confirm('Post the app link to Telegram and Discord now?')"), 'confirm step before sending');
  assert.ok(html.includes('No app announcement posted yet.'), 'empty state shown');
  // Near Store health: the block sits right after the Store health card.
  assert.ok(html.indexOf('Store health') < html.indexOf('Announce the app'), 'block follows Store health');
  assert.ok(html.indexOf('Announce the app') < html.indexOf('Daily summary'), 'block stays near the top');

  const home = views.publicPage({
    prices: [], updatedAt: new Date().toISOString(), signals: [],
    summary: { newToday: [], openToday: [], resolvedToday: [], dateLabel: 'Test', buysToday: 0, sellsToday: 0 },
    winLoss: { won: 0, lost: 0 }, newPairsToday: new Set(), unlockedIds: new Set(),
    priceByPair: {}, calendar: { events: [], ok: false }, indicatorAvailability: {},
  });
  assert.ok(!home.includes(BUTTON), 'no announce button on the homepage');
  assert.ok(!home.includes('/owner/announce-app'), 'no announce route on the homepage');
});

test('Owner view shows the last announcement result per channel with its time', () => {
  const html = ownerHtml({
    appAnnouncements: {
      telegram: { channel: 'telegram', status: 'sent', error: null, created_at: '2026-12-19T10:26:00.000Z' },
      discord: { channel: 'discord', status: 'failed', error: 'HTTP 500 — boom', created_at: '2026-12-19T10:26:00.000Z' },
    },
  });
  assert.ok(html.includes('Telegram: <b>Posted</b>'), 'telegram posted line');
  assert.ok(html.includes('Discord: <b>Failed</b>'), 'discord failed line');
  assert.ok(html.includes('HTTP 500 — boom'), 'short error shown');
  assert.ok(html.includes('(New York)'), 'Eastern time label shown');
  assert.ok(!html.includes('No app announcement posted yet.'), 'empty state replaced');

  const nc = ownerHtml({
    appAnnouncements: {
      telegram: { channel: 'telegram', status: 'not_configured', error: null, created_at: '2026-12-19T10:26:00.000Z' },
      discord: null,
    },
  });
  assert.ok(nc.includes('Telegram: <b>Not configured</b>'), 'not configured line');
});

test('postAppAnnouncement sends the exact message to both channels and records both rows', async () => {
  assert.equal(notify.APP_ANNOUNCEMENT_TEXT, MESSAGE);
  const calls = [];
  const before = db.listAppAnnouncements(100).length;
  const r = await notify.postAppAnnouncement({
    postToTelegramDetailed: async (text) => { calls.push(['telegram', text]); return { status: 'sent', error: null }; },
    postToDiscordDetailed: async (text) => { calls.push(['discord', text]); return { status: 'sent', error: null }; },
  });
  assert.deepEqual(r, { telegram: 'sent', discord: 'sent' });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map((c) => c[0]).sort(), ['discord', 'telegram']);
  for (const [, text] of calls) assert.equal(text, MESSAGE, 'exact message sent');
  const rows = db.listAppAnnouncements(100);
  assert.equal(rows.length, before + 2, 'one row per channel recorded');
  const latest = db.getLatestAppAnnouncements();
  assert.equal(latest.telegram.status, 'sent');
  assert.equal(latest.discord.status, 'sent');
  assert.equal(latest.telegram.error, null);
});

test('one channel not configured: the other still posts; a second press records a new post', async () => {
  const before = db.listAppAnnouncements(100).length;
  const deps = {
    postToTelegramDetailed: async () => ({ status: 'not_configured', error: null }),
    postToDiscordDetailed: async () => ({ status: 'sent', error: null }),
  };
  const r1 = await notify.postAppAnnouncement(deps);
  assert.deepEqual(r1, { telegram: 'not_configured', discord: 'sent' });
  const latest = db.getLatestAppAnnouncements();
  assert.equal(latest.telegram.status, 'not_configured');
  assert.equal(latest.discord.status, 'sent');
  // A second press is a deliberate new post: two more rows, never a
  // silent merge with the first press.
  const r2 = await notify.postAppAnnouncement(deps);
  assert.deepEqual(r2, { telegram: 'not_configured', discord: 'sent' });
  assert.equal(db.listAppAnnouncements(100).length, before + 4);
});

test('a failed channel records a short error; a throwing channel counts as failed', async () => {
  const r = await notify.postAppAnnouncement({
    postToTelegramDetailed: async () => ({ status: 'failed', error: 'HTTP 500 — ' + 'x'.repeat(500) }),
    postToDiscordDetailed: async () => { throw new Error('socket blew up'); },
  });
  assert.deepEqual(r, { telegram: 'failed', discord: 'failed' });
  const latest = db.getLatestAppAnnouncements();
  assert.equal(latest.telegram.status, 'failed');
  assert.ok(latest.telegram.error.startsWith('HTTP 500 — '), 'error kept');
  assert.ok(latest.telegram.error.length <= 300, 'error kept short');
  assert.equal(latest.discord.status, 'failed');
  assert.equal(latest.discord.error, 'socket blew up');
});

test('route requires Owner auth; an authed press records per-channel results', async () => {
  const dbPath = path.join(dir, 'server.db');
  const port = await new Promise((resolve, reject) => {
    const srv = net.createServer(); srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
  });
  const env = { ...process.env, PORT: String(port), DATABASE_PATH: dbPath, BASE_URL: `http://127.0.0.1:${port}`,
    SESSION_SECRET: 'fake-test-secret', OWNER_PASSCODE: 'fake-test-passcode' };
  for (const k of Object.keys(env)) if (/^(SMTP|STRIPE|TELEGRAM|DISCORD|ELEVENLABS)_/.test(k)) delete env[k];
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; child.stdout.on('data', (d) => log += d); child.stderr.on('data', (d) => log += d);
  const base = `http://127.0.0.1:${port}`;
  const readRows = () => JSON.parse(execFileSync(process.execPath, ['-e',
    `const db=require(${JSON.stringify(path.join(__dirname, '..', 'src', 'db'))});console.log(JSON.stringify(db.listAppAnnouncements(10)))`],
    { env: { ...process.env, DATABASE_PATH: dbPath }, encoding: 'utf8' }));
  try {
    for (let i = 0; ; i++) {
      try { if ((await fetch(base + '/healthz')).ok) break; } catch (_) { /* not up yet */ }
      if (i > 100 || child.exitCode !== null) throw new Error('server did not start: ' + log);
      await new Promise((r) => setTimeout(r, 50));
    }
    // Unauthenticated: bounced to the Owner login, nothing posted or recorded.
    let res = await fetch(base + '/owner/announce-app', { method: 'POST', redirect: 'manual' });
    assert.equal(res.status, 302);
    assert.match(res.headers.get('location'), /\/owner\/login/);
    assert.equal(readRows().length, 0, 'no rows from an unauthenticated press');

    // Authenticated: with no Telegram/Discord env in this test server,
    // both channels report not configured and the press is recorded.
    process.env.SESSION_SECRET = 'fake-test-secret';
    res = await fetch(base + '/owner/announce-app', {
      method: 'POST', redirect: 'manual',
      headers: { Cookie: `fp_owner=${auth.makeOwnerCookie()}` },
    });
    assert.equal(res.status, 302);
    assert.match(res.headers.get('location'), /\/owner\?notice=/);
    const rows = readRows();
    assert.equal(rows.length, 2, 'one row per channel');
    assert.deepEqual(rows.map((r) => r.channel).sort(), ['discord', 'telegram']);
    assert.ok(rows.every((r) => r.status === 'not_configured'), 'both not configured in this env');

    // The Owner page itself now shows the button and the last result.
    const page = await fetch(base + '/owner', { headers: { Cookie: `fp_owner=${auth.makeOwnerCookie()}` } });
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.ok(html.includes(BUTTON), 'button on the served Owner page');
    assert.ok(html.includes('Telegram: <b>Not configured</b>'), 'last result on the served Owner page');
  } finally {
    child.kill('SIGTERM');
    delete process.env.SESSION_SECRET;
  }
});
