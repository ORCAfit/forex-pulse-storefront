'use strict';
// Affiliate referral program (owner order 2027-01-01): every member
// gets a shareable referral link (a code that unlocks nothing); a
// brand-new subscriber who arrives through it records the referrer,
// and the moment that first payment clears (activation) the referrer
// earns ONE free month — membership end extended by one month.
// Free months stack with no cap; one referred subscriber earns
// exactly one month ever (webhook replay cannot double-grant); no
// self-referral; first recorded referrer wins. The member is emailed
// the reward and a confirmation copy goes to admin@4xpulse.com.
// Temp DB only; the one server test spawns server.js on a local port
// with Stripe/SMTP env scrubbed — no real subscriber, charge or
// email anywhere.
const fs = require('fs'); const os = require('os'); const path = require('path');
const net = require('net');
const { spawn } = require('child_process');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-affiliate-'));
process.env.DATABASE_PATH = path.join(dir, 'test.db');
const test = require('node:test'); const assert = require('node:assert/strict');
const db = require('../src/db');
const views = require('../src/views');
const mailReal = require('../src/mail');
const { createSubscriptionService, REFERRAL_ADMIN_EMAIL } = require('../src/subscriptions');

const sent = { welcome: [], reward: [], admin: [] };
const mail = {
  sendSubscriptionWelcomeEmail: async (x) => { sent.welcome.push(x); return { sent: true }; },
  sendUnlockEmail: async () => ({ sent: true }),
  sendReferralRewardEmail: async (x) => { sent.reward.push(x); return { sent: true }; },
  sendReferralAdminConfirmationEmail: async (x) => { sent.admin.push(x); return { sent: true }; },
  ownerEmailRecipients: () => ['owner@example.test'],
};
const subs = createSubscriptionService({ db, mail });

let seq = 0;
const future = () => new Date(Date.now() + 30 * 864e5).toISOString();
async function activate(email, opts = {}) {
  seq += 1;
  return subs.activateFromCheckout({
    email, customerId: 'cus_' + seq, subscriptionId: 'sub_' + seq,
    status: opts.status || 'active', currentPeriodEnd: opts.periodEnd || future(),
    referralCode: opts.referralCode || null,
  });
}

test('every subscriber gets a referral code and a shareable link that is not their access token', async () => {
  const member = await activate('member@example.test');
  assert.ok(member.referral_code && member.referral_code.length >= 24, 'referral code minted at activation');
  assert.notEqual(member.referral_code, member.access_token, 'referral code is not the personal access token');
  const link = subs.referralLink(member);
  assert.equal(link, `https://4xpulse.com/r/${member.referral_code}`);
  assert.equal(db.getSubscriberByReferralCode(member.referral_code).id, member.id);
});

test('paid signup through a referral link: attribution recorded, referrer end extends one month, both emails go out', async () => {
  const referrer = await activate('referrer@example.test', { periodEnd: '2027-03-01T05:00:00.000Z' });
  const beforeReward = sent.reward.length, beforeAdmin = sent.admin.length;
  const referred = await activate('referred@example.test', { referralCode: referrer.referral_code });
  assert.equal(referred.referred_by_subscriber_id, referrer.id, 'the new subscriber records who referred them');
  const row = db.getReferralByReferredSubscriber(referred.id);
  assert.ok(row, 'a permanent referral row exists');
  assert.equal(row.referrer_subscriber_id, referrer.id);
  assert.equal(row.referred_email, 'referred@example.test');
  assert.ok(row.reward_granted_at, 'the free month is marked granted');
  assert.equal(row.referrer_period_end_before, '2027-03-01T05:00:00.000Z');
  assert.equal(row.referrer_period_end_after, '2027-04-01T05:00:00.000Z');
  assert.equal(db.getSubscriber(referrer.id).current_period_end, '2027-04-01T05:00:00.000Z',
    'the referrer membership end moved out exactly one month');
  assert.equal(row.member_email_status, 'sent');
  assert.equal(row.admin_email_status, 'sent');
  assert.equal(sent.reward.length, beforeReward + 1, 'the member reward email went out once');
  const rewardMail = sent.reward[sent.reward.length - 1];
  assert.equal(rewardMail.to, 'referrer@example.test');
  assert.equal(rewardMail.newPeriodEnd, '2027-04-01T05:00:00.000Z');
  assert.equal(rewardMail.paidReferrals, 1);
  assert.equal(rewardMail.freeMonths, 1);
  assert.equal(sent.admin.length, beforeAdmin + 1, 'the owner confirmation went out once');
  const adminMail = sent.admin[sent.admin.length - 1];
  assert.equal(adminMail.to, 'admin@4xpulse.com', 'confirmation copy goes to the owner mailbox');
  assert.equal(REFERRAL_ADMIN_EMAIL, 'admin@4xpulse.com');
  assert.equal(adminMail.referrerEmail, 'referrer@example.test');
  assert.equal(adminMail.referredEmail, 'referred@example.test');
  assert.equal(adminMail.newPeriodEnd, '2027-04-01T05:00:00.000Z');
});

