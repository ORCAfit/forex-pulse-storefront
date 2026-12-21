'use strict';
/**
 * TP3 close-recommendation control.
 *
 * The MT4 Sender is only a courier: it delivers the TP3 event to this
 * site. Customer addresses, SMTP and the send/hold decision stay here.
 * A recommendation never closes a signal and never marks it won or lost.
 *
 * Same-pair replacement hold: a newer open same-pair signal, or an
 * unpublished publishable same-pair D1 draft touched after the old
 * signal was published, holds the email in Owner until whichever comes
 * first: a valid MT4 TP2-floor event (armed only when TP3 finished
 * beyond TP2 in the profit direction) or the next D1 posting cycle.
 * TP3 at/before TP2 has the next-cycle fallback only. No Owner
 * involvement is required. Sunday-Thursday 4:30-6:00 PM New York is the
 * practical posting window around the 5 PM post: if TP3 arrives then
 * and no replacement is visible yet, it is queued and rechecked at
 * 6:00 PM; a floor reached while queued is stored privately and never
 * sends early, then releases at that recheck if a replacement exists.
 * Outside that window there is no extra delay. The site has no Bid/Ask
 * feed suitable for this watch, so MT4 watches price and sends the event;
 * the site rechecks it against the published signal before releasing.
 *
 * On release — and only on release — each configured private Owner
 * recipient also gets one email (even with no paid buyers), recorded on
 * their own row so retries and restarts cannot duplicate it. Queued, held and
 * cancelled-before-release recommendations send no Owner email, and no
 * TP3 recommendation is ever posted to the public Telegram or Discord.
 */
const fiveNine = require('./five-nine-entry');

const TIME_ZONE = 'America/New_York';
const WINDOW_START = 16 * 60 + 30;
const WINDOW_END = 18 * 60;

function newYorkParts(date) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: TIME_ZONE, weekday: 'short', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const out = {};
  for (const p of parts) if (p.type !== 'literal') out[p.type] = p.value;
  return {
    weekday: out.weekday,
    year: Number(out.year), month: Number(out.month), day: Number(out.day),
    hour: Number(out.hour), minute: Number(out.minute), second: Number(out.second),
  };
}

// Convert a New York wall-clock time to the matching UTC instant. The
// second pass handles the offset actually in force on that date (DST).
function newYorkTimeToUtc(year, month, day, hour, minute) {
  let utc = Date.UTC(year, month - 1, day, hour, minute, 0);
  for (let i = 0; i < 2; i++) {
    const p = newYorkParts(new Date(utc));
    const seenAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    utc += Date.UTC(year, month - 1, day, hour, minute, 0) - seenAsUtc;
  }
  return new Date(utc);
}

function postingWindowRecheck(now) {
  const p = newYorkParts(now);
  if (!['Sun', 'Mon', 'Tue', 'Wed', 'Thu'].includes(p.weekday)) return null;
  const minutes = p.hour * 60 + p.minute;
  if (minutes < WINDOW_START || minutes >= WINDOW_END) return null;
  return newYorkTimeToUtc(p.year, p.month, p.day, 18, 0);
}

// Exact automatic release: the first Sunday-Thursday 5:00 PM
// America/New_York posting moment at least 12 hours after the hold.
// The 12-hour floor prevents release at the same posting moment that
// created the leak risk. Stored in SQLite, so restart-safe.
function nextCycleRelease(now) {
  const p = newYorkParts(now);
  for (let add = 0; add < 10; add++) {
    // Calendar-date arithmetic, not +24 hours: a 23-hour spring-forward
    // day must not skip a Sunday posting date.
    const date = new Date(Date.UTC(p.year, p.month - 1, p.day + add));
    if (date.getUTCDay() > 4) continue; // Sunday (0) through Thursday (4)
    const candidate = newYorkTimeToUtc(
      date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), 17, 0);
    if (candidate.getTime() - now.getTime() >= 12 * 3600000) return candidate;
  }
  return null;
}

function holdReason(replacement) {
  return replacement.type === 'signal'
    ? `Same-pair replacement hold: newer open ${replacement.pair} signal #${replacement.id} exists.`
    : `Same-pair replacement hold: unpublished publishable ${replacement.pair} D1 draft #${replacement.id} exists.`;
}

