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
 * - The free Profit Calculator goes to a subscriber only if that email
 *   has never had it: no paid $20 signal order ever (a first signal
 *   purchase already carried the bonus) and no earlier subscription
 *   grant. Once per email ever, across both paths (db enforces the
 *   signal-order side of the same rule).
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

  // The welcome email: personal link + (when granted) the calculator
  // link + the manage/cancel link. Sent once at activation; a repeat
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
      manageUrl: manageLink(subscriber),
    });
    if (result.sent) return db.setSubscriberWelcomeEmailStatus(subscriber.id, 'sent');
    if (result.reason === 'not_configured') {
      return db.setSubscriberWelcomeEmailStatus(subscriber.id, 'not_configured', 'email not configured');
    }
    return db.setSubscriberWelcomeEmailStatus(subscriber.id, 'failed', result.error || 'send failed');
  }

  // Activate (or refresh) a subscriber from a completed subscription
  // checkout. Idempotent: the row is keyed by the Stripe subscription
  // id / email, the access token is minted only for a brand-new row,
  // the calculator grant is decided once per email ever, and the
  // welcome email goes out only until it has been sent once.
  async function activateFromCheckout({ email, customerId, subscriptionId, status, currentPeriodEnd }) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!cleanEmail) return null;
    const existing = subscriptionId
      ? db.getSubscriberBySubscriptionId(subscriptionId)
      : db.getSubscriberByEmail(cleanEmail);
    const accessToken = existing ? existing.access_token : crypto.randomBytes(24).toString('hex');
    const { subscriber } = db.upsertSubscriber({
      email: cleanEmail,
      stripeCustomerId: customerId || null,
      stripeSubscriptionId: subscriptionId || null,
      status: status || 'active',
      currentPeriodEnd: currentPeriodEnd || null,
      accessToken,
    });
    let fresh = subscriber;
    if (!fresh.calculator_granted
        && db.countPaidSignalOrders(fresh.email) === 0
        && !db.subscriberCalculatorGranted(fresh.email)) {
      fresh = db.setSubscriberCalculatorGranted(fresh.id);
    }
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
  // Recipients: exactly the subscribers delivered this signal when it
  // was published (db.syncTp3RecommendationSubscriberEmails). Mirrors
  // the paid-order attempt rules in src/tp3-recommendation.js: ready
  // recommendations only, a hand-closed signal supersedes the email,
  // a system-auto-won signal ('tp3', or 'tp1' since 2026-12-21) does
  // not, and a sent row is never resent.
  async function attemptTp3SubscriberEmail(row, now) {
    if (!row || row.status === 'sent') return row;
    const recommendation = db.getTp3Recommendation(row.recommendation_id);
    const signal = db.getSignal(row.signal_id);
    if (!recommendation || recommendation.status !== 'ready' || !signal) return row;
    if (signal.status !== 'open' && signal.auto_result !== 'tp3' && signal.auto_result !== 'tp1') return row;
    const result = await mail.sendTp3RecommendationEmail({
      buyerName: 'there', buyerEmail: row.subscriber_email, signal,
    });
    if (result.sent) return db.setTp3RecommendationSubscriberEmailResult(row.id, 'sent', null, now);
    if (result.reason === 'not_configured') {
      return db.setTp3RecommendationSubscriberEmailResult(row.id, 'pending', 'email not configured', now);
    }
    return db.setTp3RecommendationSubscriberEmailResult(row.id, 'failed', result.error || 'send failed', now);
  }

  async function sendTp3ForRecommendation(recommendation, now) {
    if (!recommendation) return [];
    const rows = db.syncTp3RecommendationSubscriberEmails(recommendation, now);
    for (const row of rows) {
      if (row.status !== 'sent') await attemptTp3SubscriberEmail(row, now);
    }
    return db.listTp3RecommendationSubscriberEmails(recommendation.id);
  }

  return {
    subscriberLink, manageLink, calculatorLink,
    sendWelcome, activateFromCheckout,
    handleSubscriptionUpdated, handleSubscriptionDeleted, handleInvoicePaymentFailed,
    deliverSignalToSubscribers,
    sendTp3ForRecommendation, attemptTp3SubscriberEmail,
  };
}

module.exports = { createSubscriptionService, subscriptionPeriodEndIso };