test('webhook replay of the same paid signup never grants twice and never re-emails', async () => {
  const referrer = db.getSubscriberByEmail('referrer@example.test');
  const referred = db.getSubscriberByEmail('referred@example.test');
  const endBefore = db.getSubscriber(referrer.id).current_period_end;
  const beforeReward = sent.reward.length, beforeAdmin = sent.admin.length;
  // The same checkout completing again (webhook retry / success-page
  // replay): same subscription id, same referral code.
  const again = await subs.activateFromCheckout({
    email: 'referred@example.test', customerId: referred.stripe_customer_id,
    subscriptionId: referred.stripe_subscription_id, status: 'active',
    currentPeriodEnd: future(), referralCode: referrer.referral_code,
  });
  assert.equal(again.id, referred.id);
  assert.equal(db.getSubscriber(referrer.id).current_period_end, endBefore, 'no second month');
  assert.equal(db.getReferralStats(referrer.id).paidReferrals, 1, 'still exactly one referral row');
  assert.equal(sent.reward.length, beforeReward, 'no second member email');
  assert.equal(sent.admin.length, beforeAdmin, 'no second owner confirmation');
});

test('free months stack: a second paid referral extends the end another month', async () => {
  const referrer = db.getSubscriberByEmail('referrer@example.test');
  const second = await activate('second-referred@example.test', { referralCode: referrer.referral_code });
  assert.equal(second.referred_by_subscriber_id, referrer.id);
  assert.equal(db.getSubscriber(referrer.id).current_period_end, '2027-05-01T05:00:00.000Z',
    'two paid referrals moved the end two months out from the start');
  const stats = db.getReferralStats(referrer.id);
  assert.equal(stats.paidReferrals, 2);
  assert.equal(stats.freeMonths, 2);
});

test('a later Stripe period-end update never pulls the end back below the granted bonus', async () => {
  const referrer = db.getSubscriberByEmail('referrer@example.test');
  subs.handleSubscriptionUpdated({
    id: referrer.stripe_subscription_id, status: 'active',
    current_period_end: Math.floor(new Date('2027-03-01T05:00:00.000Z').getTime() / 1000),
  });
  assert.equal(db.getSubscriber(referrer.id).current_period_end, '2027-05-01T05:00:00.000Z',
    'the Stripe-side (pre-bonus) period end cannot erase granted free months');
});

test('first recorded referrer wins: a later code cannot re-attribute an existing subscriber', async () => {
  const other = await activate('other-member@example.test');
  const referred = db.getSubscriberByEmail('referred@example.test');
  const referrer = db.getSubscriberByEmail('referrer@example.test');
  const endBefore = db.getSubscriber(other.id).current_period_end;
  await subs.activateFromCheckout({
    email: 'referred@example.test', customerId: referred.stripe_customer_id,
    subscriptionId: referred.stripe_subscription_id, status: 'active',
    currentPeriodEnd: future(), referralCode: other.referral_code,
  });
  assert.equal(db.getSubscriber(referred.id).referred_by_subscriber_id, referrer.id, 'attribution unchanged');
  assert.equal(db.getSubscriber(other.id).current_period_end, endBefore, 'the second code earned nothing');
  assert.equal(db.getReferralStats(other.id).paidReferrals, 0);
});

test('self-referral earns nothing', async () => {
  const solo = await activate('solo@example.test');
  const endBefore = db.getSubscriber(solo.id).current_period_end;
  const beforeReward = sent.reward.length;
  // The same email checking out again carrying its OWN code — with
  // the SAME period end, so any movement could only be a grant.
  const again = await subs.activateFromCheckout({
    email: 'solo@example.test', customerId: solo.stripe_customer_id,
    subscriptionId: solo.stripe_subscription_id, status: 'active',
    currentPeriodEnd: endBefore, referralCode: solo.referral_code,
  });
  assert.equal(again.referred_by_subscriber_id, null, 'no self-attribution recorded');
  assert.equal(db.getSubscriber(solo.id).current_period_end, endBefore, 'no free month');
  assert.equal(db.getReferralStats(solo.id).paidReferrals, 0);
  assert.equal(sent.reward.length, beforeReward, 'no reward email');
  // And the db guard itself refuses a same-subscriber pairing.
  assert.equal(db.setSubscriberReferrer(solo.id, solo.id), null);
  assert.equal(db.grantReferralReward({ referrerId: solo.id, referredSubscriberId: solo.id }), null);
});

test('an unknown referral code attributes nobody and grants nothing', async () => {
  const plain = await activate('plain@example.test', { referralCode: 'not-a-real-code' });
  assert.equal(plain.referred_by_subscriber_id, null);
});

