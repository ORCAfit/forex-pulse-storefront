'use strict';
/**
 * Monday morning digest (Build Five, 2026-12-19).
 *
 * Every Monday at 8:00 AM New York time the owner recipients get one
 * short, numbers-first email covering the PREVIOUS week (Monday to
 * Sunday, New York): signals posted / won / lost / still open (the
 * cohort posted that week), a per-pair line, orders and sales total,
 * and new alert subscribers gained. Aggregation follows the same
 * shape as the daily summary in server.js (buildSummary): plain
 * counts over the signal rows, nothing fancy.
 *
 * Owner-only, like every other owner email. A failed run logs and
 * never takes the site down; the scheduler is fire-and-forget.
 */
const { newYorkParts, newYorkTimeToUtc } = require('./tp3-recommendation');

const WEEKDAY_IDX = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 };

function nyDatePlus(y, m, d, addDays) {
  const t = new Date(Date.UTC(y, m - 1, d + addDays));
  return { year: t.getUTCFullYear(), month: t.getUTCMonth() + 1, day: t.getUTCDate() };
}

function monthDayLabel(y, m, d) {
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-US', {
    timeZone: 'UTC', month: 'short', day: 'numeric',
  });
}

/**
 * The most recently completed Monday–Sunday New York week relative to
 * `now`: end is the most recent Monday 00:00 ET (today's if `now` is a
 * Monday), start is 7 calendar days earlier at 00:00 ET. Calendar
 * arithmetic (not 24h math), so DST weeks are handled.
 */
function previousWeekWindow(now = new Date()) {
  const p = newYorkParts(now);
  const endDate = nyDatePlus(p.year, p.month, p.day, -WEEKDAY_IDX[p.weekday]);
  const startDate = nyDatePlus(endDate.year, endDate.month, endDate.day, -7);
  const endUtc = newYorkTimeToUtc(endDate.year, endDate.month, endDate.day, 0, 0);
  const startUtc = newYorkTimeToUtc(startDate.year, startDate.month, startDate.day, 0, 0);
  const sunDate = nyDatePlus(startDate.year, startDate.month, startDate.day, 6);
  return {
    startUtc, endUtc,
    startIso: startUtc.toISOString(), endIso: endUtc.toISOString(),
    label: `${monthDayLabel(startDate.year, startDate.month, startDate.day)} – ${monthDayLabel(sunDate.year, sunDate.month, sunDate.day)}, ${startDate.year}`,
    startLabel: monthDayLabel(startDate.year, startDate.month, startDate.day),
  };
}

/** Milliseconds from `now` until the next Monday 8:00 AM New York. */
function nextDigestDelayMs(now = new Date()) {
  for (let add = 0; add < 9; add++) {
    const probe = new Date(now.getTime() + add * 24 * 60 * 60 * 1000);
    const p = newYorkParts(probe);
    if (p.weekday !== 'Mon') continue;
    const candidate = newYorkTimeToUtc(p.year, p.month, p.day, 8, 0);
    if (candidate.getTime() > now.getTime()) return candidate.getTime() - now.getTime();
  }
  return 7 * 24 * 60 * 60 * 1000;
}

function money(cents) {
  return `$${(cents / 100).toFixed(2)}`;
}

/**
 * Aggregate one week's numbers. Window bounds are ISO strings; the
 * cohort is signals CREATED in the window, with won/lost/open read
 * from their current status (the digest runs the following Monday
 * morning, so the week's results are settled or still open).
 */
