'use strict';
// Auto-compile robot delivery (owner order 2026-12-28): Bridge buyers
// and members enter their MT4 account numbers on their download page
// / Bridge page; the site queues ONE robot-build job; a worker on the
// owner's VPS polls the queue over an HMAC-signed API, compiles the
// personal Executor, and posts the .ex4 back; the site emails it to
// the customer and deletes its copy. Covers:
//  - job queueing: create, replace-while-queued, new job after done,
//    member jobs carrying the paid period end as the expiry
//  - form validation (digits only, 1–3 accounts) on both pages
//  - the worker API: unsigned / bad-signature requests get 403 and no
//    data; signed requests see the queue with FULL account numbers
//  - completion: the .ex4 is emailed as an attachment and the stored
//    file is deleted; the job is marked done
//  - failure: the job is marked failed, the OWNER is notified, and
//    nothing is emailed to the customer
//  - the Owner page masks account numbers (last four digits only)
// Temp DB only; spawned servers run with Stripe/SMTP env scrubbed and
// a test COMPILE_WORKER_SECRET — no real compile, charge or email.
const fs = require('fs'); const os = require('os'); const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { spawn } = require('child_process');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-robot-builds-'));
process.env.DATABASE_PATH = path.join(dir, 'test.db');
const test = require('node:test'); const assert = require('node:assert/strict');
const db = require('../src/db');
const views = require('../src/views');
const mailReal = require('../src/mail');
const { createRobotBuildService } = require('../src/robot-builds');
const { createSubscriptionService } = require('../src/subscriptions');

const WORKER_SECRET = 'test-compile-worker-secret-0123456789';
const sign = (bodyBuf) => crypto.createHmac('sha256', WORKER_SECRET).update(bodyBuf).digest('hex');

// --- db queue semantics ------------------------------------------------------
test('db: queue creates one job; re-entry while queued replaces its accounts', () => {
  const j1 = db.queueRobotBuild({ email: 'Queue@Example.test', buyerName: 'Q', kind: 'purchase', accounts: [111, 222] });
  assert.equal(j1.status, 'queued');
  assert.deepEqual(j1.accounts, [111, 222]);
  assert.equal(j1.email, 'queue@example.test', 'email normalised');
  const j2 = db.queueRobotBuild({ email: 'queue@example.test', kind: 'purchase', accounts: [333] });
  assert.equal(j2.id, j1.id, 'same job — replaced, not duplicated');
  assert.deepEqual(j2.accounts, [333]);
  assert.equal(db.listQueuedRobotBuilds().filter((j) => j.email === 'queue@example.test').length, 1, 'still one queued job');
});

test('db: after a job completes, a new entry is a new job; member jobs carry the period end', () => {
  const j1 = db.queueRobotBuild({ email: 'again@example.test', kind: 'member', accounts: [444], expiry: '2027-02-15T00:00:00.000Z' });
  assert.equal(j1.expiry, '2027-02-15T00:00:00.000Z', 'member job carries the paid period end');
  db.completeRobotBuild(j1.id);
  const done = db.getRobotBuild(j1.id);
  assert.equal(done.status, 'done');
  assert.ok(done.completed_at, 'completion timestamp recorded');
  const j2 = db.queueRobotBuild({ email: 'again@example.test', kind: 'member', accounts: [555], expiry: '2027-03-15T00:00:00.000Z' });
  assert.notEqual(j2.id, j1.id, 'a done job is history — the new entry is a new job');
  assert.equal(j2.status, 'queued');
  assert.equal(db.getLatestRobotBuild('again@example.test', 'member').id, j2.id, 'latest job is the new one');
});

// --- service: completion + failure -------------------------------------------
function fakeMailSvc() {
  const calls = { robot: [], ownerFail: [] };
  const mail = {
    ownerEmailRecipients: () => ['owner@example.test'],
    sendRobotEmail: async ({ buyerName, buyerEmail, kind, filePath }) => {
      calls.robot.push({
        buyerName, buyerEmail, kind, filePath,
        existedDuringSend: fs.existsSync(filePath),
        content: fs.existsSync(filePath) ? fs.readFileSync(filePath) : null,
      });
      return { sent: true };
    },
    sendRobotBuildFailedOwnerEmail: async ({ to, job, reason }) => {
      calls.ownerFail.push({ to, jobId: job.id, reason });
      return { sent: true };
    },
  };
  return { calls, mail };
}

