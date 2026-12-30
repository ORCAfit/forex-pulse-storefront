'use strict';
// Auto-publish switch (owner's order, 2026-12-30): a persistent
// on/off setting on the Owner page. OFF (default) — drafts wait for
// his Publish or Discard click, exactly as before. ON — a brand-new
// draft publishes itself in the ingest request itself, through the
// same publish gates (D1 only, public pair) and the same announce
// path as the Publish click. The switch stays where he leaves it.
const fs = require('fs'); const os = require('os'); const path = require('path');
const crypto = require('crypto'); const net = require('net');
const { spawn } = require('child_process');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-auto-publish-'));
process.env.DATABASE_PATH = path.join(dir, 'test.db');
const test = require('node:test'); const assert = require('node:assert/strict');
const views = require('../src/views');
const db = require('../src/db');

function ownerDraftsBox(autoPublish) {
  const html = views.ownerPage({
    signals: [], orders: [], indicatorOrders: [], courseOrders: [], leads: [], alertSubscribers: [],
    subscribers: [], pairStats: {}, todayPairStats: {}, dailySummary: null, storeHealth: null,
    smtpConfigured: true, fiveNineDrafts: [], fiveNineAutoPublish: autoPublish,
    tp3Recommendations: [], tp3RecommendationOwnerEmails: [], levelHitEmails: [],
    appAnnouncements: [], notice: '', error: '',
  });
  const a = html.indexOf('<h2>Five Nine Entry drafts');
  assert.notEqual(a, -1);
  const b = html.indexOf('</section>', a);
  return html.slice(a, b);
}

test('owner drafts box shows the switch state and the flip form', () => {
  const off = ownerDraftsBox(false);
  assert.ok(off.includes('Auto-publish is OFF'));
  assert.ok(off.includes('action="/owner/five-nine-entry/auto-publish"'));
  assert.ok(off.includes('name="auto_publish" value="on"'));
  assert.ok(off.includes('Turn auto-publish on'));
  const on = ownerDraftsBox(true);
  assert.ok(on.includes('Auto-publish is ON'));
  assert.ok(on.includes('name="auto_publish" value="off"'));
  assert.ok(on.includes('Turn auto-publish off'));
});

test('ingest auto-publishes only while the switch is on, gates still apply', async () => {
  const port = await new Promise((resolve, reject) => {
    const srv = net.createServer(); srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
  });
  const key = crypto.randomBytes(24).toString('hex'); // fake, child env only
  const env = { ...process.env, PORT: String(port), DATABASE_PATH: process.env.DATABASE_PATH,
    FIVE_NINE_ENTRY_INGEST_KEY: key, OWNER_PASSCODE: 'fake-test-passcode',
    BASE_URL: `http://127.0.0.1:${port}` };
  for (const k of Object.keys(env)) if (/^(SMTP|STRIPE|TELEGRAM|DISCORD|ELEVENLABS)_/.test(k)) delete env[k];
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')],
    { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; child.stdout.on('data', (d) => log += d); child.stderr.on('data', (d) => log += d);
  try {
    for (let i = 0; ; i++) {
      try { if ((await fetch(`http://127.0.0.1:${port}/healthz`)).ok) break; } catch (_) {}
      if (i > 100 || child.exitCode !== null) throw new Error('server did not start: ' + log);
      await new Promise((r) => setTimeout(r, 50));
    }
    const post = async (body) => {
      const res = await fetch(`http://127.0.0.1:${port}/api/five-nine-entry/records`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Five-Nine-Entry-Key': key },
        body: JSON.stringify(body) });
      return { status: res.status, body: await res.json() };
    };
    const record = (clientId, extra) => Object.assign({
      client_id: clientId, pair: 'AUDJPY', timeframe: 'D1', direction: 'BUY', rank: '',
      opening_price: 105.100, opening_time: '2026.12.30 10:00:00', stop_loss: 104.300,
      renko_dot: 'MAIN', renko_dot_time: '2026.12.30 00:00:00', tp1: 105.900, tp2: 106.700,
      tp3_status: 'waiting', tp3_price: null, tp3_time: null,
    }, extra || {});

    // Default is OFF: a new draft waits, no signal is posted.
    assert.equal(db.getSetting('five_nine_auto_publish'), null);
    let r = await post(record('auto-off-1'));
    assert.equal(r.status, 201);
    assert.equal(r.body.status, 'draft');
    assert.equal(db.getFiveNineDraftByClientId('auto-off-1').status, 'draft');
    assert.equal(db.listSignals().filter((s) => s.source === 'five_nine_entry').length, 0);

    // Switch ON (set through the same setting the Owner route writes):
    // the next new draft publishes itself in the ingest request.
    db.setSetting('five_nine_auto_publish', 'on');
    r = await post(record('auto-on-1'));
    assert.equal(r.status, 201);
    assert.equal(r.body.status, 'published');
    const pub = db.getFiveNineDraftByClientId('auto-on-1');
    assert.equal(pub.status, 'published');
    assert.ok(pub.signal_id);
    const sig = db.getSignal(pub.signal_id);
    assert.equal(sig.pair, 'AUD/JPY');
    assert.equal(sig.direction, 'BUY');
    assert.equal(sig.status, 'open');

    // The gates still apply while ON: a non-D1 draft stays a draft.
    r = await post(record('auto-on-h4', { timeframe: 'H4' }));
    assert.equal(r.status, 201);
    assert.equal(r.body.status, 'draft');
    assert.equal(db.getFiveNineDraftByClientId('auto-on-h4').status, 'draft');

    // A TP3 event for the auto-published draft still lands on the
    // published signal (the publish did not break the record chain).
    r = await post(record('auto-on-1', { tp3_status: 'flipped', tp3_price: 107.500, tp3_time: '2026.12.30 12:00:00' }));
    assert.equal(r.status, 200);
    assert.equal(db.getSignal(pub.signal_id).tp3_status, 'flipped');

    // Switch back OFF: new drafts wait again. The setting persists.
    db.setSetting('five_nine_auto_publish', 'off');
    r = await post(record('auto-off-2'));
    assert.equal(r.status, 201);
    assert.equal(r.body.status, 'draft');
    assert.equal(db.getFiveNineDraftByClientId('auto-off-2').status, 'draft');

    // The Owner toggle route flips the same setting (login first).
    const login = await fetch(`http://127.0.0.1:${port}/owner/login`, {
      method: 'POST', redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'passcode=fake-test-passcode' });
    const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
    assert.ok(cookie);
    const flip = await fetch(`http://127.0.0.1:${port}/owner/five-nine-entry/auto-publish`, {
      method: 'POST', redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie },
      body: 'auto_publish=on' });
    assert.equal(flip.status, 302);
    assert.equal(db.getSetting('five_nine_auto_publish'), 'on');
    const ownerHtml = await (await fetch(`http://127.0.0.1:${port}/owner`, { headers: { Cookie: cookie } })).text();
    assert.ok(ownerHtml.includes('Auto-publish is ON'));
  } finally {
    child.kill('SIGKILL');
  }
});
