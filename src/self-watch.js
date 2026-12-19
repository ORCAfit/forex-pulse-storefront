'use strict';
/**
 * Self-watch alerts (Build Three, 2026-12-19).
 *
 * Every 15 minutes the app checks the four things that matter, in the
 * same OK / needs-attention spirit as Store health (src/health.js):
 *   - database: reachable and writable (read + zero-row write probe)
 *   - prices:   the price feed answers — a failure means BOTH feeds
 *               failed for every pair. The forex weekend break (Friday
 *               5 PM to Sunday 5 PM New York) never fails this check:
 *               prices legitimately sit still then.
 *   - smtp:     email is configured on either route (primary or
 *               fallback), so buyer/owner email can send
 *   - disk:     the data directory is writable (backups + database)
 *
 * State is persisted per check in the watch_state table. The owner is
 * emailed ONCE when a check newly fails (OK -> bad transition) and
 * ONCE when it recovers — never repeatedly while a failure continues,
 * and a restart never re-alerts, because the state lives in the
 * database. A run never throws: a broken check is data, not a crash.
 */
const fs = require('fs');
const path = require('path');
const { newYorkParts } = require('./tp3-recommendation');

const CHECK_MS = 15 * 60 * 1000;

/** Forex weekend break in New York time: Fri 5 PM -> Sun 5 PM. */
function isWeekendBreak(now) {
  const p = newYorkParts(now);
  if (p.weekday === 'Sat') return true;
  if (p.weekday === 'Fri' && p.hour >= 17) return true;
  if (p.weekday === 'Sun' && p.hour < 17) return true;
  return false;
}

function easternLabel(now) {
  return now.toLocaleString('en-US', { timeZone: 'America/New_York' });
}