test('service: completion emails the .ex4 as an attachment, deletes the file, marks done', async () => {
  const { calls, mail } = fakeMailSvc();
  const storageDir = path.join(dir, 'svc-a');
  const svc = createRobotBuildService({ db, mail, storageDir });
  const job = db.queueRobotBuild({ email: 'done@example.test', buyerName: 'Dee', kind: 'purchase', accounts: [123456] });
  const ex4 = Buffer.from('FAKE-EX4-BYTES');
  const r = await svc.completeJob(job.id, ex4);
  assert.deepEqual(r, { ok: true, emailed: true });
  assert.equal(calls.robot.length, 1, 'exactly one robot email');
  assert.equal(calls.robot[0].buyerEmail, 'done@example.test');
  assert.equal(calls.robot[0].existedDuringSend, true, 'the stored file existed for the send');
  assert.ok(calls.robot[0].content.equals(ex4), 'the attachment carried the posted bytes');
  assert.equal(fs.existsSync(calls.robot[0].filePath), false, 'the stored file is deleted after the send');
  assert.equal(db.getRobotBuild(job.id).status, 'done');
  assert.equal(calls.ownerFail.length, 0, 'no owner failure notice on success');
});

test('service: failure marks the job failed, notifies the owner, emails the customer nothing', async () => {
  const { calls, mail } = fakeMailSvc();
  const svc = createRobotBuildService({ db, mail, storageDir: path.join(dir, 'svc-b') });
  const job = db.queueRobotBuild({ email: 'fail@example.test', kind: 'member', accounts: [987654321], expiry: '2027-02-15T00:00:00.000Z' });
  const r = await svc.failJob(job.id, 'MetaEditor reported 2 errors');
  assert.deepEqual(r, { ok: true });
  const after = db.getRobotBuild(job.id);
  assert.equal(after.status, 'failed');
  assert.equal(after.fail_reason, 'MetaEditor reported 2 errors');
  assert.equal(calls.robot.length, 0, 'nothing emailed to the customer');
  assert.equal(calls.ownerFail.length, 1, 'owner notified once');
  assert.equal(calls.ownerFail[0].to, 'owner@example.test');
  assert.equal(calls.ownerFail[0].jobId, job.id);
});

test('service: a failed delivery email fails the job and notifies the owner (never silent)', async () => {
  const { calls, mail } = fakeMailSvc();
  mail.sendRobotEmail = async () => ({ sent: false, reason: 'not_configured' });
  const svc = createRobotBuildService({ db, mail, storageDir: path.join(dir, 'svc-c') });
  const job = db.queueRobotBuild({ email: 'nomail@example.test', kind: 'purchase', accounts: [222333] });
  const r = await svc.completeJob(job.id, Buffer.from('EX4'));
  assert.equal(r.ok, true);
  assert.equal(r.emailed, false);
  const after = db.getRobotBuild(job.id);
  assert.equal(after.status, 'failed', 'an undelivered robot is a failed job, not a done one');
  assert.ok(after.fail_reason.includes('delivery email failed'), 'reason recorded');
  assert.equal(calls.ownerFail.length, 1, 'owner notified');
  // The temp file is gone even on this path.
  assert.deepEqual(fs.readdirSync(path.join(dir, 'svc-c')).filter((f) => f.endsWith('.ex4')), [], 'no .ex4 left stored');
});

test('service: unknown and already-finished jobs are refused', async () => {
  const { mail } = fakeMailSvc();
  const svc = createRobotBuildService({ db, mail, storageDir: path.join(dir, 'svc-d') });
  assert.equal((await svc.completeJob(999999, Buffer.from('x'))).status, 404);
  assert.equal((await svc.failJob(999999, 'x')).status, 404);
  const job = db.queueRobotBuild({ email: 'twice@example.test', kind: 'purchase', accounts: [1] });
  await svc.failJob(job.id, 'boom');
  assert.equal((await svc.completeJob(job.id, Buffer.from('x'))).status, 409, 'a failed job cannot be completed');
  assert.equal((await svc.failJob(job.id, 'again')).status, 409, 'a failed job cannot fail twice');
});

