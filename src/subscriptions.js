'use strict';
/**
 * Monthly subscription service (owner order 2026-12-20).
 *
 * The 4xPulse Monthly Subscription is $199/month through Stripe
 * Checkout (subscription mode, wired in server.js). This module owns
 * everything after the money: activating a subscriber from a paid
 * checkout, keeping the row in sync with Stripe lifecycle webhooks,
 * the welcome email, delivering each newly published signal to every
 * active subscriber, and the subscriber side of the TP3
 * close-recommendation email.
 *
 * Rules that must not drift:
 * - Access: active while the Stripe subscription is active, or
 *   cancelled but still inside the paid period — access runs to the
 *   end of the month paid for, then stops (db.subscriberHasAccess).
 * - The 4xPulse MT4 Bridge is included with the membership (owner
 *   order 2026-12-28): the same personal token opens the Bridge
 *   package download at /bridge/:token and the Tech Support answers,
 *   re-checked against this same access rule on every hit (routes in
 *   server.js). The member's account-locked robot file is compiled
 *   per member and emailed — never served by a route.
 * - The free Profit Calculator goes to a subscriber only if that email
 *   has never had it: no paid $20 signal order ever (a first signal
 *   purchase already carried the bonus) and no earlier subscription
 *   grant. Once per email ever, across both paths (db enforces the
 *   signal-order side of the same rule).
 * - Affiliate referrals (owner order 2027-01-01): a brand-new
 *   subscriber who arrived through a member's referral link records
 *   that member as their referrer, and the member earns one free
 *   month — their membership end extended by one month — the moment
 *   the new subscriber's first payment clears (activation below).
 *   Free months stack with no cap; one referred subscriber can earn
 *   their referrer exactly one month, ever; no self-referral.
 * - A subscriber receives the unlocked email for exactly the signals
 *   published while they were active (recorded in
 *   signal_subscriber_deliveries), and those same deliveries are the
 *   recipient list for that signal's TP3 close recommendation.
 * - Nothing here ever throws into a publish or webhook path: failures
 *   are logged and recorded on the rows, like every other email flow
 *   in this codebase.
 */
const crypto = require('crypto');

const BASE_URL = (process.env.BASE_URL || 'https://4xpulse.com').replace(/\/$/, '');

// The owner's own mailbox: every referral free-month payout is
// confirmed to this address (owner's explicit order, 2027-01-01).
const REFERRAL_ADMIN_EMAIL = 'admin@4xpulse.com';

// Stripe has carried current_period_end in two places across API
// versions: on the subscription itself, and (newer) on its first item.
// Read whichever the object offers; unix seconds -> ISO, or null.
function subscriptionPeriodEndIso(sub) {
  if (!sub) return null;
  let end = sub.current_period_end;
  if (end == null && sub.items && Array.isArray(sub.items.data) && sub.items.data[0]) {
    end = sub.items.data[0].current_period_end;
  }
  return typeof end === 'number' && end > 0 ? new Date(end * 1000).toISOString() : null;
}

