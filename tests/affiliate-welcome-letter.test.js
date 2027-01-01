'use strict';
// Affiliate welcome letter (owner order 2027-01-01): every new
// subscriber is also a new affiliate, so the owner-approved letter
// rides inside the subscription welcome email under the heading
// "Welcome to the 4xPulse Affiliate Program", with the member's own
// referral link filled in. It appears in that email only — never in
// the indicator, course or signal unlock emails. Temp DB only; no
// real subscriber or email anywhere.
const fs = require('fs'); const os = require('os'); const path = require('path');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-affiliate-letter-'));
process.env.DATABASE_PATH = path.join(dir, 'test.db');
const test = require('node:test'); const assert = require('node:assert/strict');
const db = require('../src/db');
const mailReal = require('../src/mail');
const { createSubscriptionService } = require('../src/subscriptions');

const LETTER_HEADING = 'Welcome to the 4xPulse Affiliate Program';

test('welcome email carries the affiliate letter with the member referral link filled in', () => {
  const html = mailReal.subscriptionWelcomeEmailHtml({
    subscriberLink: 'https://4xpulse.com/s/TOK',
    calculatorUrl: null,
    manageUrl: 'https://4xpulse.com/subscription/manage/TOK',
    bridgeUrl: 'https://4xpulse.com/bridge/TOK',
    boardUrl: 'https://4xpulse.com/bridge/TOK/board',
    referralUrl: 'https://4xpulse.com/r/CODE123',
  });
  assert.ok(html.includes(LETTER_HEADING), 'letter heading present');
  assert.ok(html.includes('Welcome aboard — as a 4xPulse Monthly Subscription member, you\'re now part of our affiliate program, and you can earn free months.'));
  assert.ok(html.includes('Here\'s how it works:'));
  assert.ok(html.includes('1. Share your personal referral link: <a href="https://4xpulse.com/r/CODE123">https://4xpulse.com/r/CODE123</a>'),
    'the member\'s real referral link is filled in');
  assert.ok(html.includes('2. When someone subscribes through your link and their first payment clears, we add one free month to your membership — automatically. There\'s nothing to claim and no form to fill in.'));
  assert.ok(html.includes('3. There\'s no limit. Every paid subscriber you bring in earns you another free month, and the free months stack.'));
  assert.ok(html.includes('You\'ll know the moment it happens — we email you each time a free month lands, with your new membership end date. You can also watch your referrals and free months anytime on your member page.'));
  assert.ok(html.includes('One caution: your referral link is safe to share — it unlocks nothing. Your personal subscriber link is different. Keep that one private.'));
  assert.ok(html.includes('Thank you for spreading the word.'));
  // Owner correction 2027-01-01: the letter carries NO risk line of
  // its own (the disclaimer already lives on the website) — it ends
  // "Thank you for spreading the word." then the sign-off. (The
  // welcome email's own fine print further down still has its risk
  // sentence; that is the pre-existing welcome content, not the
  // letter.)
  const letterSection = html.slice(html.indexOf(LETTER_HEADING), html.indexOf('Manage or cancel'));
  assert.ok(!letterSection.includes('Trading forex carries risk.'), 'no risk line inside the letter');
  assert.ok(letterSection.indexOf('Thank you for spreading the word.') < letterSection.indexOf('— Forex Pulse'),
    'the letter ends with the thank-you line followed by the sign-off');
  // The letter rides inside the welcome email — the rest of the
  // welcome content is untouched around it.
  assert.ok(html.includes('Forex Pulse — your subscription is active'));
  assert.ok(html.includes('https://4xpulse.com/subscription/manage/TOK'));
});

test('welcome email without a referral link carries no affiliate letter', () => {
  const html = mailReal.subscriptionWelcomeEmailHtml({
    subscriberLink: 'https://4xpulse.com/s/TOK',
    calculatorUrl: null,
    manageUrl: 'https://4xpulse.com/subscription/manage/TOK',
  });
  assert.ok(!html.includes(LETTER_HEADING), 'no letter when there is no referral link to fill in');
});

test('the affiliate letter appears in no other customer email', () => {
  const indicator = mailReal.indicatorEmailHtml({
    buyerName: 'Buyer', productName: 'Forex Pulse Levels', amountLabel: '$149.00',
    downloadUrl: 'https://4xpulse.com/download/TOK',
    packages: [{ productId: 'flr', filename: 'FLR.zip', items: ['indicator'] }],
    bridgeStealth: false, bridgeRobot: false,
  });
  assert.ok(!indicator.includes(LETTER_HEADING), 'not in the indicator email');
  const course = mailReal.courseEmailHtml({
    buyerName: 'Buyer', productName: '20 Pips a Day', amountLabel: '$97.00',
    downloadUrl: 'https://4xpulse.com/download/TOK',
    packages: [{ productId: 'course', filename: 'Course.zip', items: ['app'] }],
  });
  assert.ok(!course.includes(LETTER_HEADING), 'not in the course email');
  const unlock = mailReal.signalEmailHtml({
    buyerName: 'Buyer',
    signal: { pair: 'EUR/USD', direction: 'BUY', entry: 1.1, take_profit: 1.108, stop_loss: 1.096, created_at: new Date().toISOString() },
    unlockUrl: 'https://4xpulse.com/unlock/TOK', calculatorUrl: null, viaSubscription: false,
  });
  assert.ok(!unlock.includes(LETTER_HEADING), 'not in the signal unlock email');
  const reward = mailReal.referralRewardEmailHtml({
    newPeriodEnd: '2027-04-01T05:00:00.000Z', referralLink: 'https://4xpulse.com/r/CODE123',
    paidReferrals: 1, freeMonths: 1,
  });
  assert.ok(!reward.includes(LETTER_HEADING), 'not in the referral reward email');
});

test('activation hands the welcome email the new subscriber\'s own referral link', async () => {
  const sent = { welcome: [] };
  const mail = {
    sendSubscriptionWelcomeEmail: async (x) => { sent.welcome.push(x); return { sent: true }; },
    sendUnlockEmail: async () => ({ sent: true }),
    ownerEmailRecipients: () => ['owner@example.test'],
  };
  const subs = createSubscriptionService({ db, mail });
  const sub = await subs.activateFromCheckout({
    email: 'newmember@example.test', customerId: 'cus_letter1', subscriptionId: 'sub_letter1',
    status: 'active', currentPeriodEnd: new Date(Date.now() + 30 * 864e5).toISOString(),
  });
  assert.equal(sent.welcome.length, 1, 'exactly one welcome email');
  assert.ok(sub.referral_code, 'the new subscriber has a referral code');
  assert.equal(sent.welcome[0].referralUrl, `https://4xpulse.com/r/${sub.referral_code}`,
    'the welcome email is addressed a referral link built from the member\'s own code');
  const html = mailReal.subscriptionWelcomeEmailHtml(sent.welcome[0]);
  assert.ok(html.includes(LETTER_HEADING));
  assert.ok(html.includes(`https://4xpulse.com/r/${sub.referral_code}`), 'rendered letter carries the real link');
});