// --- views + emails ------------------------------------------------------------
test('pages: the robot form carries the approved heading and line on both pages', () => {
  const form = { formAction: '/x/robot', job: null };
  const dl = views.indicatorDownloadPage({
    order: { product: 'bridge', buyer_name: 'B', buyer_email: 'b@example.test', amount_cents: 49900, access_token: 'TOK', paid_at: null, created_at: new Date().toISOString() },
    robot: form,
  });
  assert.ok(dl.includes('Your personal robot'), 'heading on the purchaser page');
  assert.ok(dl.includes('Enter the MT4 account numbers this robot may run on — up to three. Your robot is built for those accounts and emailed to you.'), 'approved line on the purchaser page');
  const mb = views.memberBridgeDownloadPage({ subscriber: { access_token: 'TOK' }, robot: form });
  assert.ok(mb.includes('Your personal robot'), 'heading on the member page');
  assert.ok(mb.includes('Enter the MT4 account numbers this robot may run on — up to three.'), 'approved line on the member page');
  // No robot data — no form (non-Bridge products, lapsed members).
  const plain = views.indicatorDownloadPage({ order: null });
  assert.ok(!plain.includes('Your personal robot'), 'no form without robot data');
});

test('owner page: robot builds listed with masked account numbers only', () => {
  const page = views.ownerPage({
    signals: [], orders: [], indicatorOrders: [], courseOrders: [], leads: [],
    alertSubscribers: [], subscribers: [], pairStats: [], todayPairStats: {},
    dailySummary: null, storeHealth: null, smtpConfigured: true, fiveNineDrafts: [],
    tp3Recommendations: [], tp3RecommendationOwnerEmails: [], levelHitEmails: [],
    appAnnouncements: {}, supportMasterToken: '', stealthMasterToken: '',
    robotBuilds: [{
      id: 7, email: 'mask@example.test', kind: 'purchase', accounts: [123456789, 555444],
      status: 'failed', fail_reason: 'compile error', created_at: new Date().toISOString(), completed_at: null,
    }],
    notice: null, error: null,
  });
  assert.ok(page.includes('Robot builds'), 'section present');
  assert.ok(page.includes('••••6789'), 'masked to the last four digits');
  assert.ok(!page.includes('123456789'), 'the full account number never renders');
  assert.ok(page.includes('FAILED'), 'failed status shown');
});

test('emails: the approved robot blocks ride the Bridge emails only', () => {
  const bridgeMail = mailReal.indicatorEmailHtml({
    buyerName: 'B', productName: '4xPulse MT4 Bridge', amountLabel: '$499.00',
    downloadUrl: 'https://4xpulse.com/download/TOK', packages: [], bridgeStealth: true, bridgeRobot: true,
  });
  assert.ok(bridgeMail.includes('Your robot is built for your own MT4 accounts. Go to your download page and enter your MT4 account numbers — up to three. Your robot is built for those accounts and emailed to you.'), 'purchase block, exact approved copy');
  const flrMail = mailReal.indicatorEmailHtml({
    buyerName: 'B', productName: 'Forex Level Radar Pro', amountLabel: '$149.00',
    downloadUrl: 'https://4xpulse.com/download/TOK', packages: [],
  });
  assert.ok(!flrMail.includes('Your personal robot'), 'no robot block on a non-Bridge email');
  const welcome = mailReal.subscriptionWelcomeEmailHtml({
    subscriberLink: 'https://4xpulse.com/s/TOK', calculatorUrl: null,
    manageUrl: 'https://4xpulse.com/subscription/manage/TOK',
    bridgeUrl: 'https://4xpulse.com/bridge/TOK',
  });
  assert.ok(welcome.includes('Your robot is built for your own MT4 accounts. On your Bridge page, enter your MT4 account numbers — up to three. Your robot is built for those accounts and emailed to you. It runs while your membership runs.'), 'member block, exact approved copy');
  const robotMail = mailReal.robotEmailHtml({ buyerName: 'B', kind: 'purchase' });
  assert.ok(robotMail.includes('MQL4\\Experts'), 'robot email install steps name the Experts folder');
  assert.ok(robotMail.includes('attach'), 'robot email delivery wording present');
  assert.ok(mailReal.robotEmailHtml({ buyerName: 'B', kind: 'member' }).includes('runs while your membership runs'), 'member robot email carries the membership line');
});