function createSubscriptionService({ db, mail }) {
  const subscriberLink = (sub) => `${BASE_URL}/s/${sub.access_token}`;
  const manageLink = (sub) => `${BASE_URL}/subscription/manage/${sub.access_token}`;
  const calculatorLink = (sub) => `${BASE_URL}/calculator/${sub.access_token}`;
  const bridgeLink = (sub) => `${BASE_URL}/bridge/${sub.access_token}`;
  const boardLink = (sub) => `${BASE_URL}/bridge/${sub.access_token}/board`;
  // The shareable referral link: it carries only the member's
  // referral code (which unlocks nothing), never their access token.
  const referralLink = (sub) => (sub && sub.referral_code ? `${BASE_URL}/r/${sub.referral_code}` : null);

  // The welcome email: personal link + (when granted) the calculator
  // link + the Bridge download link + the manage/cancel link. Sent
  // once at activation; a repeat
  // activation (webhook retry, success-page replay) never resends it.
  // The Owner "Resend link" control passes force: true. The outcome is
  // recorded on the subscriber row either way.
  async function sendWelcome(subscriber, opts = {}) {
    if (!subscriber) return null;
    if (subscriber.welcome_email_status === 'sent' && !opts.force) return subscriber;
    const result = await mail.sendSubscriptionWelcomeEmail({
      buyerEmail: subscriber.email,
      subscriberLink: subscriberLink(subscriber),
      calculatorUrl: subscriber.calculator_granted ? calculatorLink(subscriber) : null,
      bridgeUrl: bridgeLink(subscriber),
      boardUrl: boardLink(subscriber),
      manageUrl: manageLink(subscriber),
    });
    if (result.sent) return db.setSubscriberWelcomeEmailStatus(subscriber.id, 'sent');
    if (result.reason === 'not_configured') {
      return db.setSubscriberWelcomeEmailStatus(subscriber.id, 'not_configured', 'email not configured');
    }
    return db.setSubscriberWelcomeEmailStatus(subscriber.id, 'failed', result.error || 'send failed');
  }

  // Affiliate reward (owner order 2027-01-01): when a brand-new
  // subscriber's first payment has cleared — this activation is that
  // moment — a recorded referrer earns one free month. The grant
  // itself is one-per-referred-subscriber in db.grantReferralReward,
  // so a webhook replay lands here, finds the existing row, and
  // sends nothing again. On a fresh grant the member is emailed
  // their new membership end date and a confirmation copy goes to
  // the owner's mailbox. Never throws into the activation path.
  async function maybeGrantReferralReward(subscriber) {
    if (!subscriber || !subscriber.referred_by_subscriber_id) return null;
    let result = null;
    try {
      result = db.grantReferralReward({
        referrerId: subscriber.referred_by_subscriber_id,
        referredSubscriberId: subscriber.id,
      });
    } catch (e) {
      console.error('Referral reward grant failed:', e.message);
      return null;
    }
    if (!result || !result.created) return result;
    const { referral, referrer } = result;
    const stats = db.getReferralStats(referrer.id);
    try {
      const memberResult = await mail.sendReferralRewardEmail({
        to: referrer.email,
        newPeriodEnd: referrer.current_period_end,
        referralLink: referralLink(referrer),
        paidReferrals: stats.paidReferrals,
        freeMonths: stats.freeMonths,
      });
      if (memberResult.sent) db.setReferralEmailResult(referral.id, 'member', 'sent');
      else if (memberResult.reason === 'not_configured') db.setReferralEmailResult(referral.id, 'member', 'not_configured', 'email not configured');
      else db.setReferralEmailResult(referral.id, 'member', 'failed', memberResult.error || 'send failed');
    } catch (e) {
      console.error('Referral reward email to the member failed:', e.message);
      db.setReferralEmailResult(referral.id, 'member', 'failed', e.message);
    }
    try {
      const adminResult = await mail.sendReferralAdminConfirmationEmail({
        to: REFERRAL_ADMIN_EMAIL,
        referrerEmail: referrer.email,
        referredEmail: subscriber.email,
        newPeriodEnd: referrer.current_period_end,
      });
      if (adminResult.sent) db.setReferralEmailResult(referral.id, 'admin', 'sent');
      else if (adminResult.reason === 'not_configured') db.setReferralEmailResult(referral.id, 'admin', 'not_configured', 'email not configured');
      else db.setReferralEmailResult(referral.id, 'admin', 'failed', adminResult.error || 'send failed');
    } catch (e) {
      console.error('Referral confirmation email to the owner failed:', e.message);
      db.setReferralEmailResult(referral.id, 'admin', 'failed', e.message);
    }
    return result;
  }

  // Activate (or refresh) a subscriber from a completed subscription
  // checkout. Idempotent: the row is keyed by the Stripe subscription
  // id / email, the access token is minted only for a brand-new row,
  // the calculator grant is decided once per email ever, and the
  // welcome email goes out only until it has been sent once.
  // referralCode (the referring member's code, carried through the
  // Checkout session metadata) is recorded only for a brand-new
  // subscriber row — the first recorded referrer wins, and an
  // existing subscriber can never be re-attributed.
  async function activateFromCheckout({ email, customerId, subscriptionId, status, currentPeriodEnd, referralCode }) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!cleanEmail) return null;
    const existing = subscriptionId
      ? db.getSubscriberBySubscriptionId(subscriptionId)
      : db.getSubscriberByEmail(cleanEmail);
    const accessToken = existing ? existing.access_token : crypto.randomBytes(24).toString('hex');
    const { subscriber, created } = db.upsertSubscriber({
      email: cleanEmail,
      stripeCustomerId: customerId || null,
      stripeSubscriptionId: subscriptionId || null,
      status: status || 'active',
      currentPeriodEnd: currentPeriodEnd || null,
      accessToken,
    });
    let fresh = subscriber;
    if (created && referralCode) {
      const referrer = db.getSubscriberByReferralCode(String(referralCode).trim());
      if (referrer && referrer.id !== fresh.id
          && referrer.email.toLowerCase() !== fresh.email.toLowerCase()) {
        fresh = db.setSubscriberReferrer(fresh.id, referrer.id) || fresh;
      }
    }
    if (!fresh.calculator_granted
        && db.countPaidSignalOrders(fresh.email) === 0
        && !db.subscriberCalculatorGranted(fresh.email)) {
      fresh = db.setSubscriberCalculatorGranted(fresh.id);
    }
    await maybeGrantReferralReward(fresh);
    return sendWelcome(fresh);
  }

  // customer.subscription.updated: status and period end follow Stripe.
  function handleSubscriptionUpdated(stripeSub) {
    if (!stripeSub || !stripeSub.id) return null;
    return db.updateSubscriberFromStripe(stripeSub.id, {
      status: stripeSub.status || null,
      currentPeriodEnd: subscriptionPeriodEndIso(stripeSub),
    });
  }

  // customer.subscription.deleted: the subscription is over in Stripe.
  // current_period_end on the final object is the moment access ends
  // (the paid-through date for a period-end cancel, the cancel moment
  // for an immediate one) — the access rule reads it from there.
  function handleSubscriptionDeleted(stripeSub) {
    if (!stripeSub || !stripeSub.id) return null;
    return db.updateSubscriberFromStripe(stripeSub.id, {
      status: 'canceled',
      currentPeriodEnd: subscriptionPeriodEndIso(stripeSub),
    });
  }

  // invoice.payment_failed: mark the row past_due (Stripe also sends
  // customer.subscription.updated; whichever lands, status and period
  // end stay current). Access then follows the paid period: a failed
  // renewal leaves current_period_end in the past, so access stops.
  function handleInvoicePaymentFailed(invoice) {
    if (!invoice) return null;
    const subId = typeof invoice.subscription === 'string'
      ? invoice.subscription
      : (invoice.subscription && invoice.subscription.id) || null;
    if (!subId) return null;
    const existing = db.getSubscriberBySubscriptionId(subId);
    if (!existing) return null;
    if (!['active', 'trialing', 'past_due'].includes(existing.status)) return existing;
    return db.updateSubscriberFromStripe(subId, { status: 'past_due', currentPeriodEnd: null });
  }

  // Publish delivery: every subscriber active right now gets the
  // unlocked signal by email — the same email a $20 buyer gets (TP3 as
  // a status word only), with their personal link as the view-anytime
  // link. The delivery row is recorded first (INSERT OR IGNORE), so a
  // publish retry can never email the same signal twice, and the rows
  // double as this signal's TP3 recipient list. Never throws.
  async function deliverSignalToSubscribers(signal) {
    const out = { total: 0, sent: 0, failed: 0 };
    let subscribers = [];
    try {
      subscribers = db.listActiveSubscribers();
    } catch (e) {
      console.error('Subscriber delivery: could not list subscribers:', e.message);
      return out;
    }
    out.total = subscribers.length;
    for (const sub of subscribers) {
      try {
        const delivery = db.recordSubscriberDelivery(signal.id, sub);
        if (delivery.email_status === 'sent') { out.sent += 1; continue; }
        const result = await mail.sendUnlockEmail({
          buyerName: 'there',
          buyerEmail: sub.email,
          signal,
          unlockUrl: subscriberLink(sub),
          viaSubscription: true,
        });
        if (result.sent) {
          db.setSubscriberDeliveryEmailResult(delivery.id, 'sent');
          out.sent += 1;
        } else if (result.reason === 'not_configured') {
          db.setSubscriberDeliveryEmailResult(delivery.id, 'not_configured', 'email not configured');
          out.failed += 1;
        } else {
          db.setSubscriberDeliveryEmailResult(delivery.id, 'failed', result.error || 'send failed');
          out.failed += 1;
        }
      } catch (e) {
        console.error(`Subscriber delivery to ${sub.email} failed:`, e.message);
        out.failed += 1;
      }
    }
    if (out.total) {
      console.log(`Subscriber delivery for ${signal.pair}: ${out.sent} sent, ${out.failed} failed, ${out.total} active subscriber(s).`);
    }
    return out;
  }

  // --- TP3 close recommendation, subscriber side -------------------------
  // None (owner order, 2026-12-21): a TP3 release no longer emails
  // subscribers — or buyers — anything. Telling a subscriber the pair
  // flipped or finished would hand them the reversal without paying
  // for the next signal. Subscribers see results in the public
  // Performance Log on the website, like everyone else. The release
  // itself (record, Owner email, win mark) lives in
  // src/tp3-recommendation.js and never calls into this module.

  return {
    subscriberLink, manageLink, calculatorLink, bridgeLink, boardLink, referralLink,
    sendWelcome, activateFromCheckout, maybeGrantReferralReward,
    handleSubscriptionUpdated, handleSubscriptionDeleted, handleInvoicePaymentFailed,
    deliverSignalToSubscribers,
  };
}

module.exports = { createSubscriptionService, subscriptionPeriodEndIso, REFERRAL_ADMIN_EMAIL };