function buildWeeklyDigest(db, window) {
  const { startIso, endIso } = window;
  const inWindow = (ts) => ts && ts >= startIso && ts < endIso;
  const cohort = db.listSignals().filter((s) => inWindow(s.created_at));
  const perPairMap = new Map();
  const bump = (pair, key) => {
    if (!perPairMap.has(pair)) perPairMap.set(pair, { pair, posted: 0, won: 0, lost: 0, open: 0 });
    perPairMap.get(pair)[key] += 1;
  };
  let won = 0; let lost = 0; let open = 0;
  for (const s of cohort) {
    bump(s.pair, 'posted');
    if (s.status === 'won') { won += 1; bump(s.pair, 'won'); }
    else if (s.status === 'lost') { lost += 1; bump(s.pair, 'lost'); }
    else if (s.status === 'open') { open += 1; bump(s.pair, 'open'); }
  }
  const perPair = [...perPairMap.values()].sort((a, b) => b.posted - a.posted || a.pair.localeCompare(b.pair));
  const paidRow = (table) => db.db.prepare(
    `SELECT COUNT(*) AS n, COALESCE(SUM(amount_cents),0) AS total FROM ${table}
     WHERE status = 'paid' AND paid_at >= ? AND paid_at < ?`).get(startIso, endIso);
  const sigOrders = paidRow('orders');
  const indOrders = paidRow('indicator_orders');
  const subs = db.db.prepare(
    'SELECT COUNT(*) AS n FROM alert_subscribers WHERE created_at >= ? AND created_at < ?'
  ).get(startIso, endIso);
  return {
    label: window.label,
    posted: cohort.length, won, lost, open,
    perPair,
    orders: sigOrders.n + indOrders.n,
    salesCents: sigOrders.total + indOrders.total,
    signalSalesCents: sigOrders.total,
    indicatorSalesCents: indOrders.total,
    newSubscribers: subs.n,
  };
}

function formatDigest(d) {
  const lines = [
    `Week of ${d.label} (New York)`,
    '',
    `Signals posted: ${d.posted}`,
    `Won: ${d.won} · Lost: ${d.lost} · Still open: ${d.open}`,
    '',
    'By pair:',
  ];
  if (!d.perPair.length) lines.push('  (no signals posted)');
  for (const p of d.perPair) {
    lines.push(`  ${p.pair}: ${p.posted} posted — ${p.won} won, ${p.lost} lost, ${p.open} open`);
  }
  lines.push('');
  lines.push(`Orders: ${d.orders} — sales ${money(d.salesCents)} (signals ${money(d.signalSalesCents)}, indicators ${money(d.indicatorSalesCents)})`);
  lines.push(`New alert subscribers: ${d.newSubscribers}`);
  const text = lines.join('\n');
  const html = `<div style="font-family:Arial,sans-serif;color:#111;max-width:560px">
  <h2 style="color:#b8860b">4xPulse — weekly digest</h2>
  <pre style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5;white-space:pre-wrap">${text}</pre>
  <p>— 4xPulse</p>
</div>`;
  return { subject: `4xPulse weekly digest — ${d.label}`, text, html };
}

function createWeeklyDigestService({ db, mail }) {
  if (!db || !mail) throw new Error('createWeeklyDigestService needs { db, mail }');

  /** Build and email the digest for the week before `now`. Never throws. */
  async function runDigest(now = new Date()) {
    try {
      const window = previousWeekWindow(now);
      const digest = buildWeeklyDigest(db, window);
      const { subject, text, html } = formatDigest(digest);
      const recipients = typeof mail.ownerEmailRecipients === 'function'
        ? [...new Set((mail.ownerEmailRecipients() || []).map((r) => String(r).trim().toLowerCase()).filter(Boolean))]
        : [];
      if (!recipients.length) {
        console.error('Weekly digest: no owner recipients configured — digest not sent.');
        return { digest, sent: 0 };
      }
      let sent = 0;
      for (const to of recipients) {
        const r = await mail.sendWeeklyDigestEmail({ toEmail: to, subject, text, html });
        if (r.sent) sent += 1;
        else console.error(`Weekly digest: send failed: ${r.error || r.reason}`);
      }
      console.log(`Weekly digest (${digest.label}): ${digest.posted} posted, ${digest.won} won, ${digest.lost} lost, ${digest.open} open; ${digest.orders} orders, ${money(digest.salesCents)} sales; emailed to ${sent}/${recipients.length} recipient(s).`);
      return { digest, sent };
    } catch (e) {
      console.error('Weekly digest failed:', e.message);
      return { digest: null, sent: 0 };
    }
  }

  function start() {
    const delay = nextDigestDelayMs(new Date());
    const t = setTimeout(() => {
      runDigest(new Date()).finally(start);
    }, delay);
    if (t.unref) t.unref();
    console.log(`Weekly digest: next run in ${Math.round(delay / 3600000)} hours (Monday 8:00 AM New York).`);
    return t;
  }

  return { runDigest, start };
}

module.exports = {
  createWeeklyDigestService, previousWeekWindow, nextDigestDelayMs, buildWeeklyDigest, formatDigest,
};