// --- spawned-server flows ------------------------------------------------------
const mailStub = {
  sendSubscriptionWelcomeEmail: async () => ({ sent: true }),
  sendUnlockEmail: async () => ({ sent: true }),
};
const subs = createSubscriptionService({ db, mail: mailStub });
let seq = 0;
async function activateMember(email, periodEndIso) {
  seq += 1;
  return subs.activateFromCheckout({
    email, customerId: 'cus_r' + seq, subscriptionId: 'sub_r' + seq,
    status: 'active', currentPeriodEnd: periodEndIso,
  });
}

async function startServer() {
  const port = await new Promise((resolve, reject) => {
    const srv = net.createServer(); srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
  });
  const env = { ...process.env, PORT: String(port), DATABASE_PATH: process.env.DATABASE_PATH,
    BASE_URL: `http://127.0.0.1:${port}`, OWNER_PASSCODE: 'fake-test-passcode',
    COMPILE_WORKER_SECRET: WORKER_SECRET };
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

const signedJson = (base, method, pathName, payload) => {
  const body = payload == null ? Buffer.alloc(0) : Buffer.from(JSON.stringify(payload));
  return fetch(base + pathName, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-4xPulse-Signature': sign(body) },
    body: method === 'GET' ? undefined : body,
  });
};

