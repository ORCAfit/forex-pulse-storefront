'use strict';
/**
 * Owner price-hit emails for Five Nine Entry signals.
 *
 * When src/prices.js records the FIRST hit of TP1, TP2 or the stop loss
 * on an open published Five Nine signal, server.js calls notifyHit once
 * for that level. Each configured private Owner recipient (the same
 * resolution as the TP3 Owner email — OWNER_EMAIL, else SMTP_FROM; see
 * src/mail.js ownerEmailRecipients) gets one email for that level, on
 * their own recorded row, so retries and restarts cannot duplicate it:
 * one email per level per signal per recipient.
 *
 * Owner-only: a hit email never goes to a buyer, is never posted to
 * Telegram or Discord, and never closes the signal or creates a buyer
 * closing email — the owner still closes the signal by hand. A
 * pending/failed row is retried only from an Owner resend control, so
 * an absent SMTP setup can never spam attempts. No configured recipient
 * means no rows; the Owner area shows the hit's email as pending / not
 * configured, and its Send control calls notifyHit again once config
 * exists. A mail stub without the hit functions is treated as not
 * configured, never as sent.
 */
function createLevelHitEmailService({ db, mail }) {
  const inFlight = new Set();
  async function attemptRow(row, now) {
    if (!row || row.status === 'sent' || inFlight.has(row.id)) return row;
    const signal = db.getSignal(row.signal_id);
    if (!signal) return row;
    inFlight.add(row.id);
    try {
      const result = typeof mail.sendLevelHitOwnerEmail === 'function'
        ? await mail.sendLevelHitOwnerEmail({ to: row.recipient, signal, level: row.level })
        : { sent: false, reason: 'not_configured', error: 'email not configured' };
      if (result.sent) return db.setLevelHitEmailResult(row.id, 'sent', null, now);
      if (result.reason === 'not_configured') {
        return db.setLevelHitEmailResult(row.id, 'pending', result.error || 'email not configured', now);
      }
      return db.setLevelHitEmailResult(row.id, 'failed', result.error || 'send failed', now);
    } finally {
      inFlight.delete(row.id);
    }
  }

  // Sync the currently configured recipients for this signal + level,
  // then attempt only their unsent rows: a recipient added to config
  // later is picked up by the Owner Send/resend control, and one
  // removed from config is not emailed again by it (their recorded row
  // stays visible).
  async function notifyHit(signalId, level, now = new Date()) {
    const signal = db.getSignal(signalId);
    if (!signal) return [];
    const configured = typeof mail.ownerEmailRecipients === 'function'
      ? mail.ownerEmailRecipients() : [];
    const recipients = [...new Set((configured || [])
      .map((r) => String(r).trim().toLowerCase()).filter(Boolean))];
    const rows = db.syncLevelHitEmails(signalId, level, recipients, now);
    for (const row of rows) {
      if (row.status !== 'sent' && recipients.includes(row.recipient)) {
        await attemptRow(row, now);
      }
    }
    return db.listLevelHitEmails(signalId, level);
  }

  async function resendEmail(id, now = new Date()) {
    return attemptRow(db.getLevelHitEmail(id), now);
  }

  return { notifyHit, resendEmail };
}

module.exports = { createLevelHitEmailService };