test('member page renders the referral link and the counts', async () => {
  const referrer = db.getSubscriberByEmail('referrer@example.test');
  const stats = db.getReferralStats(referrer.id);
  const html = views.memberBridgeDownloadPage({
    subscriber: referrer, stealth: null, robot: null,
    referral: {
      link: subs.referralLink(referrer),
      paidReferrals: stats.paidReferrals, freeMonths: stats.freeMonths,
    },
  });
  assert.ok(html.includes('Refer a subscriber — earn a free month'), 'section heading');
  assert.ok(html.includes(`https://4xpulse.com/r/${referrer.referral_code}`), 'the referral link itself');
  assert.ok(!html.includes(`/r/${referrer.access_token}`), 'the access token is never the referral link');
  assert.ok(html.includes('2 paid subscribers referred'), 'paid referral count shown');
  assert.ok(html.includes('2 free months earned'), 'free month count shown');
  const success = views.subscriptionSuccessPage({
    subscriber: referrer,
    referral: { link: subs.referralLink(referrer), paidReferrals: 0, freeMonths: 0 },
  });
  assert.ok(success.includes('Refer a subscriber — earn a free month'), 'section also on the subscription confirmation');
  assert.ok(success.includes('0 paid subscribers referred'));
});

test('owner page renders the affiliates list with counts', () => {
  const affiliates = db.listReferralAffiliates();
  assert.equal(affiliates.length, 1, 'only the one referring member is listed');
  assert.equal(affiliates[0].referrer_email, 'referrer@example.test');
  assert.equal(affiliates[0].paid_referrals, 2);
  assert.equal(affiliates[0].free_months, 2);
  const html = views.ownerPage({
    signals: [], orders: [], indicatorOrders: [], courseOrders: [], leads: [], alertSubscribers: [],
    subscribers: db.listSubscribers(), affiliates,
    pairStats: [], todayPairStats: [], dailySummary: null, storeHealth: null,
    smtpConfigured: false, fiveNineDrafts: [], fiveNineAutoPublish: false, tp3Recommendations: [],
    tp3RecommendationOwnerEmails: [], levelHitEmails: [], appAnnouncements: {},
    supportMasterToken: '', stealthMasterToken: '', robotBuilds: [], notice: '', error: '',
  });
  assert.ok(html.includes('Affiliates — referral rewards (1)'), 'affiliates section heading');
  assert.ok(html.includes('referrer@example.test'));
  assert.ok(html.includes('Free months granted'));
});

test('email wording: member and admin copies carry no signal or trading content', async () => {
  const referrer = db.getSubscriberByEmail('referrer@example.test');
  const memberHtml = mailReal.referralRewardEmailHtml({
    newPeriodEnd: '2027-05-01T05:00:00.000Z',
    referralLink: subs.referralLink(referrer), paidReferrals: 2, freeMonths: 2,
  });
  assert.ok(memberHtml.includes('you earned a free month'));
  assert.ok(memberHtml.includes('May 1, 2027'), 'the new membership end date, spelled out');
  assert.ok(memberHtml.includes('one free month'));
  const adminHtml = mailReal.referralAdminConfirmationEmailHtml({
    referrerEmail: 'referrer@example.test', referredEmail: 'referred@example.test',
    newPeriodEnd: '2027-05-01T05:00:00.000Z',
  });
  assert.ok(adminHtml.includes('referral free month granted'));
  assert.ok(adminHtml.includes('referrer@example.test'));
  assert.ok(adminHtml.includes('referred@example.test'));
  for (const html of [memberHtml, adminHtml]) {
    for (const leak of ['BUY', 'SELL', 'take profit', 'stop loss', 'TP1', 'signal is unlocked']) {
      assert.ok(!html.includes(leak), `no trading content (${leak}) in a referral email`);
    }
  }
});

test('server: /r/<code> sets the referral cookie; an unknown code sets nothing', async () => {
  const referrer = db.getSubscriberByEmail('referrer@example.test');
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
    const good = await fetch(base + '/r/' + referrer.referral_code, { redirect: 'manual' });
    assert.equal(good.status, 302);
    const cookie = good.headers.get('set-cookie') || '';
    assert.ok(cookie.includes(`fp_ref=${referrer.referral_code}`), 'referral cookie carries the code');
    const bad = await fetch(base + '/r/not-a-real-code', { redirect: 'manual' });
    assert.equal(bad.status, 302);
    assert.ok(!(bad.headers.get('set-cookie') || '').includes('fp_ref='), 'unknown code sets no cookie');
    // The member Bridge page, opened with the member's personal
    // token, shows the referral section with link and counts.
    const page = await (await fetch(base + '/bridge/' + referrer.access_token)).text();
    assert.ok(page.includes('Refer a subscriber — earn a free month'), 'member page shows the referral section');
    assert.ok(page.includes(`/r/${referrer.referral_code}`), 'member page shows the referral link');
    assert.ok(page.includes('2 paid subscribers referred'), 'member page shows the counts');
  } finally {
    child.kill('SIGTERM');
  }
});