test('server: purchaser + member forms queue jobs; worker API is signed; owner page masks', async () => {
  const order = db.createIndicatorOrder({ product: 'bridge', buyerName: 'Rob', buyerEmail: 'rob@example.test', accessToken: 'rob-bridge-tok', amountCents: 49900 });
  db.markIndicatorOrderPaid(order.id, 'pi_rob_bridge');
  const member = await activateMember('rob-member@example.test', '2027-02-15T00:00:00.000Z');
  const { child, base } = await startServer();
  try {
    // The purchaser page shows the robot form.
    const page = await (await fetch(base + '/download/rob-bridge-tok')).text();
    assert.ok(page.includes('Your personal robot'), 'robot form on the purchaser page');
    // Submit two accounts → one queued purchase job.
    assert.equal((await postForm(base, '/download/rob-bridge-tok/robot', { account1: '111222333', account2: '444555' })).status, 302);
    let queued = db.listQueuedRobotBuilds().filter((j) => j.email === 'rob@example.test');
    assert.equal(queued.length, 1);
    assert.deepEqual(queued[0].accounts, [111222333, 444555]);
    assert.equal(queued[0].kind, 'purchase');
    // Re-submit while queued → accounts replaced on the same job.
    assert.equal((await postForm(base, '/download/rob-bridge-tok/robot', { account1: '999888777' })).status, 302);
    queued = db.listQueuedRobotBuilds().filter((j) => j.email === 'rob@example.test');
    assert.equal(queued.length, 1, 'still one queued job');
    assert.deepEqual(queued[0].accounts, [999888777], 'accounts replaced');
    const purchaseJobId = queued[0].id;
    // Validation: non-numeric and empty submissions are refused.
    assert.equal((await postForm(base, '/download/rob-bridge-tok/robot', { account1: 'abc' })).status, 400, 'non-numeric refused');
    assert.equal((await postForm(base, '/download/rob-bridge-tok/robot', { account1: '' })).status, 400, 'empty refused');
    assert.equal(db.listQueuedRobotBuilds().filter((j) => j.email === 'rob@example.test').length, 1, 'refusals changed nothing');

    // Member form → member job carrying the paid period end.
    assert.equal((await postForm(base, '/bridge/' + member.access_token + '/robot', { account1: '121212' })).status, 302);
    const memberJob = db.listQueuedRobotBuilds().find((j) => j.email === 'rob-member@example.test');
    assert.ok(memberJob, 'member job queued');
    assert.equal(memberJob.kind, 'member');
    assert.equal(memberJob.expiry, '2027-02-15T00:00:00.000Z', 'member job carries the period end');

    // Worker API: unsigned and bad-signature requests get 403, no data.
    const unsigned = await fetch(base + '/api/compile/jobs');
    assert.equal(unsigned.status, 403, 'unsigned refused');
    assert.ok(!(await unsigned.text()).includes('999888777'), 'no account numbers leak unsigned');
    const badSig = await fetch(base + '/api/compile/jobs', { headers: { 'X-4xPulse-Signature': '0'.repeat(64) } });
    assert.equal(badSig.status, 403, 'bad signature refused');
    // Signed: the queue, with full account numbers and the member expiry.
    const list = await signedJson(base, 'GET', '/api/compile/jobs', null);
    assert.equal(list.status, 200);
    const listBody = await list.json();
    const listedPurchase = listBody.jobs.find((j) => j.id === purchaseJobId);
    assert.deepEqual(listedPurchase.accounts, [999888777], 'worker sees the full account numbers');
    const listedMember = listBody.jobs.find((j) => j.id === memberJob.id);
    assert.equal(listedMember.expiry, '2027-02-15T00:00:00.000Z', 'worker sees the member period end');

    // Signed fail: job failed (owner notification is attempted; with
    // no SMTP configured it simply cannot send — the record stands).
    const failRes = await signedJson(base, 'POST', `/api/compile/jobs/${memberJob.id}/fail`, { reason: 'MetaEditor reported 1 error' });
    assert.equal(failRes.status, 200);
    assert.equal(db.getRobotBuild(memberJob.id).status, 'failed');
    assert.equal(db.getRobotBuild(memberJob.id).fail_reason, 'MetaEditor reported 1 error');

    // Complete with a bad signature: refused, job untouched.
    const badComplete = await fetch(base + `/api/compile/jobs/${purchaseJobId}/complete`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-4xPulse-Signature': 'f'.repeat(64) },
      body: JSON.stringify({ ex4_base64: Buffer.from('EX4').toString('base64') }),
    });
    assert.equal(badComplete.status, 403);
    assert.equal(db.getRobotBuild(purchaseJobId).status, 'queued', 'bad-signature completion changed nothing');

    // Signed complete: with SMTP scrubbed the delivery email cannot
    // send, so the job lands FAILED with the email reason — never a
    // silent "done" (the emailed-and-done path is proven in-process
    // with a working mailer above).
    const completeRes = await signedJson(base, 'POST', `/api/compile/jobs/${purchaseJobId}/complete`, {
      ex4_base64: Buffer.from('FAKE-EX4').toString('base64'),
    });
    assert.equal(completeRes.status, 200);
    const completeBody = await completeRes.json();
    assert.equal(completeBody.emailed, false);
    const afterComplete = db.getRobotBuild(purchaseJobId);
    assert.equal(afterComplete.status, 'failed');
    assert.ok(afterComplete.fail_reason.includes('delivery email failed'), 'email failure is the recorded reason');

    // Unknown job: 404 on both posts.
    assert.equal((await signedJson(base, 'POST', '/api/compile/jobs/999999/fail', { reason: 'x' })).status, 404);
    assert.equal((await signedJson(base, 'POST', '/api/compile/jobs/999999/complete', { ex4_base64: 'QQ==' })).status, 404);

    // Owner page: Robot builds section, masked numbers only.
    const login = await postForm(base, '/owner/login', { passcode: 'fake-test-passcode' });
    const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
    const owner = await (await fetch(base + '/owner', { headers: { Cookie: cookie } })).text();
    assert.ok(owner.includes('Robot builds'), 'robot builds section on the Owner page');
    assert.ok(owner.includes('••••8777'), 'masked account shown');
    assert.ok(!owner.includes('999888777'), 'full account number never on the Owner page');
  } finally { child.kill('SIGTERM'); }
});

test('server: compile API is disabled (503) until the worker secret is configured', async () => {
  const port = await new Promise((resolve, reject) => {
    const srv = net.createServer(); srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
  });
  const env = { ...process.env, PORT: String(port), DATABASE_PATH: process.env.DATABASE_PATH,
    BASE_URL: `http://127.0.0.1:${port}` };
  for (const k of Object.keys(env)) if (/^(SMTP|STRIPE|TELEGRAM|DISCORD|ELEVENLABS)_/.test(k)) delete env[k];
  delete env.COMPILE_WORKER_SECRET;
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const base = `http://127.0.0.1:${port}`;
  try {
    for (let i = 0; ; i++) {
      try { if ((await fetch(base + '/healthz')).ok) break; } catch (_) { /* not up yet */ }
      if (i > 100 || child.exitCode !== null) throw new Error('server did not start');
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal((await fetch(base + '/api/compile/jobs')).status, 503, 'no secret — API unavailable');
  } finally { child.kill('SIGTERM'); }
});
