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
 * signal was published, holds the email in Owner until Demetrius
 * explicitly releases it. Sunday-Thursday 4:30-6:00 PM New York is the
 * practical posting window around the 5 PM post: if TP3 arrives then
 * and no replacement is visible yet, it is queued and rechecked at
 * 6:00 PM. Outside that window there is no extra delay.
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

function holdReason(replacement) {
  return replacement.type === 'signal'
    ? `Same-pair replacement hold: newer open ${replacement.pair} signal #${replacement.id} exists.`
    : `Same-pair replacement hold: unpublished publishable ${replacement.pair} D1 draft #${replacement.id} exists.`;
}

function createTp3RecommendationService({ db, mail }) {
  async function attemptEmail(row, now) {
    if (!row || row.status === 'sent') return row;
    const recommendation = db.getTp3Recommendation(row.recommendation_id);
    const signal = db.getSignal(row.signal_id);
    const order = db.getOrder(row.order_id);
    if (!recommendation || recommendation.status !== 'ready' || !signal ||
        signal.status !== 'open' || !order || order.status !== 'paid') return row;
    const result = await mail.sendTp3RecommendationEmail({
      buyerName: order.buyer_name, buyerEmail: order.buyer_email, signal,
    });
    if (result.sent) return db.setTp3RecommendationEmailResult(row.id, 'sent', null, now);
    if (result.reason === 'not_configured') {
      return db.setTp3RecommendationEmailResult(row.id, 'pending', 'email not configured', now);
    }
    return db.setTp3RecommendationEmailResult(row.id, 'failed', result.error || 'send failed', now);
  }

  async function sendReady(recommendation, now) {
    const signal = db.getSignal(recommendation.signal_id);
    if (!signal || signal.status !== 'open') {
      return db.setTp3RecommendationStatus(recommendation.id, 'cancelled',
        'Cancelled: the signal was closed manually, so the closing email supersedes this recommendation.', null, now);
    }
    const rows = db.syncTp3RecommendationEmails(recommendation, now);
    for (const row of rows) if (row.status !== 'sent') await attemptEmail(row, now);
    return db.getTp3Recommendation(recommendation.id);
  }

  async function decide(recommendation, now, allowQueue) {
    const signal = db.getSignal(recommendation.signal_id);
    if (!signal || signal.status !== 'open') {
      return db.setTp3RecommendationStatus(recommendation.id, 'cancelled',
        'Cancelled: the signal was closed manually, so the closing email supersedes this recommendation.', null, now);
    }
    const replacement = db.findSamePairReplacement(signal);
    if (replacement) {
      return db.setTp3RecommendationStatus(recommendation.id, 'held', holdReason(replacement), null, now);
    }
    const recheck = allowQueue ? postingWindowRecheck(now) : null;
    if (recheck) {
      return db.setTp3RecommendationStatus(recommendation.id, 'queued',
        'Queued for the 6:00 PM New York posting-window recheck.', recheck.toISOString(), now);
    }
    const ready = db.setTp3RecommendationStatus(recommendation.id, 'ready', null, null, now);
    return sendReady(ready, now);
  }

  // Called only for a published, open, three-target signal whose TP3 has
  // just completed. Unique signal/order rows make Sender retries safe.
  async function handleSignal(signalId, now = new Date()) {
    const signal = db.getSignal(signalId);
    if (!signal || signal.status !== 'open' || !fiveNine.isThreeTp(signal) ||
        signal.tp3_status !== 'flipped') return null;
    let recommendation = db.getTp3RecommendationForSignal(signal.id);
    if (!recommendation) {
      recommendation = db.createTp3Recommendation(signal.id, 'queued', null, null, now);
      return decide(recommendation, now, true);
    }
    return recommendation;
  }

  async function processDue(now = new Date()) {
    const out = [];
    for (const row of db.listDueTp3Recommendations(now)) out.push(await decide(row, now, false));
    return out;
  }

  async function release(id, now = new Date()) {
    const recommendation = db.getTp3Recommendation(id);
    if (!recommendation || recommendation.status === 'cancelled') return recommendation;
    const signal = db.getSignal(recommendation.signal_id);
    if (!signal || signal.status !== 'open') {
      return db.setTp3RecommendationStatus(id, 'cancelled',
        'Cancelled: the signal was closed manually, so the closing email supersedes this recommendation.', null, now);
    }
    if (recommendation.status !== 'held' && recommendation.status !== 'queued') return recommendation;
    const ready = db.setTp3RecommendationStatus(id, 'ready', null, null, now);
    return sendReady(ready, now);
  }

  async function resendEmail(id, now = new Date()) {
    return attemptEmail(db.getTp3RecommendationEmail(id), now);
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

  function acknowledgement(recommendation) {
    if (!recommendation) return 'tp3_received';
    if (recommendation.status === 'queued') return 'tp3_queued';
    if (recommendation.status === 'held') return 'tp3_held';
    if (recommendation.status === 'cancelled') return 'tp3_cancelled';
    const rows = db.listTp3RecommendationEmails(recommendation.id);
    if (!rows.length) return 'tp3_no_buyers';
    if (rows.some((r) => r.status === 'failed')) return 'tp3_email_failed';
    if (rows.some((r) => r.status === 'pending')) return 'tp3_email_pending';
    return 'tp3_email_sent';
  }

  return { handleSignal, processDue, release, resendEmail, cancelForManualClose, acknowledgement };
}

module.exports = { createTp3RecommendationService, postingWindowRecheck, newYorkParts };