function createSelfWatchService({ db, mail, prices, dataDir }) {
  if (!db || !mail || !prices || !dataDir) {
    throw new Error('createSelfWatchService needs { db, mail, prices, dataDir }');
  }

  async function checkDatabase() {
    try {
      db.db.prepare('SELECT 1 AS one').get();
      // Zero-row UPDATE: takes a write transaction, changes nothing —
      // proves the database is writable, not just readable.
      db.db.prepare("UPDATE watch_state SET updated_at = updated_at WHERE check_id = '__probe__'").run();
      return { id: 'database', label: 'Database', ok: true, detail: 'Database answers and accepts writes.' };
    } catch (e) {
      return { id: 'database', label: 'Database', ok: false, detail: `The database did not answer a read/write probe (${e.message}).` };
    }
  }

  async function checkPrices(now) {
    try { await prices.getPrices(); } catch (_) { /* judged by the fetch status below */ }
    const s = typeof prices.lastFetchStatus === 'function'
      ? prices.lastFetchStatus()
      : { live: 0, daily: 0, unavailable: 0, total: 0 };
    if (s.total > 0 && s.unavailable >= s.total && !isWeekendBreak(now)) {
      return { id: 'prices', label: 'Price feed', ok: false, detail: 'Both price feeds failed — every pair came back unavailable outside the weekend break.' };
    }
    return { id: 'prices', label: 'Price feed', ok: true, detail: `Price feed answering (${s.live} live, ${s.daily} daily fallback, ${s.unavailable} unavailable of ${s.total}).` };
  }

  function checkSmtp() {
    // Either route counts: mail.smtpConfigured() already means "any
    // route configured", and the fallback predicate is OR-ed in as
    // well so a fallback-only setup can never read as email being
    // down. The check fails only when NEITHER route is configured.
    const anyRoute = typeof mail.smtpConfigured === 'function' ? !!mail.smtpConfigured() : false;
    const fallback = typeof mail.smtpFallbackConfigured === 'function' ? !!mail.smtpFallbackConfigured() : false;
    const ok = anyRoute || fallback;
    return ok
      ? { id: 'smtp', label: 'Email (SMTP)', ok: true, detail: 'Email is configured.' }
      : { id: 'smtp', label: 'Email (SMTP)', ok: false, detail: 'Email is not configured (no SMTP settings on the primary or fallback route) — buyer and owner emails cannot send.' };
  }

  function checkDisk() {
    const probe = path.join(dataDir, `.watch-probe-${process.pid}`);
    try {
      fs.writeFileSync(probe, 'ok');
      fs.unlinkSync(probe);
      return { id: 'disk', label: 'Disk', ok: true, detail: 'Data directory is writable.' };
    } catch (e) {
      return { id: 'disk', label: 'Disk', ok: false, detail: `The data directory is not writable (${e.message}).` };
    }
  }

  async function emailOwners(kind, items, now) {
    const recipients = typeof mail.ownerEmailRecipients === 'function'
      ? [...new Set((mail.ownerEmailRecipients() || []).map((r) => String(r).trim().toLowerCase()).filter(Boolean))]
      : [];
    if (!recipients.length) {
      console.error(`Self-watch: ${kind} transition but no owner recipients configured — email skipped.`);
      return 0;
    }
    const fn = kind === 'failure' ? mail.sendWatchAlertEmail : mail.sendWatchRecoveryEmail;
    if (typeof fn !== 'function') return 0;
    const payload = kind === 'failure'
      ? { failures: items, atLabel: easternLabel(now) }
      : { recovered: items, atLabel: easternLabel(now) };
    let attempted = 0;
    for (const to of recipients) {
      const r = await fn({ toEmail: to, ...payload });
      attempted += 1;
      if (!r.sent) console.error(`Self-watch: ${kind} email to owner recipient failed: ${r.error || r.reason}`);
    }
    return attempted;
  }

  /**
   * One watch pass. Never throws. Returns
   * { results, newlyFailed, recovered } for tests and logs.
   */
  async function runChecks(now = new Date()) {
    const results = [
      await checkDatabase(),
      await checkPrices(now),
      checkSmtp(),
      checkDisk(),
    ];
    const newlyFailed = [];
    const recovered = [];
    for (const r of results) {
      let prev = null;
      try { prev = db.getWatchState(r.id); } catch (_) { /* state unreadable — the database check already shows it */ }
      const prevStatus = prev ? prev.status : 'ok';
      const status = r.ok ? 'ok' : 'bad';
      if (!r.ok && prevStatus !== 'bad') newlyFailed.push(r);
      if (r.ok && prevStatus === 'bad') recovered.push(r);
      r.transition = newlyFailed.includes(r) ? 'failed' : recovered.includes(r) ? 'recovered' : null;
    }
    // Email first (the attempt is what counts), then persist the new
    // state with the alert stamp so no restart can re-alert.
    let failureAttempted = 0;
    let recoveryAttempted = 0;
    if (newlyFailed.length) failureAttempted = await emailOwners('failure', newlyFailed, now).catch(() => 0);
    if (recovered.length) recoveryAttempted = await emailOwners('recovery', recovered, now).catch(() => 0);
    const stamp = now.toISOString();
    for (const r of results) {
      try {
        const alerted = r.transition === 'failed' && failureAttempted > 0 ? stamp
          : r.transition === 'recovered' && recoveryAttempted > 0 ? stamp
          : undefined;
        db.setWatchState(r.id, r.ok ? 'ok' : 'bad', alerted);
      } catch (e) {
        console.error(`Self-watch: could not persist state for ${r.id}:`, e.message);
      }
      if (!r.ok) console.error(`Self-watch: ${r.label} BAD — ${r.detail}`);
    }
    return { results, newlyFailed, recovered };
  }

  function start() {
    runChecks(new Date()).catch((e) => console.error('Self-watch run failed:', e.message));
    const t = setInterval(() => {
      runChecks(new Date()).catch((e) => console.error('Self-watch run failed:', e.message));
    }, CHECK_MS);
    if (t.unref) t.unref();
    console.log('Self-watch: checking database, prices, email and disk every 15 minutes.');
    return t;
  }

  return { runChecks, start };
}

module.exports = { createSelfWatchService, isWeekendBreak, CHECK_MS };