function createTp3RecommendationService({ db, mail, subscriptions }) {
  const cancelledReason = 'Cancelled: the signal was closed manually, so the closing email supersedes this recommendation.';
  // Closed-by-TP1 eligibility (owner's rule, 2026-12-21): TP1 is now
  // the Performance Log's win decider, so a signal can already sit at
  // 'won' (auto_result 'tp1') when its TP3 flip arrives. That close is
  // the system's own, not the owner's hand: the buyers are still owed
  // the TP3 close recommendation, so the release flow treats a TP1-won
  // signal exactly like an open one — its emails are created and
  // attempted the same way, and the release's mark-won step simply
  // no-ops on it (the atomic mark only lands on an open signal, and
  // the recorded result stays 'tp1'). Any other close — manual
  // (auto_result NULL) or the SL auto-loss ('sl') — supersedes the
  // recommendation exactly as before.
  const tp1Won = (signal) => !!signal && signal.status === 'won' && signal.auto_result === 'tp1';
  const releasable = (signal) => !!signal && (signal.status === 'open' || tp1Won(signal));
  function storedFloorValid(recommendation, signal) {
    return !!recommendation.tp2_floor_reached &&
      fiveNine.tp2FloorPriceValid(signal.direction, signal.tp2, signal.tp3_price,
        recommendation.tp2_floor_price) &&
      fiveNine.validTimeString(recommendation.tp2_floor_time);
  }
  async function releaseReady(recommendation, now, reason) {
    const signal = db.getSignal(recommendation.signal_id);
    if (!releasable(signal)) {
      return db.setTp3RecommendationStatus(recommendation.id, 'cancelled', cancelledReason, null, now);
    }
    const ready = db.setTp3RecommendationStatus(recommendation.id, 'ready', null, null, now, reason);
    return sendReady(ready, now);
  }
  async function attemptEmail(row, now) {
    if (!row || row.status === 'sent') return row;
    const recommendation = db.getTp3Recommendation(row.recommendation_id);
    const signal = db.getSignal(row.signal_id);
    const order = db.getOrder(row.order_id);
    if (!recommendation || recommendation.status !== 'ready' || !signal ||
        !order || order.status !== 'paid') return row;
    // A hand-closed signal supersedes this email (the buyer got the
    // closing email instead). A signal the system itself auto-marked
    // 'won' does NOT: auto_result 'tp3' (its TP3 emails were attempted
    // in the same processing that flipped the status) and, since
    // 2026-12-21, auto_result 'tp1' (TP1 decided the log result before
    // the flip arrived; the TP3 emails are still owed). A pending or
    // failed row stays resendable exactly as before the auto-mark.
    if (signal.status !== 'open' && signal.auto_result !== 'tp3' && signal.auto_result !== 'tp1') return row;
    const result = await mail.sendTp3RecommendationEmail({
      buyerName: order.buyer_name, buyerEmail: order.buyer_email, signal,
    });
    if (result.sent) return db.setTp3RecommendationEmailResult(row.id, 'sent', null, now);
    if (result.reason === 'not_configured') {
      return db.setTp3RecommendationEmailResult(row.id, 'pending', 'email not configured', now);
    }
    return db.setTp3RecommendationEmailResult(row.id, 'failed', result.error || 'send failed', now);
  }

  // The private Owner email, one recorded row per configured recipient.
  // Ready recommendations only: queued/held have not released and
  // cancelled never will. Each recipient is attempted on their own row,
  // so one failing address can neither block nor resend the other, a sent
  // row is never resent, and the in-flight guard stops a resend click
  // racing the release send. Like the buyer rows, a pending/failed Owner
  // row is retried only from an Owner resend control — Sender retries and
  // the queue return the stored ready row, so an absent SMTP setup can
  // never spam attempts. No configured recipient means no rows, shown in
  // Owner as pending / not configured. Buyer addresses never leave the
  // buyer rows: the Owner mail gets counts only. A mail stub without the
  // Owner functions is treated as not configured, never as sent.
  const ownerEmailInFlight = new Set();
  async function attemptOwnerEmailRow(row, now) {
    if (!row || row.status === 'sent' || ownerEmailInFlight.has(row.id)) return row;
    const recommendation = db.getTp3Recommendation(row.recommendation_id);
    const signal = db.getSignal(row.signal_id);
    if (!recommendation || recommendation.status !== 'ready' || !signal) return row;
    ownerEmailInFlight.add(row.id);
    try {
      const rows = db.listTp3RecommendationEmails(recommendation.id);
      const buyerCounts = {
        total: rows.length,
        sent: rows.filter((r) => r.status === 'sent').length,
        pending: rows.filter((r) => r.status === 'pending').length,
        failed: rows.filter((r) => r.status === 'failed').length,
      };
      const result = typeof mail.sendTp3RecommendationOwnerEmail === 'function'
        ? await mail.sendTp3RecommendationOwnerEmail({
            to: row.recipient, signal, recommendation, buyerCounts })
        : { sent: false, reason: 'not_configured', error: 'email not configured' };
      if (result.sent) return db.setTp3RecommendationOwnerEmailResult(row.id, 'sent', null, now);
      if (result.reason === 'not_configured') {
        return db.setTp3RecommendationOwnerEmailResult(row.id, 'pending', result.error || 'email not configured', now);
      }
      return db.setTp3RecommendationOwnerEmailResult(row.id, 'failed', result.error || 'send failed', now);
    } finally {
      ownerEmailInFlight.delete(row.id);
    }
  }

  // Sync the currently configured recipients, then attempt only their
  // unsent rows: a recipient added to config later is picked up by the
  // Owner resend control, and one removed from config is not emailed
  // again by it (their recorded row stays visible).
  async function attemptOwnerEmails(id, now) {
    const recommendation = db.getTp3Recommendation(id);
    if (!recommendation || recommendation.status !== 'ready') return [];
    const configured = typeof mail.ownerEmailRecipients === 'function'
      ? mail.ownerEmailRecipients() : [];
    const recipients = [...new Set((configured || [])
      .map((r) => String(r).trim().toLowerCase()).filter(Boolean))];
    const rows = db.syncTp3RecommendationOwnerEmails(recommendation, recipients, now);
    for (const row of rows) {
      if (row.status !== 'sent' && recipients.includes(row.recipient)) {
        await attemptOwnerEmailRow(row, now);
      }
    }
    return db.listTp3RecommendationOwnerEmails(id);
  }

  async function sendReady(recommendation, now) {
    const signal = db.getSignal(recommendation.signal_id);
    if (!releasable(signal)) {
      return db.setTp3RecommendationStatus(recommendation.id, 'cancelled',
        'Cancelled: the signal was closed manually, so the closing email supersedes this recommendation.', null, now);
    }
    const rows = db.syncTp3RecommendationEmails(recommendation, now);
    for (const row of rows) if (row.status !== 'sent') await attemptEmail(row, now);
    // Subscribers who were active when this signal was published are
    // recipients too (owner order 2026-12-20), through their own
    // recorded rows in src/subscriptions.js. Optional dependency: a
    // service built without it (older tests) behaves exactly as before.
    // A subscriber-send failure never blocks the buyer or Owner mail.
    if (subscriptions && typeof subscriptions.sendTp3ForRecommendation === 'function') {
      try {
        await subscriptions.sendTp3ForRecommendation(recommendation, now);
      } catch (e) {
        console.error('TP3 subscriber recommendation emails failed:', e.message);
      }
    }
    // Owner last, so its buyer-email counts are the send-time counts —
    // and still sent when there are no paid buyers at all.
    await attemptOwnerEmails(recommendation.id, now);
    // Auto-record the win (owner's rule, 2026-12-19): TP3 is the flip —
    // when TP3 hits, the signal is a win. The buyer and Owner TP3 emails
    // above are created and attempted FIRST, while the signal is still
    // open, and only then is the status flipped, so the flip can never
    // suppress them. From here the signal sits in Past results like a
    // hand-marked one; a later stop-loss touch changes nothing because
    // price evaluation only ever looks at open signals. The owner's
    // manual Mark won / Mark lost / Close controls are untouched.
    // Since 2026-12-21 a fresh TP1 hit usually decided the result
    // first: for a TP1-won signal the status check below skips this
    // mark entirely and the recorded 'tp1' result stands.
    const fresh = db.getSignal(recommendation.signal_id);
    if (fresh && fresh.status === 'open') db.autoMarkSignalResult(fresh.id, 'won', 'tp3');
    return db.getTp3Recommendation(recommendation.id);
  }

  async function decide(recommendation, now, allowQueue) {
    const signal = db.getSignal(recommendation.signal_id);
    if (!releasable(signal)) {
      return db.setTp3RecommendationStatus(recommendation.id, 'cancelled', cancelledReason, null, now);
    }
    const replacement = db.findSamePairReplacement(signal);
    if (replacement) {
      // Initial decision with a known replacement, or the 6 PM recheck:
      // an already-reached valid floor releases now. A floor that arrived
      // while queued reaches this point only at the recheck.
      if (storedFloorValid(recommendation, signal)) {
        return releaseReady(recommendation, now, 'tp2_floor');
      }
      return db.setTp3RecommendationStatus(recommendation.id, 'held', holdReason(replacement), nextCycleRelease(now).toISOString(), now);
    }
    const recheck = allowQueue ? postingWindowRecheck(now) : null;
    if (recheck) {
      return db.setTp3RecommendationStatus(recommendation.id, 'queued',
        'Queued for the 6:00 PM New York posting-window recheck.', recheck.toISOString(), now);
    }
    return releaseReady(recommendation, now, 'no_replacement');
  }

  // Called only for a published, three-target signal whose TP3 has
  // just completed — still open, or already closed by the TP1 auto-win
  // (2026-12-21) — and again for Sender retries / the optional TP2-floor
  // event. Unique signal/order rows and first-reach floor storage make
  // retries safe. A floor is accepted here only if it is valid against
  // the published signal's direction, TP2 and completed TP3.
  async function handleSignal(signalId, now = new Date(), floor = null) {
    const signal = db.getSignal(signalId);
    if (!signal || !fiveNine.isThreeTp(signal) || signal.tp3_status !== 'flipped') return null;
    let recommendation = db.getTp3RecommendationForSignal(signal.id);
    if (signal.status !== 'open' && !tp1Won(signal)) {
      if (recommendation && (recommendation.status === 'queued' || recommendation.status === 'held')) {
        return db.setTp3RecommendationStatus(recommendation.id, 'cancelled', cancelledReason, null, now);
      }
      return recommendation;
    }
    const validFloor = floor && fiveNine.tp2FloorPriceValid(
      signal.direction, signal.tp2, signal.tp3_price, floor.price) &&
      fiveNine.validTimeString(floor.time) ? floor : null;
    if (!recommendation) {
      recommendation = db.createTp3Recommendation(signal.id, 'queued', null, null, now);
      if (validFloor) recommendation = db.recordTp2Floor(recommendation.id, validFloor.price, validFloor.time, now);
      return decide(recommendation, now, true);
    }
    if (validFloor) {
      recommendation = db.recordTp2Floor(recommendation.id, validFloor.price, validFloor.time, now);
      // Held means the replacement is already known, so the floor wins
      // over the stored next-cycle time. Queued deliberately stays queued
      // until its 6 PM recheck. Ready/cancelled are deduped unchanged.
      if (recommendation.status === 'held') return releaseReady(recommendation, now, 'tp2_floor');
    }
    return recommendation;
  }

  async function processDue(now = new Date()) {
    const out = [];
    for (const row of db.listDueTp3Recommendations(now)) {
      if (row.status === 'held') out.push(await releaseReady(row, now, 'next_cycle'));
      else out.push(await decide(row, now, false));
    }
    return out;
  }

  async function release(id, now = new Date()) {
    const recommendation = db.getTp3Recommendation(id);
    if (!recommendation || recommendation.status === 'cancelled') return recommendation;
    const signal = db.getSignal(recommendation.signal_id);
    if (!releasable(signal)) {
      return db.setTp3RecommendationStatus(id, 'cancelled',
        'Cancelled: the signal was closed manually, so the closing email supersedes this recommendation.', null, now);
    }
    if (recommendation.status !== 'held' && recommendation.status !== 'queued') return recommendation;
    return releaseReady(recommendation, now, 'manual_emergency');
  }

  async function resendEmail(id, now = new Date()) {
    return attemptEmail(db.getTp3RecommendationEmail(id), now);
  }

  async function resendOwnerEmail(id, now = new Date()) {
    return attemptOwnerEmailRow(db.getTp3RecommendationOwnerEmail(id), now);
  }

  async function resendOwnerEmails(id, now = new Date()) {
    return attemptOwnerEmails(id, now);
  }

  function cancelForManualClose(signalId, now = new Date()) {
    const row = db.getTp3RecommendationForSignal(signalId);
    if (!row || row.status === 'cancelled') return row;
    // A ready recommendation may already have sent; that history stays.
    // Only an unsent queued/held control row is superseded.
    if (row.status === 'queued' || row.status === 'held') {
      return db.setTp3RecommendationStatus(row.id, 'cancelled',
        'Cancelled: the signal was closed manually, so the closing email supersedes this recommendation.', null, now);
    }
    return row;
  }

  // MT4 acknowledgement: buyer-email status only. The private Owner
  // email never turns a no-buyers, pending or failed buyer result into
  // a sent claim.
  function acknowledgement(recommendation, floorEvent = false) {
    const prefix = floorEvent ? 'tp2_floor' : 'tp3';
    if (!recommendation) return `${prefix}_received`;
    if (recommendation.status === 'queued') return `${prefix}_queued`;
    if (recommendation.status === 'held') return `${prefix}_held`;
    if (recommendation.status === 'cancelled') return `${prefix}_cancelled`;
    const rows = db.listTp3RecommendationEmails(recommendation.id);
    if (!rows.length) return `${prefix}_no_buyers`;
    if (rows.some((r) => r.status === 'failed')) return `${prefix}_email_failed`;
    if (rows.some((r) => r.status === 'pending')) return `${prefix}_email_pending`;
    return `${prefix}_email_sent`;
  }

  return { handleSignal, processDue, release, resendEmail, resendOwnerEmail, resendOwnerEmails, cancelForManualClose, acknowledgement };
}

module.exports = { createTp3RecommendationService, postingWindowRecheck, nextCycleRelease, newYorkParts, newYorkTimeToUtc };
