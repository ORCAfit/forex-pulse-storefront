'use strict';
/**
 * Server-rendered HTML. Layout order (per the owner's spec):
 *   Dashboard header + headline → stat cards → live prices
 *   → signal matrix / cards → Forex signals ($20 each)
 *   → MT4 Indicators (intro, what each does, pricing, license)
 *   → Performance Log → Upcoming News Events (live economic calendar)
 *   → daily summary below the signals
 *   → D1 note under the signals → risk note + Owner link only
 *   at the bottom.
 *
 * Public rules (2026-11-26): a locked signal never shows its direction
 * (no BUY/SELL, no green/red direction hint) — it only says
 * "Signal available". Entry, take profit and stop loss stay hidden until
 * paid. The daily summary lists also hide direction for open signals.
 * Counts (total / buy / sell / neutral, won / lost) are aggregate only
 * and always computed from the real signals in the database.
 */
const { PAIRS, pipsFor } = require('./prices');
const indicators = require('./indicators');
const SUPPORT_FAQ = require('./support-faq');
const course = require('./course');
const agent = require('./agent');
const fiveNine = require('./five-nine-entry');

const esc = (s) => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const fmtPrice = (pair, v) => {
  if (typeof v !== 'number') return '—';
  const d = PAIRS.find((p) => p.pair === pair)?.decimals ?? 4;
  return v.toFixed(d);
};

const fmtTime = (iso) => new Date(iso).toLocaleString('en-US', {
  timeZone: 'America/New_York', month: 'short', day: 'numeric', year: 'numeric',
  hour: 'numeric', minute: '2-digit',
});

const fmtDate = (iso) => new Date(iso).toLocaleDateString('en-US', {
  timeZone: 'America/New_York', weekday: 'long', month: 'long', day: 'numeric', year: 'numeric',
});

const fmtLogTime = (iso) => new Date(iso).toLocaleString('en-US', {
  timeZone: 'America/New_York', month: 'short', day: 'numeric',
  hour: 'numeric', minute: '2-digit',
});

// Two-letter code for a pair badge, from the base currency (EUR/USD -> EU).
const pairCode = (pair) => pair.split('/')[0].slice(0, 2).toUpperCase();

// Buyer targets: TP3 status only, never its trigger, price or time.
// Owner targetText below keeps the private detail. NEVER used locked.
const targetSpans = (s) => (fiveNine.isThreeTp(s)
  ? `<span>TP1 <b>${esc(s.tp1)}</b></span>
      <span>TP2 <b>${esc(s.tp2)}</b></span>
      <span>TP3 <b>${esc(fiveNine.customerTp3Label(s))}</b></span>`
  : `<span>Take profit <b>${esc(s.take_profit)}</b></span>`);
const targetRows = (s) => (fiveNine.isThreeTp(s)
  ? `<tr><td><b>Take profit 1 (TP1)</b></td><td>${esc(s.tp1)}</td></tr>
    <tr><td><b>Take profit 2 (TP2)</b></td><td>${esc(s.tp2)}</td></tr>
    <tr><td><b>Take profit 3 (TP3)</b></td><td>${esc(fiveNine.customerTp3Label(s))}</td></tr>`
  : `<tr><td><b>Take profit</b></td><td>${esc(s.take_profit)}</td></tr>`);
const targetText = (s) => (fiveNine.isThreeTp(s)
  ? `TP1 ${s.tp1}, TP2 ${s.tp2}, TP3 ${fiveNine.tp3Label(s)}`
  : `TP ${s.take_profit}`);

// Buyer-only previous-day levels (owner order, 2026-12-31): the
// previous closed D1 bar for the signal's pair — open, high, low,
// close — read by the indicator at draft time and carried onto the
// signal when it was published (see db.publishFiveNineDraft).
// Rendered ONLY where a buyer or member sees the unlocked levels —
// the unlocked signal card, the unlock page and the payment success
// page. NEVER on a locked card, a finished signal's public card, the
// Performance Log, or any other public or unauthenticated surface,
// and its existence is never hinted at before payment. A signal
// whose draft carried no bar renders nothing at all. Prices are
// formatted per pair with fmtPrice, the same formatter the site's
// pair cards use for their open / high / low / prev close rows.
const hasPrevLevels = (s) => !!s && [s.prev_open, s.prev_high, s.prev_low, s.prev_close]
  .every((v) => typeof v === 'number' && Number.isFinite(v));
const prevLevelRows = (s) => ['Open', 'High', 'Low', 'Close'].map((label) => {
  const v = { Open: s.prev_open, High: s.prev_high, Low: s.prev_low, Close: s.prev_close }[label];
  return `<tr><td><b>${label}</b></td><td>${esc(fmtPrice(s.pair, v))}</td></tr>`;
}).join('\n    ');
const prevLevelSpans = (s) => ['Open', 'High', 'Low', 'Close'].map((label) => {
  const v = { Open: s.prev_open, High: s.prev_high, Low: s.prev_low, Close: s.prev_close }[label];
  return `<span>${label} <b>${esc(fmtPrice(s.pair, v))}</b></span>`;
}).join('\n      ');
const prevLevelsBlock = (s, variant) => {
  if (!hasPrevLevels(s)) return '';
  const rows = variant === 'rows'
    ? `<table class="tbl"><tbody>\n    ${prevLevelRows(s)}\n  </tbody></table>`
    : `<div class="sig-levels">\n      ${prevLevelSpans(s)}\n    </div>`;
  return `<div class="setup-note">
    <h3>The setup behind this signal</h3>
    <p class="setup-note-caption">From yesterday's daily bar (D1)</p>
    ${rows}
  </div>`;
};

// Owner-only price-hit tracking for an open Five Nine Entry signal:
// each level (TP1, TP2, stop loss) with its hit state and, when hit,
// the first hit time (New York, via fmtTime). Recorded by
// src/prices.js from the live prices on every price refresh. A hit is
// information only — it never closes the signal and never emails a
// buyer; the owner still closes it by hand. Rendered ONLY in
// ownerPage below — never on a public page, buyer view or signal card.
const hitState = (label, level, hitAt) => (hitAt
  ? `${label} ${level} — <b>HIT</b> ${esc(fmtTime(hitAt))}`
  : `${label} ${level} — not hit`);
// Owner-email state for one hit level of one signal: one line per
// configured recipient (own status, own resend), or — when no
// recipient was configured at hit time — a pending line with the Send
// control that syncs the current config. Owner view only, like the
// hit line itself; a pending or failed email has NOT sent.
const hitEmailDivs = (s, level, short, hitEmailsByKey) => {
  const hitAt = level === 'tp1' ? s.tp1_hit_at : level === 'tp2' ? s.tp2_hit_at : s.sl_hit_at;
  if (!hitAt) return '';
  const rows = (hitEmailsByKey || {})[`${s.id}:${level}`] || [];
  if (!rows.length) {
    return `<div class="fine">${short} owner email: <span class="error"><b>Pending — not sent</b> (owner email not configured)</span> <form method="post" action="/owner/signals/${s.id}/level-hits/${level}/resend" style="display:inline"><button class="btn btn-small">Send Owner email</button></form></div>`;
  }
  return rows.map((r) => `<div class="fine">${short} owner email — ${esc(r.recipient)}: ${r.status === 'sent' ? '<b>Sent ✓</b>'
    : r.status === 'failed' ? `<span class="error"><b>Failed — not sent</b>${r.last_error ? ` (${esc(r.last_error)})` : ''}</span>`
    : `<span class="error"><b>Pending — not sent</b>${r.last_error ? ` (${esc(r.last_error)})` : ''}</span>`} · ${r.attempts} attempt${r.attempts === 1 ? '' : 's'} ${r.status !== 'sent' ? `<form method="post" action="/owner/level-hit-emails/${r.id}/resend" style="display:inline"><button class="btn btn-small">Resend</button></form>` : ''}</div>`).join('');
};
const hitTrackingLine = (s, hitEmailsByKey) => (fiveNine.isThreeTp(s)
  ? `<div class="fine"><b>Price hits (Owner only):</b> ${hitState('TP1', s.tp1, s.tp1_hit_at)} · ${hitState('TP2', s.tp2, s.tp2_hit_at)} · ${hitState('SL', s.stop_loss, s.sl_hit_at)}</div>${hitEmailDivs(s, 'tp1', 'TP1', hitEmailsByKey)}${hitEmailDivs(s, 'tp2', 'TP2', hitEmailsByKey)}${hitEmailDivs(s, 'sl', 'Stop loss', hitEmailsByKey)}`
  : '');

// --- Dashboard stat cards (counts from the real signals, never hardcoded) ---
function statCards(signals) {
  const total = signals.length;
  const buys = signals.filter((s) => s.direction === 'BUY').length;
  const sells = signals.filter((s) => s.direction === 'SELL').length;
  const neutral = signals.filter((s) => s.direction !== 'BUY' && s.direction !== 'SELL').length;
  const bolt = '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><path d="M13 2 3 14h7l-1 8 10-12h-7l1-8z"/></svg>';
  const up = '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 17l6-6 4 4 8-8"/><path d="M14 7h7v7"/></svg>';
  const down = '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7l6 6 4-4 8 8"/><path d="M14 17h7v-7"/></svg>';
  const minus = '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M5 12h14"/></svg>';
  const card = (icon, iconCls, num, label) => `<div class="stat-card">
    <span class="stat-icon ${iconCls}">${icon}</span>
    <span class="stat-text"><span class="stat-num">${num}</span><span class="stat-label">${label}</span></span>
  </div>`;
  return `<section class="stat-grid">
    ${card(bolt, 'ic-green', total, 'TOTAL SIGNALS')}
    ${card(up, 'ic-green', buys, 'BUY')}
    ${card(down, 'ic-red', sells, 'SELL')}
    ${card(minus, 'ic-amber', neutral, 'NEUTRAL')}
  </section>`;
}

// --- Signal matrix: PAIR / D1 / H4 / H1. Only D1 ever has a signal (his
// signals are D1 only); H4/H1 always show "—". A D1 cell shows a neutral
// "Signal" pill only where an open signal exists for that pair — never a
// direction, never entry/TP/SL. Pairs with a signal posted today get a NEW tag.
function matrixSection(openByPair, newPairsToday) {
  const rows = PAIRS.map((p) => {
    const open = openByPair.get(p.pair);
    const isNew = newPairsToday.has(p.pair);
    const d1 = open
      ? '<span class="mx-pill"><span class="mx-dot"></span>Signal</span>'
      : '<span class="mx-empty">—</span>';
    const dash = '<span class="mx-empty">—</span>';
    return `<tr class="mx-row" data-pair="${esc(p.pair)}" data-has-signal="${open ? '1' : '0'}" data-new="${isNew ? '1' : ''}">
      <td><span class="mx-badge">${pairCode(p.pair)}</span><span class="mx-pair">${esc(p.pair)}</span>${isNew ? ' <span class="tag tag-new">NEW</span>' : ''}</td>
      <td>${d1}</td><td>${dash}</td><td>${dash}</td>
    </tr>`;
  }).join('');
  return `<section class="card matrix-card" id="matrix-view">
    <div class="matrix-wrap"><table class="matrix">
      <thead><tr><th>PAIR</th><th>D1</th><th>H4</th><th>H1</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>
    <p class="fine">D1 signals only — the H4 and H1 columns stay empty because every signal here is a daily (D1) signal. Tap a pair to open its price details; a pair with a NEW badge jumps straight to today's signal.</p>
  </section>`;
}

// --- Cards view: one card per pair, with live price and signal state.
function cardsSection(prices, openByPair, newPairsToday) {
  const priceByPair = Object.fromEntries(prices.map((p) => [p.pair, p]));
  const cards = PAIRS.map((p) => {
    const pr = priceByPair[p.pair];
    const open = openByPair.get(p.pair);
    const isNew = newPairsToday.has(p.pair);
    const up = pr && pr.changePct != null ? pr.changePct >= 0 : null;
    const change = pr && pr.changePct != null ? `${up ? '▲' : '▼'} ${Math.abs(pr.changePct).toFixed(2)}%` : '—';
    const state = open
      ? `<button class="btn btn-gold btn-small card-unlock" data-pair="${esc(p.pair)}">Signal available — $20</button>`
      : '<span class="card-nosig">No signal posted</span>';
    return `<div class="pair-card" data-pair="${esc(p.pair)}" data-new="${isNew ? '1' : ''}">
      <div class="pair-card-head"><span class="mx-badge">${pairCode(p.pair)}</span><span class="mx-pair">${esc(p.pair)}</span>${isNew ? ' <span class="tag tag-new">NEW</span>' : ''}</div>
      <div class="pair-card-price"><span data-live-price="${esc(p.pair)}">${fmtPrice(p.pair, pr ? pr.price : null)}</span>
      <span class="pair-change ${up === null ? '' : up ? 'up' : 'down'}" data-live-change="${esc(p.pair)}">${change}</span></div>
      ${state}
    </div>`;
  }).join('');
  return `<section class="card cards-card" id="cards-view" hidden><div class="cards-grid">${cards}</div></section>`;
}

// --- Performance Log: counts + one row per signal. Rows show pair, date and
// status only — never direction, entry, take profit, stop loss or RR.
// Open signals get an unlock button; finished signals show their outcome.
// Filter pills are by outcome (ALL / OPEN / WON / LOST): filtering by
// direction would reveal each pair's buy/sell, which stays hidden.
function logSection(signals) {
  const total = signals.length;
  const buys = signals.filter((s) => s.direction === 'BUY').length;
  const sells = signals.filter((s) => s.direction === 'SELL').length;
  const neutral = total - buys - sells;
  const shown = signals.slice(0, 50);
  const rows = shown.map((s, i) => {
    const isOpen = s.status === 'open';
    const statusTag = s.status === 'open' ? '<span class="tag tag-open">OPEN</span>'
      : s.status === 'won' ? '<span class="tag tag-won">WON</span>'
      : s.status === 'lost' ? '<span class="tag tag-lost">LOST</span>'
      : '<span class="tag tag-closed">CLOSED</span>';
    const action = isOpen
      ? `<button class="btn btn-gold btn-small log-unlock" data-pair="${esc(s.pair)}">Signal available — unlock for $20</button>`
      : '<span class="log-closed-note">Signal closed</span>';
    return `<div class="log-row" data-status="${s.status}">
      <span class="log-idx">${i + 1}</span>
      <span class="log-pair">${esc(s.pair)}</span>
      <span class="log-tf">D1</span>
      ${statusTag}
      <span class="log-date">${fmtLogTime(s.created_at)}</span>
      ${action}
    </div>`;
  }).join('');
  return `<section class="card log-card">
    <div class="log-head">
      <h2>Performance Log</h2>
      <p class="dash-sub">The full record — wins, losses, nothing removed.</p>
      <span class="log-badge">${total} signal${total === 1 ? '' : 's'}</span>
      <div class="log-filters">
        <button class="pill active" data-filter="all">ALL</button>
        <button class="pill" data-filter="open">OPEN</button>
        <button class="pill" data-filter="won">WON</button>
        <button class="pill" data-filter="lost">LOST</button>
      </div>
    </div>
    <div class="log-tiles">
      <div class="log-tile"><span class="log-tile-num num-buy">${buys}</span><span class="log-tile-label">BUY SIGNALS</span></div>
      <div class="log-tile"><span class="log-tile-num num-sell">${sells}</span><span class="log-tile-label">SELL SIGNALS</span></div>
      <div class="log-tile"><span class="log-tile-num num-neutral">${neutral}</span><span class="log-tile-label">NEUTRAL</span></div>
    </div>
    ${shown.length ? `<div class="log-rows">${rows}</div>${total > shown.length ? `<p class="fine">Showing the ${shown.length} most recent signals.</p>` : ''}` : '<p class="empty">No signals posted yet.</p>'}
  </section>`;
}

// --- Upcoming News Events / Economic Calendar: live events from Forex
// Factory's public calendar feed (see src/calendar.js). Rows show currency
// chip, impact pill, event name, time in UTC, forecast and previous —
// values come from the feed, never from sample data. If the feed is down
// the section says so instead of showing stale numbers as if they were live.
function calendarSection(cal) {
  const news = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#22c55e" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 22h16a2 2 0 0 0 2-2V4a2 2 0 0 0-2-2H8a2 2 0 0 0-2 2v16a2 2 0 0 1-2 2Zm0 0a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2"/><path d="M18 14h-8"/><path d="M15 18h-5"/><path d="M10 6h8v4h-8V6Z"/></svg>';
  const clock = '<svg class="cal-clock" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>';
  const flame = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="#ef4444" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.072-2.143-.224-4.054 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.153.433-2.294 1-3a2.5 2.5 0 0 0 2.5 2.5z"/></svg>';
  // Day + time in UTC (events span several days, so the weekday is shown).
  const fmtCalTime = (iso) => {
    const d = new Date(iso);
    const day = d.toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short' });
    const hm = d.toLocaleTimeString('en-US', { timeZone: 'UTC', hour: '2-digit', minute: '2-digit', hour12: false });
    return `${day} ${hm} UTC`;
  };
  const rows = cal.events.map((e) => {
    const impactCls = e.impact === 'High' ? 'impact-high' : e.impact === 'Medium' ? 'impact-medium' : 'impact-low';
    const impactIcon = e.impact === 'High' ? flame : '';
    const f = e.forecast ? esc(e.forecast) : '—';
    const p = e.previous ? esc(e.previous) : '—';
    return `<div class="cal-row">
      <div class="cal-top"><span class="cal-ccy">${esc(e.currency)}</span><span class="cal-impact ${impactCls}">${impactIcon}${e.impact.toLowerCase()}</span></div>
      <div class="cal-title">${esc(e.title)}</div>
      <div class="cal-meta">${clock} ${fmtCalTime(e.date)}&nbsp;&nbsp;F: ${f}&nbsp;&nbsp;P: ${p}</div>
    </div>`;
  }).join('');
  const body = !cal.ok
    ? '<p class="empty">Economic calendar temporarily unavailable — please check back shortly.</p>'
    : cal.events.length
      ? `<div class="cal-rows">${rows}</div>`
      : '<p class="empty">No USD, EUR or GBP events scheduled for the rest of this week.</p>';
  return `<h2 class="section-title">Upcoming News Events</h2>
<section class="card cal-card">
  <div class="cal-head"><span class="cal-head-title">${news} Economic Calendar</span><span class="cal-range">This week</span></div>
  ${body}
  <p class="fine">Source: Forex Factory economic calendar. Times in UTC.</p>
</section>`;
}

function sparklineSvg(points, up) {
  if (!points || points.length < 2) return '<span class="spark-empty">—</span>';
  const w = 90, h = 28, min = Math.min(...points), max = Math.max(...points);
  const range = max - min || 1;
  const step = w / (points.length - 1);
  const pts = points.map((v, i) => `${(i * step).toFixed(1)},${(h - 3 - ((v - min) / range) * (h - 6)).toFixed(1)}`).join(' ');
  const color = up === null ? '#9aa4b2' : up ? '#22c55e' : '#ef4444';
  return `<svg class="spark" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" aria-hidden="true"><polyline points="${pts}" fill="none" stroke="${color}" stroke-width="1.5"/></svg>`;
}

function layout(title, body) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} — Forex Pulse</title>
<meta name="theme-color" content="#0b1220">
<link rel="manifest" href="/manifest.webmanifest">
<link rel="icon" type="image/png" sizes="192x192" href="/icons/icon-192.png">
<link rel="apple-touch-icon" href="/icons/apple-touch-icon.png">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="4xPulse">
<link rel="stylesheet" href="/style.css">
</head>
<body>
<div class="wrap">${body}</div>
<script src="/app.js"></script>
</body>
</html>`;
}

function priceRow(p, isNew) {
  const up = p.changePct == null ? null : p.changePct >= 0;
  const cls = ['pair-row'];
  if (isNew) cls.push('pair-new');
  if (p.price == null) cls.push('pair-error');
  const change = p.changePct == null ? '—'
    : `${up ? '▲' : '▼'} ${Math.abs(p.changePct).toFixed(2)}%`;
  const badge = p.source === 'daily' ? '<span class="tag tag-daily">Daily rate</span>'
    : p.source === 'unavailable' ? '<span class="tag tag-error">Unavailable</span>' : '';
  const newBadge = isNew ? '<span class="tag tag-new">NEW</span>' : '';
  const detail = p.price == null
    ? '<div class="pair-detail">Price failed to load — please try Refresh.</div>'
    : `<div class="pair-detail">
        <span>Open <b>${fmtPrice(p.pair, p.open)}</b></span>
        <span>High <b>${fmtPrice(p.pair, p.dayHigh)}</b></span>
        <span>Low <b>${fmtPrice(p.pair, p.dayLow)}</b></span>
        <span>Prev close <b>${fmtPrice(p.pair, p.prevClose)}</b></span>
        ${isNew ? `<button class="linklike view-signal" data-pair="${esc(p.pair)}">View new signal →</button>` : ''}
      </div>`;
  return `<div class="${cls.join(' ')}" data-pair="${esc(p.pair)}" data-new="${isNew ? '1' : ''}" tabindex="0" role="button" aria-label="${esc(p.pair)} price details">
    <div class="pair-main">
      <span class="pair-name">${esc(p.pair)} ${newBadge} ${badge}</span>
      <span class="pair-price">${fmtPrice(p.pair, p.price)}</span>
      <span class="pair-change ${up === null ? '' : up ? 'up' : 'down'}">${change}</span>
      ${sparklineSvg(p.sparkline, up)}
    </div>
    ${detail}
  </div>`;
}

function signalCard(s, opts) {
  const { unlocked, livePips } = opts;
  // Locked signals never show direction (no BUY/SELL, no green/red hint).
  const locked = s.status === 'open' && !unlocked;
  const dirCls = locked ? '' : (s.direction === 'BUY' ? 'buy' : 'sell');
  const dirLabel = locked ? 'Signal available' : (s.direction === 'BUY' ? 'BUY signal' : 'SELL signal');
  const statusBadge = s.status === 'open' ? '' : `<span class="tag tag-${s.status}">${s.status.toUpperCase()}</span>`;
  let body;
  if (s.status === 'open' && unlocked) {
    body = `<div class="sig-levels">
      <span>Entry <b>${esc(s.entry)}</b></span>
      ${targetSpans(s)}
      <span>Stop loss <b>${esc(s.stop_loss)}</b></span>
      <span>Live pips <b class="${livePips == null ? '' : livePips >= 0 ? 'up' : 'down'}">${livePips == null ? '—' : (livePips >= 0 ? '+' : '') + livePips}</b></span>
    </div>
    ${prevLevelsBlock(s)}
    <p class="unlocked-note">Unlocked — paid $20.</p>`;
  } else if (s.status === 'open') {
    body = `<p class="locked-note">Entry, take profit and stop loss are locked until paid.</p>
    <button class="btn btn-gold unlock-btn" data-signal="${s.id}">Unlock today's decision — $20</button>
    <form class="order-form" data-signal="${s.id}" hidden>
      <input type="text" name="name" placeholder="Your name" required>
      <input type="email" name="email" placeholder="Your email" required>
      <button type="submit" class="btn btn-gold">Pay $20 with card</button>
      <p class="form-hint">You will be taken to secure Stripe Checkout. The signal unlocks automatically after payment and the details are emailed to you.</p>
    </form>`;
  } else {
    body = `<div class="sig-levels">
      <span>Entry <b>${esc(s.entry)}</b></span>
      <span>Take profit <b>${esc(s.take_profit)}</b></span>
      <span>Stop loss <b>${esc(s.stop_loss)}</b></span>
    </div>`;
  }
  return `<article class="signal-card ${dirCls}" id="signal-${s.id}" data-pair="${esc(s.pair)}" data-status="${s.status}">
    <div class="sig-head">
      <span class="sig-pair">${esc(s.pair)}</span>
      <span class="sig-dir ${dirCls}">${dirLabel}</span>
      ${statusBadge}
    </div>
    <p class="sig-posted">Posted: ${fmtTime(s.created_at)}</p>
    ${body}
  </article>`;
}

// --- MT4 Indicators: introduction, what each one does, and pricing.
// Copy follows the listing PDF (Forex Indicators — Listing & Pricing).
// Buy buttons are gated on the product's zip package being present in
// downloads/ — a product whose package is not published yet shows
// "Coming soon" and cannot start a checkout.
function indicatorsSection(avail) {
  // Per-product order-button labels (owner-approved copy, 2026-12-26);
  // the price still comes from each product's own priceLabel.
  const buttonLabels = { flr: 'Get FLR', fbpi: 'Get FBPI', bundle: 'Get both' };
  const buyForm = (product) => {
    if (!avail[product.id]) {
      return `<p><button class="btn btn-gold" disabled>Coming soon — ${product.priceLabel}</button></p>
      <p class="fine">The download file for this indicator has not been published yet — check back soon.</p>`;
    }
    return `<form class="indicator-order-form" data-product="${product.id}">
      <input type="text" name="name" placeholder="Your name" required>
      <input type="email" name="email" placeholder="Your email" required>
      <button type="submit" class="btn btn-gold">${buttonLabels[product.id]} — ${product.priceLabel}</button>
      <p class="form-hint">One-time purchase, no expiration date. You will be taken to secure Stripe Checkout. After payment, your download link is emailed to you and shown on the confirmation page.</p>
    </form>`;
  };
  const flr = indicators.PRODUCTS.flr;
  const fbpi = indicators.PRODUCTS.fbpi;
  const bundle = indicators.PRODUCTS.bundle;
  return `<section class="card" id="indicators">
  <h2>MT4 Indicators</h2>
  <p class="dash-sub">Two original MT4 indicators by DEUS. FLR finds the level. FBPI tells you whether the bigger picture is worth trading at all — and which way it points. Instruments, not toys: one payment, no expiration, licensed to the buyer only.</p>
  <p class="dash-sub">Built on institutional-grade analysis — the same methods professional trading desks rely on: session liquidity, key levels, volume profile, and top-down confirmation, engineered for MetaTrader 4.</p>
  <div class="ind-grid">
    <article class="ind-card">
      <h3>Forex Level Radar Pro</h3>
      <p class="fine">FLR-MT4-001 — Key Levels, Probabilities &amp; Session Dashboard</p>
      <img class="ind-shot" src="/flr-dashboard.png" alt="Forex Level Radar Pro dashboard box — key levels, touch probabilities and scoreboard" loading="lazy">
      <p>Forex Level Radar Pro puts the key levels that matter on one clean dashboard, with session context, touch probabilities, and a scoreboard — so you can see where price is and which level is most likely to be tested next, without drawing lines by hand all morning. Built for MT4 across 15 pairs. It is analytical only — it never places, modifies, or closes a trade.</p>
      <h4>What FLR shows</h4>
      <ul class="ind-list">
        <li>Key levels that matter, on one dashboard</li>
        <li>Touch probabilities, with a scoreboard</li>
        <li>Session context for the trading day</li>
      </ul>
      <h4>FLR is good for</h4>
      <ul class="ind-list">
        <li>Intraday planning and level-based entries</li>
        <li>Traders who watch multiple pairs at once</li>
        <li>Anyone who wants levels plus probability, not just lines</li>
      </ul>
      <p class="fine">Includes: MT4 proprietary indicator, 8 documents, 3 presets, Sample_Scoreboard.csv, and install guide.</p>
      <p class="ind-price">${flr.priceLabel} <span class="ind-per">one-time · launch price</span></p>
      ${buyForm(flr)}
    </article>
    <article class="ind-card">
      <h3>Forex Bigger Picture Intelligence System</h3>
      <p class="fine">FBPI-MT4-001 — 23-Layer Top-Down Framework &amp; Risk Dashboard</p>
      <img class="ind-shot" src="/fbpi-dashboard.png" alt="Forex Bigger Picture Intelligence dashboard box — market structure, sessions, volume and execution readiness" loading="lazy">
      <p>Forex Bigger Picture Intelligence is the top-down companion to FLR. Where FLR answers “which level?”, FBPI answers “should I be looking to trade at all — and in which direction does the bigger picture point?” FBPI works through a 23-layer framework in a single 600px dashboard, with a built-in risk framework. Like FLR, it is analytical only and never places a trade.</p>
      <h4>What FBPI does</h4>
      <ul class="ind-list">
        <li>23-layer top-down check, from context to execution readiness</li>
        <li>One clear bigger-picture view instead of scattered indicators</li>
        <li>Risk sizing and daily-loss guardrails in the workflow</li>
        <li>Single-file build — one file to install in MT4</li>
      </ul>
      <h4>FBPI is good for</h4>
      <ul class="ind-list">
        <li>Daily (D1) planning before the session</li>
        <li>Traders who overtrade and want a filter first</li>
        <li>Pairing with FLR: FBPI for direction, FLR for the level</li>
      </ul>
      <p class="fine">Includes: MT4 proprietary indicator (single-file build), 11 documents, 3 presets, sample CSVs, and install guide.</p>
      <p class="ind-price">${fbpi.priceLabel} <span class="ind-per">one-time · launch price</span></p>
      ${buyForm(fbpi)}
    </article>
    <article class="ind-card ind-bundle">
      <h3>Both instruments — FLR + FBPI</h3>
      <p>Bought together: $299 — $49 less than buying them separately.</p>
      <p class="fine">FLR-MT4-001 + FBPI-MT4-001</p>
      <p>Both indicators together: use FBPI for direction, FLR for the level. One payment, both downloads, licensed for your own use only.</p>
      <p><b>Included with the bundle:</b> the FLR - FBPI Cheat Sheet — the session system. Asian sets the range, London trades the Asian range, New York trades the London range.</p>
      <p class="ind-price">${bundle.priceLabel} <span class="ind-per">one-time · launch price</span> <span class="ind-save">Save $49 vs. buying separately</span></p>
      ${buyForm(bundle)}
    </article>
  </div>
  <div class="csb" id="cheat-sheet">
    <h3 class="csb-title">FLR - FBPI Cheat Sheet</h3>
    <p class="csb-sub">The session system — included with the bundle.</p>
    <img class="csb-photo" src="/flr-fbpi-cheat-sheet.jpg" alt="FLR - FBPI Cheat Sheet — the session board: Asian sets the range, London trades the Asian range, New York trades the London range" loading="lazy">
    <p class="csb-cap">ASIAN SETS THE RANGE · LONDON TRADES THE ASIAN RANGE · NEW YORK TRADES THE LONDON RANGE</p>
  </div>
  <style>
  .csb{background:#0a1e3c;border:1px solid #c9a227;border-radius:12px;padding:18px;margin:18px 0 4px;color:#eef2f9}
  .csb-title{color:#c9a227;margin:0 0 2px;font-size:1.3rem}
  .csb-sub{color:#aebdd4;margin:0 0 14px}
  .csb-photo{display:block;width:100%;height:auto;border:1px solid #c9a227;border-radius:8px}
  .csb-cap{color:#c9a227;font-family:ui-monospace,Menlo,Consolas,monospace;text-align:center;margin:12px 0 0;letter-spacing:.03em}
  </style>
  <div class="license-box">
    <h3>License terms</h3>
    <p>Copyright (C) 2026 DEUS. All rights reserved.</p>
    <p>Sold as a license for the buyer's own use only. The buyer may run the indicator on their own charts, but may NOT copy, share, repost, resell or redistribute it, in whole or in part, without DEUS's written permission. One-time purchase, no expiration date. MT4 proprietary indicator files only.</p>
  </div>
  <p class="fine"><b>Analytical only.</b> These tools analyse and display information. They do not place, modify, or close trades, and they are not financial advice.</p>
  <p class="fine"><b>MT4 only, history matters.</b> Requires MetaTrader 4. Load at least 100 days of H1 history; with too little history the dashboard correctly shows INSUFFICIENT DATA / DATA UNAVAILABLE.</p>
  <p class="fine"><b>Honest limits:</b> No live futures or economic-calendar feed; order book is unavailable in MT4, and order-flow figures are estimates.</p>
</section>`;
}

// --- Beginner tutorial: free spoken walkthrough for new traders, with
// the same lessons in print. The visitor picks: the assistant talks
// them through the 9 lessons by voice (spoken is the main one), or they
// read the written steps at their own pace. Both options live side by
// side in this section, with the email form right there either way.
// The written lessons are rendered from the same TUTORIAL_LESSONS in
// src/agent.js that the assistant speaks and the email sends — one
// source, so the three versions can never drift apart.
function tutorialSection() {
  const written = agent.TUTORIAL_LESSONS.map((l) => `<h3>Lesson ${l.n} — ${l.title}</h3><p>${l.body}</p>`).join('');
  return `<section class="card" id="tutorial">
  <h2>Learn Forex — Free Beginner Tutorial</h2>
  <p class="dash-sub">New to trading? Pick how you want it — listen or read. Both are free, and you can have the tutorial emailed either way.</p>
  <div style="display:flex;gap:12px;flex-wrap:wrap;margin:12px 0">
    <div style="flex:1;min-width:230px;border:1px solid var(--gold);border-radius:10px;padding:14px">
      <h3 style="color:var(--gold);margin:0 0 6px">Spoken walkthrough</h3>
      <p>The Forex Pulse assistant talks you through the 9 lessons by voice, one at a time.</p>
      <p><button type="button" class="btn btn-gold" id="tutorial-start-btn">Start the spoken tutorial</button></p>
    </div>
    <div style="flex:1;min-width:230px;border:1px solid var(--gold-dim);border-radius:10px;padding:14px">
      <h3 style="color:var(--gold);margin:0 0 6px">Written steps</h3>
      <p>The same 9 lessons in print — read them at your own pace.</p>
      <p><button type="button" class="btn" id="tutorial-read-btn">Read the written steps</button></p>
    </div>
  </div>
  <details id="tutorial-written">
    <summary>Read the written steps — all 9 lessons</summary>
    ${written}
  </details>
  <form class="tutorial-email-form" id="tutorial-email-form" novalidate>
    <label for="tutorial-email">Or get the full tutorial by email</label>
    <div class="alert-email-row">
      <input type="email" id="tutorial-email" name="email" placeholder="Your email" required autocomplete="email">
      <button type="submit" class="btn btn-gold">Email me the tutorial</button>
    </div>
    <p class="alert-status" id="tutorial-email-status" role="status"></p>
  </form>
  <p class="fine">Free. Your email is only used to send you the tutorial — it is never shared. Educational only, not financial advice. Trading involves risk.</p>
</section>`;
}

// --- Installable app (PWA, 2026-12-19): a slim banner at the very top
// of the homepage plus a permanent install button in the alerts
// section. Public homepage only — never on Owner pages. Both start
// hidden; public/app.js shows them only when the app can be installed
// and is not already installed, and hides them for good once it is.
// The banner line wording is the owner's exact choice.
function installBanner() {
  return `<div class="pwa-banner" id="pwa-banner" hidden>
  <button type="button" class="pwa-banner-main" id="pwa-banner-install">Get the Forex Pulse app for your phone or computer — tap to install</button>
  <button type="button" class="pwa-banner-close" id="pwa-banner-close" aria-label="Dismiss the app install banner">&times;</button>
</div>
<div class="pwa-ios-card" id="pwa-ios-card" hidden>
  <p class="pwa-ios-text">Tap the Share button, then &lsquo;Add to Home Screen&rsquo;.</p>
  <button type="button" class="pwa-ios-close" id="pwa-ios-close" aria-label="Close install instructions">&times;</button>
</div>`;
}

function installButtonRow() {
  return `<div class="pwa-install-row" id="pwa-install-row" hidden>
    <button type="button" class="btn btn-gold pwa-install-btn" id="pwa-install-btn">Install the 4xPulse app</button>
  </div>`;
}

// --- App install landing page (2026-12-19): the marketing link
// (4xpulse.com/app) the owner shares outside the website. Its only
// job is installing the app: icon, name, one invite line, ONE install
// button. The button runs on the same shipped install machinery —
// public/app.js (initAppLandingInstall) fires the captured install
// prompt on Android/Chrome and shows the same iOS instruction card on
// iPhone. When the app is already installed (or the page itself runs
// inside the installed app) the page says so and offers an "Open
// Forex Pulse" button instead. A plain link back to the homepage
// covers anyone who just wants the site. Lean by design: no pop-ups,
// no extra marketing, no risk disclaimer (not required here).
function appLandingPage() {
  const body = `<main class="app-landing">
  <img class="app-landing-icon" src="/icons/icon-512.png" alt="Forex Pulse app icon" width="120" height="120">
  <h1 class="app-landing-name">Forex Pulse</h1>
  <p class="app-landing-line">Get the Forex Pulse app on your home screen — live prices and daily D1 signals, one tap away.</p>
  <div class="app-landing-install" id="app-landing-install">
    <button type="button" class="btn btn-gold app-landing-btn" id="app-landing-install-btn">Install the 4xPulse app</button>
    <div class="pwa-ios-card app-landing-ios" id="app-landing-ios-card" hidden>
      <p class="pwa-ios-text">Tap the Share button, then &lsquo;Add to Home Screen&rsquo;.</p>
      <button type="button" class="pwa-ios-close" id="app-landing-ios-close" aria-label="Close install instructions">&times;</button>
    </div>
  </div>
  <div class="app-landing-installed" id="app-landing-installed" hidden>
    <p class="app-landing-installed-text">The Forex Pulse app is already installed on this device.</p>
    <a class="btn btn-gold app-landing-btn" href="/">Open Forex Pulse</a>
  </div>
  <p class="app-landing-continue"><a href="/">Continue to 4xpulse.com</a></p>
</main>`;
  return layout('Get the Forex Pulse app', body);
}

// --- Get signal alerts: the public signup box. Three options, and the
// visitor picks ONE — Telegram, Discord, or email. The alert only ever
// says a new signal has been posted; it never promises the signal
// itself, and never shows direction, entry, take profit or stop loss.
function alertsSection() {
  return `<section class="card" id="signal-alerts">
  <h2>Get signal alerts</h2>
  <p class="dash-sub">New D1 signals post Sunday through Thursday at 6:00 PM New York time. Pick one way to hear about it — we'll tell you when a new signal has been posted.</p>
  <div class="alert-options">
    <a class="btn alert-btn alert-telegram" href="https://t.me/forex_pulse_daily" target="_blank" rel="noopener">Telegram — join the channel</a>
    <a class="btn alert-btn alert-discord" href="https://discord.gg/CaYUYMrNx" target="_blank" rel="noopener">Discord — join the server</a>
    <form class="alert-email-form" id="alert-subscribe-form" novalidate>
      <label for="alert-email">Or get the alert by email</label>
      <div class="alert-email-row">
        <input type="email" id="alert-email" name="email" placeholder="Your email" required autocomplete="email">
        <button type="submit" class="btn btn-gold">Sign up for alerts</button>
      </div>
      <p class="alert-status" id="alert-subscribe-status" role="status"></p>
    </form>
  </div>
  ${installButtonRow()}
  <p class="fine">One alert per new signal, only when a signal posts. The alert says only that a new signal has been posted and links back here — it never names the pair, and the direction, entry, take profit and stop loss stay locked until purchase ($20 per signal).</p>
</section>`;
}

// --- Landing-page assistant widget (public page only — never on Owner
// pages). Plain chat box in the bottom corner; the assistant answers from
// the public information on this page and never shows locked signal data.
function agentWidget() {
  return `<div class="fp-agent" id="fp-agent">
  <button class="fp-agent-toggle" id="fp-agent-toggle" aria-expanded="false" aria-controls="fp-agent-panel">Ask Forex Pulse</button>
  <div class="fp-agent-panel" id="fp-agent-panel" hidden>
    <div class="fp-agent-head"><span>Forex Pulse assistant</span><span class="fp-agent-head-btns"><button class="fp-agent-voice" id="fp-agent-voice" aria-label="Read replies aloud" aria-pressed="true" title="Read replies aloud">Voice on</button><button class="fp-agent-close" id="fp-agent-close" aria-label="Close chat">&times;</button></span></div>
    <div class="fp-agent-face"><span class="fp-agent-avatar-wrap" id="fp-agent-avatar-wrap"><img class="fp-agent-avatar" id="fp-agent-avatar" src="data:image/jpeg;base64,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" alt="Forex Pulse assistant"><span class="fp-agent-mouth" id="fp-agent-mouth" aria-hidden="true"></span></span><span class="fp-agent-face-text"><strong>Forex Pulse assistant</strong><span class="fp-agent-state" id="fp-agent-state">Ready to help</span></span><button type="button" class="fp-agent-test" id="fp-agent-test">Test voice</button></div>
    <div class="fp-agent-body" id="fp-agent-body"></div>
    <div class="fp-agent-chips" id="fp-agent-chips"></div>
    <form class="fp-agent-form" id="fp-agent-form">
      <input type="text" id="fp-agent-input" placeholder="Ask about signals or indicators&hellip;" autocomplete="off" maxlength="500">
      <button type="button" class="fp-agent-mic" id="fp-agent-mic" aria-label="Speak your question" title="Speak your question">Mic</button>
      <button type="submit" class="btn btn-gold fp-agent-send">Send</button>
    </form>
    <div class="fp-agent-lead">
      <button type="button" class="fp-agent-lead-toggle" id="fp-agent-lead-toggle">Have a question about the 6 PM signal update? Leave your contact</button>
      <form class="fp-agent-lead-form" id="fp-agent-lead-form" hidden>
        <input type="text" id="fp-agent-lead-input" placeholder="Email or Telegram handle (e.g. @yourname)" autocomplete="off" maxlength="120">
        <select id="fp-agent-lead-reason" aria-label="Why are you leaving your contact?">
          <option value="signal_5pm">I have a question about the 6 PM signal update</option>
          <option value="unanswered">My question wasn't answered</option>
          <option value="other">Something else</option>
        </select>
        <button type="submit" class="btn btn-gold fp-agent-lead-send">Leave contact</button>
        <p class="fp-agent-lead-status" id="fp-agent-lead-status" role="status"></p>
      </form>
      <p class="fp-agent-lead-note">Our team will get back to you shortly. No signal is promised — a signal's direction, entry, take profit and stop loss stay locked until it is bought for $20.</p>
    </div>
    <p class="fp-agent-note">Answers come from the public information on this page. Tap Mic to speak your question, or Voice to hear replies read aloud. Test voice checks your sound.</p>
  </div>
</div>`;
}

// --- Free download card: 4xPulse 20 Pip Challenge (Excel) -----------------
// The site's first free offer (owner order 2026-12-19). Sits in the
// homepage intro directly under the Profit Calculator preview image,
// inside the same width/border as that image (see .challenge-card in
// style.css). Minimal on purpose — heading, FREE marking, one download
// button, fine print; no preview image. The button downloads the
// workbook straight from the public route — no gate of any kind.
function challengeCard() {
  return `<div class="card challenge-card">
  <h2>4xPulse 20 Pip Challenge (Excel) — FREE</h2>
  <p><a class="btn btn-gold" href="/downloads/4xpulse-20-pip-challenge.xlsx" download>4xPulse 20 Pip Challenge — free, click to download</a></p>
  <p class="fine">The workbook shows mathematical projections only. The figures are not guaranteed income. Trading forex carries risk.</p>
</div>`;
}

// --- Free download card: 4XP Tools ----------------------------------------
// Second free offer (owner order 2026-12-29). Sits in the homepage intro
// directly under the 20 Pip Challenge card, in the same width/border
// family (.challenge-card). The heading is the owner's wording. The
// button downloads the 4XP Tools page straight from the public route —
// no gate of any kind.
function xpToolsCard() {
  return `<div class="card challenge-card">
  <h2>Know your risk before entry</h2>
  <p>4XP Tools — a risk &amp; position-size calculator and a daily drawdown tracker in one page. Know your size and your room left before you enter.</p>
  <p><a class="btn btn-gold" href="/downloads/4xp-tools.html" download>4XP Tools — free, click to download</a></p>
  <p class="fine">Planning tools only — not financial advice. Trading carries risk.</p>
</div>`;
}

// --- Subscription card: 4xPulse Monthly Subscription ----------------------
// The $199/month all-signals plan (owner order 2026-12-20). Sits in the
// homepage intro directly under the 20 Pip Challenge card, inside the
// same width/border family (see .subscription-card in style.css), in
// the same right-column offers stack. The wording is the owner's
// approved copy — do not reword. The form mirrors the indicator order
// forms: name + email, then Stripe Checkout in subscription mode
// (POST /api/subscribe, wired in public/app.js). The $20-per-signal
// purchase above it is unchanged — this sits alongside it.
function subscriptionCard() {
  return `<div class="card subscription-card" id="subscribe">
  <h2>4xPulse Monthly Subscription — $199 a month</h2>
  <p>Every D1 signal, unlocked. Signals post Sunday–Thursday at 6 PM New York time and go straight to your email — no $20 per signal, no checkout each day. Bought one at a time, a full month runs about $400. Subscribe and it's $199.</p>
  <form class="subscribe-form" id="subscribe-form">
    <input type="text" name="name" placeholder="Your name" required>
    <input type="email" name="email" placeholder="Your email" required>
    <button type="submit" class="btn btn-gold">Subscribe — $199/month</button>
    <p class="form-hint">You will be taken to secure Stripe Checkout. Your subscription activates automatically after payment and your personal subscriber link is emailed to you.</p>
  </form>
  <p class="fine">Renews monthly. Cancel anytime — your access runs to the end of the month you've paid for. Trading forex carries risk.</p>
</div>`;
}

// --- Course card: 20 Pips a Day — The 4xPulse D1 Method Course -----------
// The $97 one-time course package (owner-approved 2026-12-23, wording
// approved verbatim by him — do not reword). Sits in the homepage intro
// directly under the subscription card, in the same offers stack and
// card family (see .course-card in style.css). The form mirrors the
// subscription and indicator order forms: name + email, then Stripe
// Checkout (POST /api/course-orders, wired in public/app.js). One
// package: the course app (with its downloadable offline copy) and the
// course book together. Education only — the copy says exactly that.
function courseCard() {
  return `<div class="card course-card">
  <h2>20 Pips a Day — The 4xPulse D1 Method Course</h2>
  <p>Ten lessons that teach the 4xPulse daily-chart method: start with the daily chart, line up your timeframes, make the decision at the 5 PM New York close, and manage risk by the rules. You get the course app — with its downloadable offline copy — and the course book together. One package, yours to keep.</p>
  <form class="course-order-form" id="course-order-form">
    <input type="text" name="name" placeholder="Your name" required>
    <input type="email" name="email" placeholder="Your email" required>
    <button type="submit" class="btn btn-gold">Get the course — $97</button>
    <p class="form-hint">One-time purchase, no expiration date. You will be taken to secure Stripe Checkout. After payment, your download link is emailed to you and shown on the confirmation page.</p>
  </form>
  <p class="fine">Education only. This course teaches a method; it does not include live signals. Trading forex carries risk, and results are not guaranteed.</p>
</div>`;
}


// --- Introduction to MT4 card (owner order 2026-12-30) -------------------
// Free beginner download: an original plain-language, interactive
// introduction to MetaTrader 4 (not the manual's text). Sits directly
// under the MT4 Bridge section, right above Tech Support, at the same
// full width as the Bridge section so it stays in proportion — the
// owner's placement reasoning: a visitor who reads it may not need
// Tech Support, and if they do, it is right there. The button
// downloads the page from the public route — no gate of any kind.
function mt4IntroSection() {
  return `<section class="card" id="mt4-intro">
  <h2>Introduction to MT4</h2>
  <p>A plain, step-by-step introduction to MetaTrader 4 for beginners — the windows, the charts, placing and managing a trade, and indicators and Expert Advisors. Tick each step off as you do it on your own MT4.</p>
  <p><a class="btn btn-gold" href="/downloads/introduction-to-mt4.html" download>Introduction to MT4 — free, click to download</a></p>
  <p class="fine">Education only — not financial advice. Trading carries risk.</p>
</section>`;
}

// --- 4xPulse MT4 Bridge section (owner-approved copy, 2026-12-27
// draft; announcement placed 2026-12-27, sales wiring added the same
// night at the owner's order — the OWN IT door carries the standard
// order form and turns live on its own when the package zip is
// published in downloads/, like every other product on this page).
// Copy is verbatim from the approved draft; do not reword.
function bridgeSection(avail) {
  return `<section class="card" id="bridge">
  <h2>4xPulse MT4 Bridge</h2>
  <p class="dash-sub"><b>The original bridge that works outside MetaTrader.</b></p>
  <p><b>The MT4 Bridge carries all the work — it takes the Forex Pulse D1 signal and performs it in Stealth Mode.</b></p>
  <p>Your trading desk does not have to live inside the terminal. The 4xPulse MT4 Bridge is a full desk in your browser — sessions, news countdowns, world clocks, 23 markets — that sends real orders into your MT4: BUY, SELL, CLOSE, with your entry, your stop, and up to three take-profit targets, lots split across the targets for you. An entry away from the market becomes a pending order at your exact price. Run it through your own small server, or with no server at all. No cloud account. No middleman. Your machine, your broker, your call.</p>
  <p>It works directly with the rest of 4xPulse. The day's D1 signal hands you the entry, the stop and the targets — load those levels into the Bridge and send them into your MT4 exactly as given. Working the 20 Pip Challenge? The built-in 20-Pip Target sets your size, your stop and your target for the day's trade. And subscribers get the Bridge free with the membership — every D1 signal that lands can go straight through it.</p>
  <p><b>Auto Entry — members only.</b> Members receive the signal straight into their Bridge automatically, where it waits for their decision — it never trades on its own. Press Release and the signal is released to your MT4 as the trade, at the signal's entry, stop and targets. Press Discard and nothing happens. The call is always yours.</p>
  <img class="ind-shot" src="/bridge-dashboard.png" alt="4xPulse MT4 Bridge dashboard — sessions, world clocks, markets and the Send Order panel (partial view, blocked for IP security)" loading="lazy">
  <ul class="ind-list">
    <li>BUY, SELL, CLOSE from any browser — the order lands in MT4 in about a second</li>
    <li>Exact levels, not just pips: entry, stop loss, TP1 / TP2 / TP3 — one order per target, same stop, split automatically</li>
    <li>Two built-in methods: the D1 Starter builds the plan from yesterday's candle; the 20-Pip Target sets size, stop and target for you</li>
    <li>Works with a server or with NO server — the direct-folder way needs nothing but the page and MT4</li>
    <li>Licensed to your own MT4 accounts (up to three) — the robot file is made for you and starts on no one else's account</li>
    <li style="color:#00ff00">Stealth Mode: your stop loss and take-profit levels never reach your broker — the robot holds them and closes the trade itself. Add it for $99, or free with membership.</li>
  </ul>
  <div class="ind-grid">
    <article class="ind-card">
      <h3>Own it — $699</h3>
      <p class="ind-price">$499 <span class="ind-per">one-time · founding price</span></p>
      <p>One payment. No subscription. No cloud. No middleman. You own it. Your robot never expires.</p>
      ${avail.bridge ? `<form class="indicator-order-form" data-product="bridge">
        <input type="text" name="name" placeholder="Your name" required>
        <input type="email" name="email" placeholder="Your email" required>
        <button type="submit" class="btn btn-gold">Get the Bridge — $499</button>
        <p class="form-hint">One-time purchase, founding price (list $699). You will be taken to secure Stripe Checkout. After payment, your package download is emailed to you and shown on the confirmation page. Your robot file is built for your own MT4 account numbers and emailed to you — after payment, enter your account numbers on your download page.</p>
      </form>` : `<p><button class="btn btn-gold" disabled>Coming soon — $499</button></p>
      <p class="fine">The download file for this product has not been published yet — check back soon.</p>`}
    </article>
    <article class="ind-card">
      <h3>With membership — free</h3>
      <p class="ind-price">$199/mo <span class="ind-per">in the monthly subscription</span></p>
      <p>Every D1 signal, plus the Bridge, licensed while your membership runs, renewed monthly.</p>
      <p>Auto Entry included — members only. The signal arrives in your Bridge automatically and waits for your Release or Discard.</p>
      <p><a class="btn btn-gold" href="#subscribe">Free with membership</a></p>
    </article>
    <article class="ind-card ind-bundle">
      <h3>Add Stealth Mode — $99</h3>
      <p class="ind-price">$99 <span class="ind-per">one-time · Bridge add-on</span></p>
      <p>For Bridge owners. With Stealth Mode on, your stop loss and your take-profit levels are never sent to your broker — the robot holds them and closes the trade itself. After payment, enter your MT4 account number on your download page and your Stealth token is created there on the spot. Members: Stealth Mode is already included free with your membership — mint your token on your Bridge page.</p>
      <form class="indicator-order-form" data-product="stealth">
        <input type="text" name="name" placeholder="Your name" required>
        <input type="email" name="email" placeholder="Your email" required>
        <button type="submit" class="btn btn-gold">Add Stealth Mode — $99</button>
        <p class="form-hint">One-time purchase. You will be taken to secure Stripe Checkout.</p>
      </form>
    </article>
  </div>
  <p class="fine">An execution tool, not a signal service and not financial advice. It places the orders you send — the decisions stay yours. Requires an MT4 account and a Windows computer or VPS to run the robot. Full install guide included; most traders are set up inside the hour.</p>
</section>`;
}

function supportSection() {
  let idx = 0;
  const groups = SUPPORT_FAQ.map((g) => {
    const opts = g.items.map((it) => `<option value="${idx++}">${esc(it.q)}</option>`).join('');
    return `<optgroup label="${esc(g.section)}">${opts}</optgroup>`;
  }).join('');
  return `<section class="card" id="support">
  <h2>Tech Support — MT4 &amp; Bridge Installation</h2>
  <p>Stuck on an MT4 or Bridge installation? Choose your problem below. The answers are for customers — unlock them with the token from your purchase email. Not a customer yet, or still stuck? Leave your name, your email and your question — we get back to you within 24 hours.</p>
  <label class="support-label" for="support-problem">Choose your problem</label>
  <select id="support-problem">
    <option value="">Choose your problem…</option>
    ${groups}
  </select>
  <div class="support-answer" id="support-answer" hidden></div>
  <div class="support-unlock" id="support-unlock">
    <input type="text" id="support-token" placeholder="Your purchase token or link (from your purchase email)" autocomplete="off" maxlength="300">
    <button type="button" class="btn btn-gold" id="support-unlock-btn">Unlock the answers</button>
    <p class="form-hint" id="support-unlock-status" role="status"></p>
  </div>
  <p><button type="button" class="btn btn-gold" id="support-toggle">Tech Support</button></p>
  <form class="support-form" id="support-form" hidden>
    <input type="text" id="support-name" placeholder="Your name" autocomplete="name" maxlength="80">
    <input type="email" id="support-email" placeholder="Your email" autocomplete="email" maxlength="120">
    <textarea id="support-message" placeholder="What are you installing, and where did it stop?" rows="4" maxlength="500"></textarea>
    <button type="submit" class="btn btn-gold">Send to Tech Support</button>
    <p class="form-hint" id="support-status" role="status"></p>
  </form>
</section>`;
}

function publicPage({ prices, updatedAt, signals, summary, winLoss, newPairsToday, unlockedIds, priceByPair, calendar, indicatorAvailability }) {
  const openSignals = signals.filter((s) => s.status === 'open');
  const filterOptions = ['All pairs', ...PAIRS.map((p) => p.pair)]
    .map((p) => `<option value="${esc(p)}">${esc(p)}</option>`).join('');
  const priceRows = prices.map((p) => priceRow(p, newPairsToday.has(p.pair))).join('');
  const signalCards = openSignals.length
    ? openSignals.map((s) => signalCard(s, {
        unlocked: unlockedIds.has(s.id),
        livePips: pipsFor(s, priceByPair[s.pair]),
      })).join('')
    : '<p class="empty">No decisions posted yet today. The next update lands at 6:00 PM New York time.</p>';
  const openByPair = new Map();
  for (const s of openSignals) if (!openByPair.has(s.pair)) openByPair.set(s.pair, s);

  const todayNew = summary.newToday;
  const summaryNewList = todayNew.length
    ? `<ul>${todayNew.map((s) => `<li>${esc(s.pair)} — new signal</li>`).join('')}</ul>`
    : '<p>No new signals posted today yet.</p>';
  const summaryOpen = summary.openToday.length
    ? `<ul>${summary.openToday.map((s) => unlockedIds.has(s.id) ? `<li>${esc(s.pair)} ${s.direction} — <b class="${s.pips == null ? '' : s.pips >= 0 ? 'up' : 'down'}">${s.pips == null ? '—' : (s.pips >= 0 ? '+' : '') + s.pips} pips</b></li>` : `<li>${esc(s.pair)}</li>`).join('')}</ul>`
    : '<p>No open signals.</p>';
  const summaryResolved = summary.resolvedToday.length
    ? `<ul>${summary.resolvedToday.map((s) => `<li>${esc(s.pair)} — ${s.status === 'won' ? 'Won' : 'Lost'}</li>`).join('')}</ul>`
    : '<p>Nothing won or lost today.</p>';

  return layout('Forex Pulse', `
${installBanner()}
<header class="dash-head">
  <div class="dash-brand">
    <span class="logo-mark"><svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#22c55e" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12h4l3-8 4 16 3-8h6"/></svg></span>
    <span class="brand-text"><span class="brand-name">Forex Pulse</span><span class="brand-sub">SIGNAL</span></span>
  </div>
  <a class="dash-icon" href="#signals" aria-label="Go to signals"><svg width="22" height="22" viewBox="0 0 24 24" fill="#22c55e" aria-hidden="true"><path d="M13 2 3 14h7l-1 8 10-12h-7l1-8z"/></svg></a>
</header>

<section class="dash-intro">
  <p class="dash-label">Signal Dashboard</p>
  <h1 class="dash-title">One decision a day. Made on the daily chart.</h1>
  <p class="dash-sub">Daily D1 signals on 16 pairs — posted Sunday to Thursday at 6 PM New York time. $20 per signal.</p>
  <p class="bonus-note">Get the Forex Pulse Profit Calculator — a $49 value — free when you purchase your first $20 signal.</p>
  <p class="bonus-desc">A 240-day Excel planner — set your lot size, risk and pips per day, and it projects your balance day by day, so you can see the compounding picture before you trade it.</p>
  <img class="calc-preview" src="data:image/png;base64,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" alt="Preview of the Forex Pulse Profit Calculator — a 240-day Excel planner showing the balance projection table" loading="lazy">
  <p class="bonus-note">New here? Start free — the 20 Pip Challenge teaches the standard before you spend a dollar.</p>
<div class="offer-row">
${challengeCard()}
${xpToolsCard()}
</div>
<div class="offer-row">
${subscriptionCard()}
${courseCard()}
</div>
  <div class="intro-actions">
    <div class="view-toggle">
      <button class="view-btn active" data-view="matrix">Matrix</button>
      <button class="view-btn" data-view="cards">Cards</button>
    </div>
    <button type="button" class="tutorial-toggle-btn" id="tutorial-open-btn">Forex Tutorial</button>
  </div>
</section>

${statCards(signals)}

<section class="card">
  <div class="section-head">
    <h2>Live prices</h2>
    <div class="price-meta">
      <span id="last-updated">Last updated: ${fmtTime(updatedAt)}</span>
      <button id="refresh-btn" class="btn btn-small">Refresh</button>
    </div>
  </div>
  <div id="price-list">${priceRows}</div>
  <p class="fine">Prices refresh every 30 minutes. Pairs marked “Daily rate” use the daily reference rate, not a live tick.</p>
  <p class="fine">Pairs flashing with a NEW badge have a new signal available for purchase today — tap the flashing pair to view it.</p>
</section>

${matrixSection(openByPair, newPairsToday)}
${cardsSection(prices, openByPair, newPairsToday)}

<section class="card" id="signals">
  <h2>Today's decisions</h2>
  <p class="d1-note">This is a D1 signal — a day signal only. All trades must be made in the D1 signal trend. H4, H1, M30 or M15 entries must be made in the D1 signal trend.</p>
  <div class="signals-toolbar">
    <label>Filter by pair:
      <select id="pair-filter">${filterOptions}</select>
    </label>
    <span class="winloss">Past results — Won: ${winLoss.won} — Lost: ${winLoss.lost}</span>
  </div>
  <div id="signal-list">${signalCards}</div>
</section>

${alertsSection()}

${tutorialSection()}

${indicatorsSection(indicatorAvailability || {})}

${bridgeSection(indicatorAvailability || {})}

${mt4IntroSection()}

${supportSection()}

${logSection(signals)}

${calendarSection(calendar || { events: [], ok: false })}

<section class="card summary-card">
  <h2>Today — ${esc(summary.dateLabel)}</h2>
  <p><b>${todayNew.length} new today</b> — ${summary.buysToday} buys, ${summary.sellsToday} sells</p>
  ${summaryNewList}
  <h3>Open signals</h3>
  ${summaryOpen}
  <h3>Won / lost today</h3>
  ${summaryResolved}
  <p class="d1-reminder">D1 day signals only — all entries must follow the D1 trend.</p>
</section>

<footer class="site-foot">
  <p class="fine">Prices may be delayed. This app is for tracking your own signals — it is not financial advice.</p>
  <p class="fine"><b>Risk Disclaimer:</b> Trading foreign exchange on margin carries a high level of risk and may not be suitable for all investors. The high degree of leverage can work against you as well as for you. Before deciding to trade, you should carefully consider your investment objectives, level of experience, and risk appetite. The possibility exists that you could sustain a loss of some or all of your initial investment, and you should not invest money that you cannot afford to lose. You should be aware of all the risks associated with trading and seek advice from an independent, suitably licensed financial advisor if you have any doubts. The signals, indicators, and information provided on this website are for informational purposes only and do not constitute financial, investment, legal, or tax advice. We do not provide personalized trading advice or trade recommendations. Past performance of any trading system or signal is not necessarily indicative of future results. There are no guarantees that you will achieve profits or avoid losses. Any information provided should be independently verified, and you are solely responsible for your own research, due diligence, and risk assessment before entering any trade. To the fullest extent permitted by law, Forex Pulse, its founder, and its affiliates shall not be held liable for any direct, indirect, incidental, or consequential damages arising from your use of the information provided on this website.</p>
  <p class="owner-link"><a href="#support">Tech Support</a> · <a href="/owner">Owner</a></p>
</footer>

${agentWidget()}`);
}

function ownerLoginPage(error) {
  return layout('Owner login', `
<header class="site-head"><h1 class="brand">Forex Pulse</h1></header>
<section class="card narrow">
  <h2>Owner access</h2>
  ${error ? `<p class="error">${esc(error)}</p>` : ''}
  <form method="post" action="/owner/login">
    <label>Passcode<br><input type="password" name="passcode" autocomplete="current-password" required></label>
    <button type="submit" class="btn btn-gold">Open Owner view</button>
  </form>
  <p><a href="/">← Back to storefront</a></p>
</section>`);
}

function indicatorOrderRow(o) {
  const product = indicators.PRODUCTS[o.product];
  const emailCell = o.email_status === 'sent' ? 'Sent ✓'
    : o.email_status === 'not_configured' ? '<span class="error">Not sent — no email service connected</span>'
    : o.email_status === 'failed' ? `<span class="error">Failed: ${esc(o.email_error || '')}</span>`
    : 'Pending';
  const manual = (o.email_status === 'failed' || o.email_status === 'not_configured') && o.status === 'paid'
    ? `<div class="manual-send"><b>Send manually:</b> download link — /download/${esc(o.access_token)} for ${esc(o.buyer_email)}.</div>` : '';
  return `<tr>
    <td>#${o.id}</td><td>${esc(product ? product.name : o.product)}</td>
    <td>${esc(o.buyer_name)}<br><span class="fine">${esc(o.buyer_email)}</span></td>
    <td>${o.status}</td><td>$${(o.amount_cents / 100).toFixed(2)}</td>
    <td>${emailCell}${manual}</td>
    <td>${fmtTime(o.created_at)}</td>
    <td>${o.status === 'paid' ? `<a href="/download/${esc(o.access_token)}">Download page</a>` : ''}${o.status === 'paid' && o.email_status !== 'sent'
      ? `<form method="post" action="/owner/indicator-orders/${o.id}/resend"><button class="btn btn-small">Resend email</button></form>` : ''}</td>
  </tr>`;
}

function courseOrderRow(o) {
  const emailCell = o.email_status === 'sent' ? 'Sent ✓'
    : o.email_status === 'not_configured' ? '<span class="error">Not sent — no email service connected</span>'
    : o.email_status === 'failed' ? `<span class="error">Failed: ${esc(o.email_error || '')}</span>`
    : 'Pending';
  const manual = (o.email_status === 'failed' || o.email_status === 'not_configured') && o.status === 'paid'
    ? `<div class="manual-send"><b>Send manually:</b> download link — /course/${esc(o.access_token)} for ${esc(o.buyer_email)}.</div>` : '';
  return `<tr>
    <td>#${o.id}</td><td>${esc(course.PRODUCT.name)}</td>
    <td>${esc(o.buyer_name)}<br><span class="fine">${esc(o.buyer_email)}</span></td>
    <td>${o.status}</td><td>$${(o.amount_cents / 100).toFixed(2)}</td>
    <td>${emailCell}${manual}</td>
    <td>${fmtTime(o.created_at)}</td>
    <td>${o.status === 'paid' ? `<a href="/course/${esc(o.access_token)}">Download page</a>` : ''}${o.status === 'paid' && o.email_status !== 'sent'
      ? `<form method="post" action="/owner/course-orders/${o.id}/resend"><button class="btn btn-small">Resend email</button></form>` : ''}${o.status === 'pending'
      ? `<form method="post" action="/owner/course-orders/${o.id}/delete"><button class="btn btn-small">Delete</button></form>` : ''}</td>
  </tr>`;
}

// --- Five Nine Entry drafts (Owner view only) ------------------------------
// Drafts the MT4 indicator sent in. Private: nothing here is ever rendered
// on a public page. Every field is shown so the owner can read the whole
// record before deciding. Publishing keeps the site rule — D1 only, and
// only a pair the public page already carries; a draft outside either
// rule says plainly why it cannot be published instead of offering the
// button. Owner's call (2026-12-17): waiting drafts stay up front in
// this same box; published is the record, tucked at the bottom of the
// box under a closed history line he can open, never deleted (TP3
// still needs it). Discard deletes a draft for good — no discarded
// pile is shown anywhere.
function fiveNineDraftsSection(drafts, autoPublishOn) {
  const all = drafts || [];
  // Auto-publish switch (owner's order, 2026-12-30): a persistent
  // on/off setting he controls here. ON — each new draft publishes
  // itself the moment it arrives (the ingest route does it, through
  // the same gates and announce as the Publish click). OFF — the
  // original behaviour: drafts wait for Publish or Discard.
  const autoBlock = autoPublishOn
    ? `<div class="manual-send" style="margin-bottom:10px">
      <p><b>Auto-publish is ON</b> — each new draft publishes itself the moment it arrives, with no Publish click. It stays on until you turn it off.</p>
      <form method="post" action="/owner/five-nine-entry/auto-publish"><input type="hidden" name="auto_publish" value="off"><button class="btn btn-small">Turn auto-publish off</button></form>
    </div>`
    : `<div class="manual-send" style="margin-bottom:10px">
      <p><b>Auto-publish is OFF</b> — drafts wait here for your Publish or Discard click. Nothing posts by itself.</p>
      <form method="post" action="/owner/five-nine-entry/auto-publish"><input type="hidden" name="auto_publish" value="on"><button class="btn btn-small btn-gold">Turn auto-publish on</button></form>
    </div>`;
  const row = (d) => {
    const block = fiveNine.publishBlockReason(d);
    const status = d.status === 'published' ? `Published${d.signal_id ? ` (signal #${d.signal_id})` : ''}`
      : 'Draft';
    const actions = d.status === 'draft'
      ? `${block ? `<p class="fine"><b>Cannot publish:</b> ${esc(block)}</p>`
          : `<form method="post" action="/owner/five-nine-entry/${d.id}/publish" style="display:inline"><button class="btn btn-small btn-gold">Publish signal</button></form>`}
      <form method="post" action="/owner/five-nine-entry/${d.id}/discard" style="display:inline" onsubmit="return confirm('Discard this draft? It will be deleted for good.')"><button class="btn btn-small">Discard</button></form>`
      : '';
    return `<div class="manual-send" style="margin-bottom:10px">
      <p><b>${esc(d.pair)} ${esc(d.timeframe)} — ${esc(d.direction)}</b>${d.rank ? ` · Rank ${esc(d.rank)}` : ''} · <b>${esc(status)}</b></p>
      <div class="sig-levels">
        <span>Opening price <b>${esc(d.opening_price)}</b></span>
        <span>Opening time <b>${esc(d.opening_time)} broker time</b></span>
        <span>Stop loss <b>${esc(d.stop_loss)}</b></span>
        <span>Renko dot <b>${esc(d.renko_dot)}</b></span>
        <span>Renko dot time <b>${esc(d.renko_dot_time)} broker time</b></span>
        <span>TP1 <b>${esc(d.tp1)}</b></span>
        <span>TP2 <b>${esc(d.tp2)}</b></span>
        <span>TP3 <b>${esc(fiveNine.tp3Label(d))}</b></span>
      </div>
      <p class="fine">Record ${esc(d.client_id)} · received ${fmtTime(d.created_at)} · last updated ${fmtTime(d.updated_at)} (New York)</p>
      ${actions}
    </div>`;
  };
  const waiting = all.filter((d) => d.status === 'draft');
  const history = all.filter((d) => d.status === 'published');
  // The history line is always visible at the bottom of this box, even
  // at 0 published, so the owner can see where published records go.
  const body = `${waiting.length ? waiting.map(row).join('')
      : history.length ? '<p class="empty">No drafts waiting.</p>'
      : '<p class="empty">No Five Nine Entry drafts yet.</p>'}
  <details>
    <summary style="cursor:pointer;font-weight:700">Published history (${history.length}) — tap to open</summary>
    ${history.length ? history.map(row).join('') : '<p class="empty">No published records yet.</p>'}
  </details>`;
  return `<section class="card">
  <h2>Five Nine Entry drafts (${waiting.length} waiting)</h2>
  ${autoBlock}
  <p class="fine">Drafts sent by the Five Nine Entry indicator. Owner-only — a draft is never shown to customers until it is published. Read the record, then publish it or discard it. A D1 draft for any of the 16 pairs on the public page can be published; a non-D1 draft is kept here for you to read and says why it cannot be published. A published draft posts exactly like a signal you type in — locked at $20, NEW badge, and the pair-only notice. Its TP3 can still update from the indicator, but its published levels never change, and only you close it (Mark won / Mark lost / Close) — price never closes it automatically. Discard deletes a draft for good; published records stay under Published history at the bottom of this box.</p>
  ${body}
</section>`;
}

// --- Closing emails ---------------------------------------------------------
// Removed (owner order, 2026-12-21): closing a signal by hand no longer
// emails its buyers, so there is no closing-email section anymore. The
// result shows in the public Performance Log; that is the only place a
// customer learns it.

// --- TP3 close recommendations (Owner view only) --------------------------
function tp3RecommendationsSection(rows, ownerEmails) {
  const body = (rows || []).map((r) => {
    const floorState = r.tp2_floor_reached
      ? `reached at ${esc(r.tp2_floor_price)} (${esc(r.tp2_floor_time)} broker time)`
      : fiveNine.tp2FloorArmed(r.signal_direction, r.signal_tp2, r.signal_tp3_price)
        ? `armed at TP2 ${esc(r.signal_tp2)}`
        : 'not armed (TP3 at or before TP2; next-cycle fallback only if held)';
    const releaseWords = { tp2_floor: 'TP2 floor', next_cycle: 'next D1 posting cycle', no_replacement: 'no same-pair replacement', manual_emergency: 'emergency manual release' }[r.release_reason];
    const myOwner = (ownerEmails || []).filter((e) => e.recommendation_id === r.id);
    const ownerRows = myOwner.map((e) => `<div class="fine">${esc(e.recipient)}: ${e.status === 'sent' ? '<b>Sent ✓</b>'
      : e.status === 'failed' ? `<span class="error"><b>Failed — not sent</b>${e.last_error ? `: ${esc(e.last_error)}` : ''}</span>`
      : `<span class="error"><b>Pending — not sent</b>${e.last_error ? ` (${esc(e.last_error)})` : ''}</span>`} · ${e.attempts} attempt${e.attempts === 1 ? '' : 's'} ${e.status !== 'sent' ? `<form method="post" action="/owner/tp3-recommendation-owner-emails/${e.id}/resend" style="display:inline"><button class="btn btn-small">Resend</button></form>` : ''}</div>`).join('');
    const ownerEmail = r.status === 'ready'
      ? `<p class="fine"><b>Owner email (private, to you only):</b>${myOwner.length ? '' : ' <span class="error">Pending — not sent (owner email not configured)</span>'}</p>${ownerRows}<form method="post" action="/owner/tp3-recommendations/${r.id}/owner-email/resend"><button class="btn btn-small">Resend unsent Owner email</button></form>`
      : `<p class="fine"><b>Owner email (private, to you only):</b> not sent — ${r.status === 'cancelled' ? 'this recommendation was cancelled before release' : 'it sends only when this recommendation is released'}.</p>`;
    return `<div class="manual-send" style="margin-bottom:10px">
      <p><b>${esc(r.signal_pair)} (signal #${r.signal_id}) — ${esc(r.status.toUpperCase())}</b></p>
      ${r.hold_reason ? `<p class="fine"><b>Owner only:</b> ${esc(r.hold_reason)}</p>` : ''}
      ${r.recheck_at ? `<p class="fine">${r.status === 'held' ? 'Auto-release, next cycle at the latest (earlier on a valid TP2 floor if armed)' : 'Recheck'}: ${fmtTime(r.recheck_at)} (New York)</p>` : ''}
      <p class="fine"><b>Owner only — TP2 floor:</b> ${floorState}</p>
      ${releaseWords ? `<p class="fine"><b>Owner only — released by:</b> ${esc(releaseWords)}</p>` : ''}
      <p class="fine">Customer notification: none — no buyer or subscriber email is sent on a release (owner order, 2026-12-21). Results show in the public Performance Log.</p>
      ${ownerEmail}
      ${(r.status === 'held' || r.status === 'queued') ? `<form method="post" action="/owner/tp3-recommendations/${r.id}/release"><button class="btn btn-small btn-gold">Emergency release/send now</button></form>` : ''}
    </div>`;
  }).join('');
  return `<section class="card">
  <h2>TP3 close recommendations</h2>
  <p class="fine">The Sender carries the TP3 event here. On release the site records the release and sends one private Owner email to each of your configured Owner addresses — even with no paid buyers — and NO email to buyers or subscribers: a customer email about a TP3 or flip would tell them the pair finished, and they could ride the reversal without paying for the next signal (owner order, 2026-12-21). Customers see the result in the public Performance Log. A TP3 recommendation is never posted to the public Telegram or Discord. A same-pair replacement draft or newer open same-pair signal holds it here and auto-releases it on whichever comes first: a valid TP2-floor event from MT4 (armed only when TP3 finished beyond TP2 in the profit direction) or the next D1 posting cycle (the first Sunday–Thursday 6:00 PM New York posting moment at least 12 hours after the hold). TP3 at or before TP2 uses the next-cycle fallback only. No involvement from you is required. The button is emergency manual release only. Sunday–Thursday 5:30–7:00 PM New York, an event with no replacement yet visible is queued and rechecked at 7:00 PM; a floor reached while queued is recorded here privately, never sends early, and releases at that recheck if a replacement exists. Pending or failed Owner email has NOT sent.</p>
  ${(rows || []).length ? body : '<p class="empty">No TP3 close recommendations yet.</p>'}
</section>`;
}

// --- Monthly subscribers (Owner view only) ---------------------------------
// The $199/month plan's subscriber rows (src/db.js subscribers). Access
// label mirrors the one access rule (db.subscriberHasAccess): active
// while the Stripe subscription is active, or cancelled with paid time
// left — it runs to the end of the paid month, then stops. Resend link
// re-sends the welcome email (personal link + calculator link if
// granted + manage link); Revoke ends access on the site at once and
// asks Stripe to cancel. Owner-only — never on a public page.
function subscribersSection(subscribers) {
  const rows = subscribers || [];
  const accessLabel = (s) => {
    if (s.status === 'revoked') return 'Revoked';
    if (s.status === 'active' || s.status === 'trialing') return 'Active';
    if (s.current_period_end && new Date(s.current_period_end).getTime() > Date.now()) {
      return `Access until ${fmtTime(s.current_period_end)}`;
    }
    return 'Ended';
  };
  const body = rows.map((s) => `<tr>
    <td>${esc(s.email)}</td>
    <td>${esc(s.status)}</td>
    <td>${accessLabel(s)}</td>
    <td>${s.current_period_end ? fmtTime(s.current_period_end) : '—'}</td>
    <td>${s.calculator_granted ? 'Yes' : 'No'}</td>
    <td>${s.welcome_email_status === 'sent' ? 'Sent ✓'
      : s.welcome_email_status === 'not_configured' ? '<span class="error">Not sent — no email service connected</span>'
      : s.welcome_email_status === 'failed' ? `<span class="error">Failed: ${esc(s.welcome_email_error || '')}</span>`
      : 'Pending'}</td>
    <td><form method="post" action="/owner/subscribers/${s.id}/resend-link" style="display:inline"><button class="btn btn-small">Resend link</button></form>
      ${s.status !== 'revoked' ? `<form method="post" action="/owner/subscribers/${s.id}/revoke" style="display:inline" onsubmit="return confirm('Revoke this subscriber\\'s access now? This also asks Stripe to cancel the subscription.')"><button class="btn btn-small btn-danger">Revoke</button></form>` : ''}</td>
  </tr>`).join('');
  return `<section class="card">
  <h2>Monthly subscribers — $199 plan (${rows.length})</h2>
  <p class="fine">Subscribers to the 4xPulse Monthly Subscription. Owner-only: this list is never shown anywhere public. Each subscriber gets every new signal by email while their access is live, plus a personal link that unlocks the site. Access runs to the end of the month they paid for after a cancel, then stops. Resend link sends the welcome email again (personal link, calculator link if granted, manage link). Revoke ends site access immediately and asks Stripe to cancel the subscription.</p>
  ${rows.length ? `<table class="tbl"><thead><tr><th>Email</th><th>Status</th><th>Access</th><th>Period end</th><th>Calculator granted</th><th>Welcome email</th><th>Actions</th></tr></thead><tbody>${body}</tbody></table>` : '<p class="empty">No monthly subscribers yet.</p>'}
</section>`;
}

// --- Affiliates (Owner view only) -------------------------------------------
// The referral program's record (src/db.js listReferralAffiliates):
// one row per member who has brought in at least one paid subscriber
// through their referral link, with the free months those referrals
// earned. Owner-only — never on a public or member page.
function affiliatesSection(affiliates) {
  const rows = affiliates || [];
  const body = rows.map((a) => `<tr>
    <td>${esc(a.referrer_email)}</td>
    <td>${esc(a.paid_referrals)}</td>
    <td>${esc(a.free_months)}</td>
  </tr>`).join('');
  return `<section class="card">
  <h2>Affiliates — referral rewards (${rows.length})</h2>
  <p class="fine">One free month is added to a member's membership for each new paid subscriber who joined through that member's referral link. Free months stack with no cap. Owner-only: this list is never shown anywhere public.</p>
  ${rows.length ? `<table class="tbl"><thead><tr><th>Referring member</th><th>Paid referrals</th><th>Free months granted</th></tr></thead><tbody>${body}</tbody></table>` : '<p class="empty">No referral rewards yet.</p>'}
</section>`;
}

function ownerPage({ signals, orders, indicatorOrders, courseOrders, leads, alertSubscribers, subscribers, affiliates, pairStats, todayPairStats, dailySummary, storeHealth, smtpConfigured, fiveNineDrafts, fiveNineAutoPublish, tp3Recommendations, tp3RecommendationOwnerEmails, levelHitEmails, appAnnouncements, supportMasterToken, stealthMasterToken, robotBuilds, notice, error }) {
  const hitEmailsByKey = {};
  for (const e of levelHitEmails || []) {
    const k = `${e.signal_id}:${e.level}`;
    (hitEmailsByKey[k] = hitEmailsByKey[k] || []).push(e);
  }
  const pairOptions = PAIRS.map((p) => `<option value="${esc(p.pair)}">${esc(p.pair)}</option>`).join('');
  // Last app announcement per channel (app_announcements rows, latest
  // first per channel — see db.getLatestAppAnnouncements). Shown under
  // the Announce the app button so the outcome of the last press —
  // posted, not configured, or failed — is on the record.
  const appAnn = appAnnouncements || {};
  const appAnnLine = (label, row) => {
    if (!row) return '';
    const when = `${fmtTime(row.created_at)} (New York)`;
    if (row.status === 'sent') return `<p class="fine">${label}: <b>Posted</b> — ${when}</p>`;
    if (row.status === 'not_configured') return `<p class="fine">${label}: <b>Not configured</b> — ${when}</p>`;
    return `<p class="fine">${label}: <b>Failed</b> — ${when}${row.error ? ` — ${esc(String(row.error).slice(0, 160))}` : ''}</p>`;
  };
  const openSignals = signals.filter((s) => s.status === 'open');
  const history = signals.filter((s) => s.status !== 'open');
  const signalRow = (s, isOpen) => `<tr>
    <td>${esc(s.pair)}</td><td class="${s.direction === 'BUY' ? 'up' : 'down'}">${s.direction}</td>
    <td>${esc(s.entry)}</td><td>${esc(targetText(s))}${isOpen ? hitTrackingLine(s, hitEmailsByKey) : ''}</td><td>${esc(s.stop_loss)}</td>
    <td>${s.status}</td><td>${fmtTime(s.created_at)}</td>
    <td>${isOpen ? `
      <form method="post" action="/owner/signals/${s.id}/close" style="display:inline"><button class="btn btn-small">Close</button></form>
      <form method="post" action="/owner/signals/${s.id}/won" style="display:inline"><button class="btn btn-small">Mark won</button></form>
      <form method="post" action="/owner/signals/${s.id}/lost" style="display:inline"><button class="btn btn-small">Mark lost</button></form>` : ''}
      <form method="post" action="/owner/signals/${s.id}/delete" style="display:inline" onsubmit="return confirm('Delete this signal?')"><button class="btn btn-small btn-danger">Delete</button></form>
    </td></tr>`;
  const orderRow = (o) => {
    const sig = signals.find((s) => s.id === o.signal_id);
    const emailCell = o.email_status === 'sent' ? 'Sent ✓'
      : o.email_status === 'not_configured' ? '<span class="error">Not sent — no email service connected</span>'
      : o.email_status === 'failed' ? `<span class="error">Failed: ${esc(o.email_error || '')}</span>`
      : 'Pending';
    const manual = (o.email_status === 'failed' || o.email_status === 'not_configured') && sig
      ? `<div class="manual-send"><b>Send manually:</b> To ${esc(o.buyer_email)} — ${esc(sig.pair)} ${sig.direction}, entry ${esc(sig.entry)}, ${esc(targetText(sig))}, SL ${esc(sig.stop_loss)}, posted ${fmtTime(sig.created_at)}.</div>` : '';
    return `<tr>
      <td>#${o.id}</td><td>${esc(o.signal_pair)} ${esc(o.signal_direction)}</td>
      <td>${esc(o.buyer_name)}<br><span class="fine">${esc(o.buyer_email)}</span></td>
      <td>${o.status}</td><td>$${(o.amount_cents / 100).toFixed(2)}</td>
      <td>${emailCell}${manual}</td>
      <td>${fmtTime(o.created_at)}</td>
      <td>${o.status === 'paid' && o.email_status !== 'sent'
        ? `<form method="post" action="/owner/orders/${o.id}/resend"><button class="btn btn-small">Resend email</button></form>` : ''}</td>
    </tr>`;
  };
  return layout('Owner — Forex Pulse', `
<header class="site-head"><h1 class="brand">Forex Pulse</h1><p class="tagline">Owner view</p></header>
${notice ? `<p class="notice">${esc(notice)}</p>` : ''}
${error ? `<p class="error">${esc(error)}</p>` : ''}
${smtpConfigured ? '' : '<p class="error">Email is not configured (no SMTP settings). Buyer confirmation emails will NOT send automatically — use the manual details in Orders.</p>'}

<section class="card">
  <h2>Store health</h2>
  ${storeHealth ? `<p class="fine">Checked ${fmtTime(storeHealth.generatedAt)} (New York). A warning here means a buyer could hit the problem before you hear about it — fix the item, then reload this page to re-check.</p>
  <table class="tbl"><thead><tr><th>Check</th><th>Status</th><th>Detail</th></tr></thead><tbody>
  ${storeHealth.checks.map((c) => `<tr><td>${esc(c.label)}</td><td>${c.status === 'ok' ? '<span class="tag tag-won">OK</span>' : '<span class="tag tag-lost">Needs attention</span>'}</td><td>${esc(c.detail)}</td></tr>`).join('')}
  </tbody></table>` : '<p class="empty">Store health check unavailable — try reloading this page.</p>'}
</section>

<section class="card">
  <h2>Announce the app</h2>
  <p class="fine">Post the app install link to your Telegram channel and your Discord announcements — one fixed message, sent only when you press the button below. Every press is a new post and is recorded, with the last result shown under the button. Owner-only: this block never appears on a public page.</p>
  <form method="post" action="/owner/announce-app" onsubmit="return confirm('Post the app link to Telegram and Discord now?')"><button class="btn" type="submit">Post app link to Telegram & Discord</button></form>
  ${appAnn.telegram || appAnn.discord ? appAnnLine('Telegram', appAnn.telegram) + appAnnLine('Discord', appAnn.discord) : '<p class="fine">No app announcement posted yet.</p>'}
</section>

${fiveNineDraftsSection(fiveNineDrafts, fiveNineAutoPublish)}

<section class="card">
  <h2>Daily summary — ${esc((dailySummary || {}).dateLabel || '')}</h2>
  <p><b>${(dailySummary ? dailySummary.newToday.length : 0)} new today</b> — ${dailySummary ? dailySummary.buysToday : 0} buys, ${dailySummary ? dailySummary.sellsToday : 0} sells · ${dailySummary ? dailySummary.openToday.length : 0} still open</p>
  ${(() => {
    const todayEntries = Object.entries(todayPairStats || {}).sort(([a], [b]) => a.localeCompare(b));
    if (!todayEntries.length) return '<p class="empty">No signals finished today yet — per-pair win/loss for today will appear here once signals are marked won or lost.</p>';
    const wonToday = todayEntries.reduce((n, [, t]) => n + t.won, 0);
    const lostToday = todayEntries.reduce((n, [, t]) => n + t.lost, 0);
    return `<p class="fine">Finished today, by pair (won or lost only — open signals do not count): <b>${wonToday} won / ${lostToday} lost</b>.</p>
  <table class="tbl"><thead><tr><th>Pair</th><th>Won</th><th>Lost</th></tr></thead><tbody>
  ${todayEntries.map(([pair, t]) => `<tr><td>${esc(pair)}</td><td>${t.won}</td><td>${t.lost}</td></tr>`).join('')}
  </tbody></table>`;
  })()}
</section>

<section class="card">
  <h2>Performance by pair</h2>
  <p class="fine">Win/loss from finished signals only (won or lost) — open signals do not count. This is the track record by pair, over time.</p>
  ${(pairStats || []).length ? `<table class="tbl"><thead><tr><th>Pair</th><th>Won</th><th>Lost</th><th>Win rate</th><th>Finished</th><th>Today</th></tr></thead><tbody>
  ${pairStats.map((p) => {
    const rate = p.finished ? Math.round((p.won / p.finished) * 100) : 0;
    const today = (todayPairStats || {})[p.pair];
    const todayLabel = today ? `${today.won} won / ${today.lost} lost` : '—';
    return `<tr><td>${esc(p.pair)}</td><td>${p.won}</td><td>${p.lost}</td><td>${rate}%</td><td>${p.finished}</td><td>${todayLabel}</td></tr>`;
  }).join('')}
  </tbody></table>` : '<p class="empty">No finished signals yet — win/loss by pair will appear here once signals are marked won or lost.</p>'}
</section>

<section class="card">
  <h2>Tech Support — master token</h2>
  <p class="fine">Your master key for the Tech Support answers on the storefront. Paste it into the "Unlock the answers" box in the Tech Support section and all 59 answers open — the same replies you send customers. Owner-only: never share it; it opens the answers without a purchase. Ask Jett to rotate it if it ever gets out.</p>
  <p><code>${esc(supportMasterToken || '')}</code></p>
  <h2>Leads</h2>
  <p class="fine">Visitors who left an email address or Telegram handle through Ask Forex Pulse — because the assistant could not answer them, or because they have a question about the 6 PM signal update. Owner-only: leads are never shown anywhere public. Reply to the visitor yourself; nothing here promises a signal.</p>
  ${(leads || []).length ? `<table class="tbl"><thead><tr><th>Contact</th><th>Type</th><th>Reason</th><th>Left</th><th>Status</th><th>Actions</th></tr></thead><tbody>
  ${leads.map((l) => `<tr>
    <td>${esc(l.contact)}${l.note ? `<br><span class="fine">${esc(l.note)}</span>` : ''}</td>
    <td>${esc(l.contact_type)}</td>
    <td>${l.reason === 'signal_5pm' ? 'Has a question about the 6 PM signal update' : l.reason === 'unanswered' ? 'Question not answered' : 'Other'}</td>
    <td>${fmtTime(l.created_at)}</td>
    <td>${l.status === 'contacted' ? 'Contacted' : 'New'}</td>
    <td>${l.status === 'new' ? `<form method="post" action="/owner/leads/${l.id}/contacted" style="display:inline"><button class="btn btn-small">Mark contacted</button></form>` : ''}
      <form method="post" action="/owner/leads/${l.id}/delete" style="display:inline" onsubmit="return confirm('Delete this lead?')"><button class="btn btn-small btn-danger">Delete</button></form></td>
  </tr>`).join('')}
  </tbody></table>` : '<p class="empty">No leads yet.</p>'}
</section>

<section class="card">
  <h2>Stealth Mode — master token &amp; minting</h2>
  <p class="fine">Your Stealth master token for the 4xPulse MT4 Bridge robot: it activates Stealth Mode on ANY MT4 account. Owner-only: never share it and never give it to a customer — customers get their own token, minted per account. This token is computed fresh each time this page loads and is stored nowhere.</p>
  <p><code>${esc(stealthMasterToken || '')}</code></p>
  <h3>Mint a customer token</h3>
  <p class="fine">For support cases — customers normally mint their own token on their download page. Purchase: the $99 add-on token, never expires. Member: free while the membership runs; the month is the token's last valid month (YYYYMM).</p>
  <form method="post" action="/owner/stealth-mint">
    <input type="text" name="account" placeholder="MT4 account number" inputmode="numeric" required>
    <select name="kind">
      <option value="P">Purchase ($99)</option>
      <option value="M">Member (free with membership)</option>
    </select>
    <input type="text" name="month" placeholder="Member only: last valid month, e.g. 202701" inputmode="numeric">
    <button class="btn btn-small" type="submit">Mint token</button>
  </form>
</section>

<section class="card">
  <h2>Robot builds</h2>
  <p class="fine">Personal Executor robot builds queued from the Bridge download page and the member Bridge page (auto-compile delivery). The worker on the VPS picks queued jobs up over the signed compile API, builds each robot for the customer's own MT4 accounts, and the site emails it — the .ex4 is never hosted here. Account numbers are masked to the last four digits on this page; the full numbers go only to the worker API. A FAILED build emails you and emails the customer nothing.</p>
  ${(robotBuilds || []).length ? `<table class="tbl"><thead><tr><th>Job</th><th>Customer</th><th>Kind</th><th>Accounts</th><th>Status</th><th>Queued</th><th>Finished</th></tr></thead><tbody>
  ${(robotBuilds || []).map((j) => `<tr>
    <td>#${j.id}</td>
    <td>${esc(j.email)}</td>
    <td>${j.kind === 'member' ? 'Member' : 'Purchase'}</td>
    <td>${(j.accounts || []).map(maskAccount).join(', ') || '—'}</td>
    <td>${j.status === 'done' ? '<span class="tag tag-won">DONE</span>' : j.status === 'failed' ? `<span class="tag tag-lost">FAILED</span>${j.fail_reason ? `<br><span class="fine">${esc(j.fail_reason)}</span>` : ''}` : 'Queued'}</td>
    <td>${fmtTime(j.created_at)}</td>
    <td>${j.completed_at ? fmtTime(j.completed_at) : '—'}</td>
  </tr>`).join('')}
  </tbody></table>` : '<p class="empty">No robot builds yet.</p>'}
</section>

<section class="card">
  <h2>Signal alert subscribers (${(alertSubscribers || []).filter((s) => s.active).length} active)</h2>
  <p class="fine">Visitors who signed up for an email alert when a new signal posts — from the "Get signal alerts" box on the storefront. Owner-only: subscriber emails are never shown anywhere public. When a signal posts, each active subscriber gets one short email saying only that a new signal has been posted — the email never names the pair — with a link to the storefront, and the same email is copied to admin@4xpulse.com for the owner (that address is not a subscriber row and is not listed here). Unsubscribe keeps the record (a re-subscribe reactivates it); delete removes the row.</p>
  ${(alertSubscribers || []).length ? `<table class="tbl"><thead><tr><th>Email</th><th>Signed up</th><th>Status</th><th>Actions</th></tr></thead><tbody>
  ${alertSubscribers.map((s) => `<tr>
    <td>${esc(s.email)}</td>
    <td>${fmtTime(s.created_at)}</td>
    <td>${s.active ? 'Active' : 'Unsubscribed'}</td>
    <td>${s.active
      ? `<form method="post" action="/owner/alert-subscribers/${s.id}/unsubscribe" style="display:inline"><button class="btn btn-small">Unsubscribe</button></form>`
      : `<form method="post" action="/owner/alert-subscribers/${s.id}/resubscribe" style="display:inline"><button class="btn btn-small">Resubscribe</button></form>`}
      <form method="post" action="/owner/alert-subscribers/${s.id}/delete" style="display:inline" onsubmit="return confirm('Delete this subscriber?')"><button class="btn btn-small btn-danger">Delete</button></form></td>
  </tr>`).join('')}
  </tbody></table>` : '<p class="empty">No alert subscribers yet.</p>'}
</section>

${subscribersSection(subscribers)}

${affiliatesSection(affiliates)}

<section class="card">
  <h2>New Buy Signal</h2>
  <form method="post" action="/owner/signals" class="signal-form">
    <input type="hidden" name="direction" value="BUY">
    <label>Pair <select name="pair">${pairOptions}</select></label>
    <label>Entry <input type="number" step="any" name="entry" required></label>
    <label>Take profit <input type="number" step="any" name="take_profit" required></label>
    <label>Stop loss <input type="number" step="any" name="stop_loss" required></label>
    <button type="submit" class="btn btn-buy">New Buy Signal</button>
  </form>
</section>

<section class="card">
  <h2>New Sell Signal</h2>
  <form method="post" action="/owner/signals" class="signal-form">
    <input type="hidden" name="direction" value="SELL">
    <label>Pair <select name="pair">${pairOptions}</select></label>
    <label>Entry <input type="number" step="any" name="entry" required></label>
    <label>Take profit <input type="number" step="any" name="take_profit" required></label>
    <label>Stop loss <input type="number" step="any" name="stop_loss" required></label>
    <button type="submit" class="btn btn-sell">New Sell Signal</button>
  </form>
</section>

<section class="card">
  <h2>Open signals (${openSignals.length})</h2>
  <p class="fine">For an open Five Nine Entry signal, the live price is tracked against TP1, TP2 and the stop loss: under the signal you will see each level marked HIT with the first time the price touched it (New York), or "not hit". The first hit of a level also sends one email to your configured Owner addresses — its status shows under the signal, and a pending or failed email has NOT sent. Tracking only — a hit never closes the signal and never emails a buyer. You still close it yourself with Mark won, Mark lost or Close.</p>
  ${openSignals.length ? `<table class="tbl"><thead><tr><th>Pair</th><th>Dir</th><th>Entry</th><th>TP</th><th>SL</th><th>Status</th><th>Posted</th><th>Actions</th></tr></thead><tbody>${openSignals.map((s) => signalRow(s, true)).join('')}</tbody></table>` : '<p class="empty">No open signals.</p>'}
  <h3 class="subhead">History</h3>
  ${history.length ? `<table class="tbl"><thead><tr><th>Pair</th><th>Dir</th><th>Entry</th><th>TP</th><th>SL</th><th>Status</th><th>Posted</th><th>Actions</th></tr></thead><tbody>${history.map((s) => signalRow(s, false)).join('')}</tbody></table>` : '<p class="empty">No finished signals yet.</p>'}
</section>

<section class="card">
  <h2>Orders</h2>
  ${orders.length ? `<table class="tbl"><thead><tr><th>Order</th><th>Signal</th><th>Buyer</th><th>Status</th><th>Amount</th><th>Confirmation email</th><th>Placed</th><th></th></tr></thead><tbody>${orders.map(orderRow).join('')}</tbody></table>` : '<p class="empty">No orders yet.</p>'}
</section>

${tp3RecommendationsSection(tp3Recommendations, tp3RecommendationOwnerEmails)}

<section class="card">
  <h2>Indicator orders</h2>
  ${(indicatorOrders || []).filter((o) => o.product !== 'bridge').length ? `<table class="tbl"><thead><tr><th>Order</th><th>Product</th><th>Buyer</th><th>Status</th><th>Amount</th><th>Download email</th><th>Placed</th><th></th></tr></thead><tbody>${(indicatorOrders || []).filter((o) => o.product !== 'bridge').map(indicatorOrderRow).join('')}</tbody></table>` : '<p class="empty">No indicator orders yet.</p>'}
</section>

<section class="card">
  <h2>Bridge orders</h2>
  ${(indicatorOrders || []).filter((o) => o.product === 'bridge').length ? `<table class="tbl"><thead><tr><th>Order</th><th>Product</th><th>Buyer</th><th>Status</th><th>Amount</th><th>Download email</th><th>Placed</th><th></th></tr></thead><tbody>${(indicatorOrders || []).filter((o) => o.product === 'bridge').map(indicatorOrderRow).join('')}</tbody></table>` : '<p class="empty">No Bridge orders yet.</p>'}
</section>

<section class="card">
  <h2>Course orders</h2>
  ${(courseOrders || []).length ? `<table class="tbl"><thead><tr><th>Order</th><th>Product</th><th>Buyer</th><th>Status</th><th>Amount</th><th>Download email</th><th>Placed</th><th></th></tr></thead><tbody>${(courseOrders || []).map(courseOrderRow).join('')}</tbody></table>` : '<p class="empty">No course orders yet.</p>'}
</section>

<p><a href="/">← Back to storefront</a> · <a href="/owner/logout">Lock Owner view</a></p>`);
}

function successPage({ order, signal, emailSent, isFirstPurchase }) {
  if (!order || !signal) {
    return layout('Payment', `<section class="card narrow"><h2>Payment</h2><p>We could not confirm this payment. If you paid, the unlock email is on its way — otherwise please try again from the signal page.</p><p><a href="/">← Back to Forex Pulse</a></p></section>`);
  }
  const dir = signal.direction === 'BUY' ? 'BUY signal' : 'SELL signal';
  return layout('Signal unlocked', `<section class="card narrow">
  <h2>Payment received — signal unlocked</h2>
  <p>Your $20 payment was received. Here is your unlocked signal:</p>
  <table class="tbl"><tbody>
    <tr><td><b>Pair</b></td><td>${esc(signal.pair)}</td></tr>
    <tr><td><b>Direction</b></td><td>${dir}</td></tr>
    <tr><td><b>Entry price</b></td><td>${esc(signal.entry)}</td></tr>
    ${targetRows(signal)}
    <tr><td><b>Stop loss</b></td><td>${esc(signal.stop_loss)}</td></tr>
    <tr><td><b>Posted</b></td><td>${fmtTime(signal.created_at)}</td></tr>
  </tbody></table>
  ${prevLevelsBlock(signal, 'rows')}
  <p>${emailSent ? 'A confirmation email with these details was sent to ' + esc(order.buyer_email) + '.' : 'Save this page — your unlock link was also emailed to you if email is configured.'}</p>
  <p>Your unlock link (bookmark it): <a href="/unlock/${esc(order.access_token)}">View this signal any time</a></p>
  ${isFirstPurchase ? calculatorBonusBlock(order.access_token) : ''}
  <p><a href="/">← Back to Forex Pulse</a></p>
</section>`);
}

function unlockPage({ order, signal, isFirstPurchase }) {
  if (!order || !signal || order.status !== 'paid') {
    return layout('Unlock', `<section class="card narrow"><h2>Signal not unlocked</h2><p>This link does not match a paid order. If you paid $20 for this signal, check your confirmation email for the correct link.</p><p><a href="/">← Back to Forex Pulse</a></p></section>`);
  }
  const dir = signal.direction === 'BUY' ? 'BUY signal' : 'SELL signal';
  return layout('Your unlocked signal', `<section class="card narrow">
  <h2>Your unlocked signal</h2>
  <table class="tbl"><tbody>
    <tr><td><b>Pair</b></td><td>${esc(signal.pair)}</td></tr>
    <tr><td><b>Direction</b></td><td>${dir}</td></tr>
    <tr><td><b>Entry price</b></td><td>${esc(signal.entry)}</td></tr>
    ${targetRows(signal)}
    <tr><td><b>Stop loss</b></td><td>${esc(signal.stop_loss)}</td></tr>
    <tr><td><b>Posted</b></td><td>${fmtTime(signal.created_at)}</td></tr>
  </tbody></table>
  ${prevLevelsBlock(signal, 'rows')}
  ${isFirstPurchase ? calculatorBonusBlock(order.access_token) : ''}
  <p><a href="/">← Back to Forex Pulse</a></p>
</section>`);
}

// First-purchase bonus block, shown only when the order is the buyer's
// first-ever paid signal order (isFirstPurchase, checked server-side):
// the Forex Pulse Profit Calculator, free with the first $20 signal
// (a $49 value). The link is token-gated (/calculator/:token) and the
// server re-checks the first-purchase rule before serving the file, so
// a repeat buyer never sees this block — or the file — again.
function calculatorBonusBlock(token) {
  return `
  <h3>Your free bonus: Forex Pulse Profit Calculator (a $49 value)</h3>
  <p>Because this is your first signal purchase, the Forex Pulse Profit Calculator is yours free — a $49 value. Project your trading income over 240 trading days: change the starting balance, risk, stop loss and pips, and the whole sheet recalculates.</p>
  <p><a class="btn btn-gold" href="/calculator/${esc(token)}">Download the Forex Pulse Profit Calculator</a></p>
  <p class="fine">The calculator is a demonstration projection tool — it shows what compounding could look like at the inputs you choose. It is not a promise of results. Past performance does not guarantee future results.</p>`;
}

// Subscription confirmation (after Stripe Checkout in subscription
// mode): the subscription is active, and the page carries the same
// personal subscriber link the welcome email sends, so the subscriber
// can start from here even before the email lands. The free
// calculator, when this email earned the grant, is delivered by the
// welcome email through the same gated /calculator/:token route.
// Affiliate referral section (owner order 2027-01-01): shown on the
// member's pages with their shareable referral link and their
// counts. The server builds `referral`:
//   link — the member's personal referral URL (carries only their
//     referral code, which unlocks nothing — safe to share, unlike
//     the personal subscriber link)
//   paidReferrals — paid subscribers brought in so far
//   freeMonths — free months earned so far
// Returns '' when there is no referral data to show.
function referralSection(referral) {
  if (!referral || !referral.link) return '';
  const paid = Number(referral.paidReferrals) || 0;
  const months = Number(referral.freeMonths) || 0;
  return `
  <h3>Refer a subscriber — earn a free month</h3>
  <p>Share your personal referral link. When someone subscribes through it and their first payment clears, we add one free month to your membership. There is no limit — every paid subscriber you bring in earns you another free month.</p>
  <p>Your referral link:<br><a href="${esc(referral.link)}">${esc(referral.link)}</a></p>
  <p><b>${paid} paid subscriber${paid === 1 ? '' : 's'} referred</b> · <b>${months} free month${months === 1 ? '' : 's'} earned</b></p>
  <p class="fine">Your referral link is safe to share — it does not unlock anything. Keep your personal subscriber link private.</p>`;
}

function subscriptionSuccessPage({ subscriber, referral }) {
  if (!subscriber) {
    return layout('Subscription', `<section class="card narrow"><h2>Subscription</h2><p>We could not confirm this subscription. If you paid, your welcome email with your personal subscriber link is on its way — otherwise please try again from the subscription card on the homepage.</p><p><a href="/">← Back to Forex Pulse</a></p></section>`);
  }
  return layout('Subscription active', `<section class="card narrow">
  <h2>Subscription active — welcome to 4xPulse Monthly</h2>
  <p>Your $199/month subscription is active for <b>${esc(subscriber.email)}</b>. Every D1 signal is now unlocked for you while your subscription is active, and each new signal will be emailed to you — no $20 per signal, no checkout each day.</p>
  <p>Your personal subscriber link (bookmark it, and keep it private — anyone with it sees your unlocked signals): <a href="/s/${esc(subscriber.access_token)}">Open your subscriber link</a></p>
  <p>Manage or cancel your subscription any time: <a href="/subscription/manage/${esc(subscriber.access_token)}">Manage your subscription</a></p>
  ${referralSection(referral)}
  <p>Your welcome email has this same link${subscriber.calculator_granted ? ', plus your free Forex Pulse Profit Calculator download (a $49 value)' : ''}.</p>
  <p class="fine">Renews monthly. Cancel anytime — your access runs to the end of the month you've paid for. Trading forex carries risk.</p>
  <p><a href="/">← Back to Forex Pulse</a></p>
</section>`);
}

function indicatorSuccessPage({ order, emailSent }) {
  if (!order) {
    return layout('Payment', `<section class="card narrow"><h2>Payment</h2><p>We could not confirm this payment. If you paid, the download email is on its way — otherwise please try again from the indicators section.</p><p><a href="/">← Back to Forex Pulse</a></p></section>`);
  }
  const product = indicators.PRODUCTS[order.product];
  return layout('Indicator download', `<section class="card narrow">
  <h2>Payment received — your download is ready</h2>
  <p>Your $${(order.amount_cents / 100).toFixed(2)} payment was received for <b>${esc(product ? product.name : order.product)}</b>.</p>
  <p><a class="btn btn-gold" href="/download/${esc(order.access_token)}">Download your indicator</a></p>
  <p>${emailSent ? 'A confirmation email with your download link was sent to ' + esc(order.buyer_email) + '.' : 'Save this page — your download link was also emailed to you if email is configured.'}</p>
  <p>Your download link (bookmark it): <a href="/download/${esc(order.access_token)}">Download any time</a></p>
  <p class="fine">Copyright (C) 2026 DEUS. All rights reserved. Licensed for your own use only — you may run the indicator on your own charts, but may NOT copy, share, repost, resell or redistribute it.</p>
  <p><a href="/">← Back to Forex Pulse</a></p>
</section>`);
}

// Stealth Mode section for a download page (owner order 2026-12-28).
// The server route builds `stealth`:
//   entitled — this visitor may mint tokens (a paid $99 add-on for the
//     page's buyer email, the add-on order's own page, or — on the
//     member page — an active subscription)
//   mints — [{ account, token }] already created for this buyer; the
//     tokens are recomputed from the recorded account numbers on
//     every render, never stored anywhere
//   error — a mint error to show, or null
//   formAction — where the account-number form posts
//   buyForm — (purchaser page, not entitled) the $99 checkout form
// One instruction line everywhere a token is shown, exactly as the
// owner approved: paste it into the robot's Stealth Token setting
// and turn Stealth Mode on.
function stealthMintSection(stealth) {
  if (!stealth) return '';
  const minted = (stealth.mints || []).map((m) => `<p>MT4 account <b>${esc(String(m.account))}</b><br><code>${esc(m.token)}</code></p>`).join('');
  const err = stealth.error ? `<p class="form-hint" style="color:#b00">${esc(stealth.error)}</p>` : '';
  if (!stealth.entitled) {
    return `
  <h3>Stealth Mode</h3>
  <p>Stealth Mode: your stop loss and take-profit levels never reach your broker — the robot holds them and closes the trade itself.</p>
  ${stealth.buyForm || ''}
  ${err}`;
  }
  const atCap = (stealth.mints || []).length >= 3;
  return `
  <h3>Stealth Mode — your token</h3>
  <p>Enter your MT4 account number and your Stealth token is created here on the spot. Paste it into the robot's Stealth Token setting and turn Stealth Mode on.</p>
  ${minted}
  ${atCap
    ? '<p class="fine">Your Bridge licence covers up to three MT4 accounts — all three are set.</p>'
    : `<form method="post" action="${esc(stealth.formAction)}">
    <input type="text" name="account" placeholder="Your MT4 account number" inputmode="numeric" required>
    <button type="submit" class="btn btn-gold">Create my Stealth token</button>
  </form>
  <p class="fine">Your Bridge licence covers up to three MT4 accounts — you can create a token for each one.</p>`}
  ${err}`;
}

// "Your personal robot" section for the Bridge download page and
// the member Bridge page (auto-compile delivery, owner order
// 2026-12-28). The server route builds `robot`:
//   formAction — where the account-number form posts
//   job — the latest build job for this buyer/member, or null:
//     { status: 'queued' | 'done' | 'failed', accounts, fail_reason,
//       created_at, completed_at }
//   error — a submission error to show, or null
// The customer enters up to three MT4 account numbers; the site
// queues one build job, the compile worker builds the robot for
// those accounts, and the robot is emailed — the .ex4 is never
// downloaded from a page. Account numbers a customer typed into
// their OWN page may be shown back to them in the form; the Owner
// page is the one that masks them.
function robotBuildSection(robot) {
  if (!robot) return '';
  const job = robot.job || null;
  const accounts = job && job.status === 'queued' ? job.accounts || [] : [];
  const val = (i) => (accounts[i] != null ? ` value="${esc(String(accounts[i]))}"` : '');
  let status = '';
  if (job && job.status === 'queued') {
    status = '<p class="fine">Your robot build is in the queue — it is built for the account numbers below and emailed to you. Changed your numbers? Enter them again and save: the queued build is updated.</p>';
  } else if (job && job.status === 'done') {
    status = '<p class="fine">Your robot was built and emailed to you. If you need it built for different account numbers, enter them below and a fresh build is queued.</p>';
  } else if (job && job.status === 'failed') {
    status = '<p class="fine">Your last robot build did not go through — we are on it. You can also enter your account numbers again below to queue a fresh build.</p>';
  }
  const err = robot.error ? `<p class="form-hint" style="color:#b00">${esc(robot.error)}</p>` : '';
  return `
  <h3>Your personal robot</h3>
  <p>Enter the MT4 account numbers this robot may run on — up to three. Your robot is built for those accounts and emailed to you.</p>
  ${status}
  <form method="post" action="${esc(robot.formAction)}">
    <input type="text" name="account1" placeholder="MT4 account number 1" inputmode="numeric"${val(0)} required>
    <input type="text" name="account2" placeholder="MT4 account number 2 (optional)" inputmode="numeric"${val(1)}>
    <input type="text" name="account3" placeholder="MT4 account number 3 (optional)" inputmode="numeric"${val(2)}>
    <button type="submit" class="btn btn-gold">Build my robot</button>
  </form>
  ${err}`;
}

// Mask an MT4 account number for the Owner page: last four digits
// only. Full numbers are visible to the compile worker API only.
function maskAccount(account) {
  const s = String(account == null ? '' : account);
  return s.length > 4 ? `••••${s.slice(-4)}` : '••••';
}

function indicatorDownloadPage({ order, stealth, robot }) {
  if (!order) {
    return layout('Download', `<section class="card narrow"><h2>Download not found</h2><p>This link does not match a paid indicator order. If you paid, check your confirmation email for the correct link.</p><p><a href="/">← Back to Forex Pulse</a></p></section>`);
  }
  const product = indicators.PRODUCTS[order.product];
  const packages = product ? indicators.packageContents(product) : [];
  const blocks = packages.map((pkg) => {
    const items = pkg.items.map((it) => `<li>${esc(it)}</li>`).join('');
    return `<p><b><a href="/download/${esc(order.access_token)}/${pkg.productId}">${esc(pkg.filename)}</a></b></p><ul>${items}</ul>`;
  }).join('');
  return layout('Your indicator download', `<section class="card narrow">
  <h2>Your indicator download</h2>
  <p><b><a href="/challenge-guide/${esc(order.access_token)}">20 Pip Challenge — Instructional Guide (PDF)</a></b></p>
  <p><b>${esc(product ? product.name : order.product)}</b> — paid $${(order.amount_cents / 100).toFixed(2)} on ${fmtTime(order.paid_at || order.created_at)}</p>
  ${blocks}
  ${robotBuildSection(robot)}
  ${stealthMintSection(stealth)}
  <h3>Install in MetaTrader 4</h3>
  <ol>
    <li>Unzip the package, then copy the indicator file into your MT4 <b>MQL4/Indicators</b> folder.</li>
    <li>Copy the preset files (<b>.set</b>) into your MT4 <b>MQL4/Presets</b> folder. In MT4, attach the indicator to a chart, click <b>Load</b> in the inputs window and pick a preset (Standard is a good start).</li>
  </ol>
  <p class="fine">Full steps are in the <b>Installation_Guide.md</b> inside the package. After copying the files, restart MT4 or refresh the Navigator.</p>
  <p class="fine">Copyright (C) 2026 DEUS. All rights reserved. Licensed for your own use only.</p>
  <p><a href="/">← Back to Forex Pulse</a></p>
</section>`);
}

// Member Bridge download page (owner order 2026-12-28): the Bridge is
// free with the $199/month membership, so the page an active
// subscriber's personal token opens lists the one Bridge package and
// its contents. The robot file is NOT in the package — it is compiled
// for the member's own MT4 account numbers and emailed (that standing
// line is the last of the package contents below).
// Member Forex 5 PM Rule board (owner order 2026-12-29): a
// members-only page under the subscriber's personal token, next to
// the Bridge page. The wording is the owner's approved board text
// from the Forex 5 PM Rule app, unchanged. The board itself is
// rendered by the script at the bottom: it loads and saves the
// member's own entries through the board data routes in server.js,
// which re-check the subscription on every hit — a lapsed member
// gets the same not-found page as the Bridge page. The entries are
// the member's OWN reads; the page never shows anyone else's.
const BOARD_PAIRS = ['AUDJPY', 'AUDUSD', 'CADJPY', 'CHFJPY', 'EURAUD', 'EURGBP', 'EURJPY', 'EURUSD', 'GBPAUD', 'GBPJPY', 'GBPUSD', 'NZDJPY', 'NZDUSD', 'USDCAD', 'USDCHF', 'USDJPY'];
function memberBoardPage({ subscriber }) {
  if (!subscriber) {
    return layout('Forex 5 PM Rule', `<section class="card narrow"><h2>Board not found</h2><p>This link does not match an active 4xPulse Monthly Subscription. If you are a subscriber, check your welcome email for the correct link.</p><p><a href="/">← Back to Forex Pulse</a></p></section>`);
  }
  const token = esc(subscriber.access_token);
  return layout('Forex 5 PM Rule', `<section class="card">
  <h2>Forex 5 PM Rule</h2>
  <p>Your member board — included with your 4xPulse Monthly Subscription while it is active.</p>
  <p>Before the session — read the '16 Family Members' chart to see the exact key levels, setups, and context about which direction the market is moving for the day. 16 Family Members: AUDJPY, AUDUSD, CADJPY, CHFJPY, EURAUD, EURGBP, EURJPY, EURUSD, GBPAUD, GBPJPY, GBPUSD, NZDJPY, NZDUSD, USDCAD, USDCHF, USDJPY.</p>
  <p><b>THE 5 PM RULE — No signal is called until all 16 family members are read.</b> Every session day, Sunday–Thursday, at 5:00 PM Eastern, before the 6:00 PM posting, read each pair: its key levels, its setup, and its direction.</p>
  <p><label>Session date <input type="date" id="board-date"></label> <span class="fine" id="board-status" role="status"></span></p>
  <p><b id="board-count">0 of 16 read</b></p>
  <div style="background:#1c2a44;border-radius:6px;height:14px;overflow:hidden"><div id="board-bar" style="background:#c9a227;height:14px;width:0%"></div></div>
  <p id="board-clear" style="display:none;background:#14532d;color:#fff;padding:10px 14px;border-radius:6px"><b>BOARD CLEAR — All 16 read. The day's signals can be called.</b></p>
  <div id="board-rows"></div>
  <p><button type="button" class="btn" id="board-wipe">Clear the board</button></p>
  <p>You are done when all 16 family members show Read, each with a direction, its key levels, and its setup noted.</p>
  <p class="fine">This board holds your own reads — your key levels and your setups. It does not show anyone else's. Trading forex carries risk.</p>
  <p><a href="/bridge/${token}">← Back to your member page</a></p>
</section>
<style>
.board-row{border:1px solid #2a3a56;border-radius:8px;padding:10px 12px;margin:10px 0}
.board-row .pair{font-weight:700;font-size:1.05rem;margin-bottom:6px}
.board-row .dirs button{margin-right:6px}
.board-row .dirs button.on{background:#c9a227;color:#111;border-color:#c9a227}
.board-row input[type=text]{width:100%;margin:4px 0;box-sizing:border-box}
.board-row .hint{color:#e0a800;font-size:.85rem;min-height:1em}
.board-row .readbtn.on{background:#14532d;color:#fff}
</style>
<script>
(function () {
  var PAIRS = ${JSON.stringify(BOARD_PAIRS)};
  var token = ${JSON.stringify(subscriber.access_token)};
  var base = '/bridge/' + token + '/board/data';
  var dateEl = document.getElementById('board-date');
  var rowsEl = document.getElementById('board-rows');
  var countEl = document.getElementById('board-count');
  var barEl = document.getElementById('board-bar');
  var clearEl = document.getElementById('board-clear');
  var statusEl = document.getElementById('board-status');
  var wipeEl = document.getElementById('board-wipe');
  var entries = {};
  var saveTimer = null;
  var wipeArmed = false;

  function todayET() {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());
  }
  function blank() { return { dir: '', levels: '', setup: '', read: false }; }
  function entry(pair) { return entries[pair] || blank(); }

  function render() {
    rowsEl.innerHTML = '';
    var readCount = 0;
    PAIRS.forEach(function (pair) {
      var e = entry(pair);
      if (e.read) readCount += 1;
      var row = document.createElement('div');
      row.className = 'board-row';
      var html = '<div class="pair">' + pair + (e.read ? ' — ✓ Read' : '') + '</div>';
      html += '<div class="dirs">';
      ['BUY', 'SELL', 'NO TRADE'].forEach(function (d) {
        html += '<button type="button" data-act="dir" data-pair="' + pair + '" data-dir="' + d + '"' + (e.dir === d ? ' class="on"' : '') + '>' + d + '</button>';
      });
      html += '</div>';
      html += '<input type="text" data-field="levels" data-pair="' + pair + '" placeholder="Key levels" value="' + String(e.levels || '').replace(/"/g, '&quot;') + '">';
      html += '<input type="text" data-field="setup" data-pair="' + pair + '" placeholder="Setup" value="' + String(e.setup || '').replace(/"/g, '&quot;') + '">';
      html += '<div><button type="button" data-act="read" data-pair="' + pair + '" class="readbtn' + (e.read ? ' on' : '') + '">' + (e.read ? '✓ Read' : 'Mark Read') + '</button></div>';
      html += '<div class="hint" id="hint-' + pair + '"></div>';
      row.innerHTML = html;
      rowsEl.appendChild(row);
    });
    countEl.textContent = readCount + ' of 16 read';
    barEl.style.width = (readCount / 16 * 100) + '%';
    clearEl.style.display = readCount === 16 ? 'block' : 'none';
  }

  function scheduleSave() {
    statusEl.textContent = 'Saving…';
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(save, 500);
  }
  function save() {
    fetch(base, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ date: dateEl.value, entries: entries }),
    }).then(function (r) {
      statusEl.textContent = r.ok ? 'Saved to your membership.' : 'Save failed — check your connection.';
    }).catch(function () { statusEl.textContent = 'Save failed — check your connection.'; });
  }
  function load() {
    statusEl.textContent = 'Loading…';
    fetch(base + '?date=' + encodeURIComponent(dateEl.value)).then(function (r) { return r.json(); }).then(function (data) {
      entries = (data && data.entries) || {};
      statusEl.textContent = '';
      wipeArmed = false; wipeEl.textContent = 'Clear the board';
      render();
    }).catch(function () { statusEl.textContent = 'Load failed — check your connection.'; });
  }

  rowsEl.addEventListener('click', function (ev) {
    var btn = ev.target.closest('button'); if (!btn) return;
    var pair = btn.getAttribute('data-pair'); if (!pair) return;
    var e = entry(pair); entries[pair] = e;
    if (btn.getAttribute('data-act') === 'dir') {
      e.dir = btn.getAttribute('data-dir'); e.read = false;
    } else if (btn.getAttribute('data-act') === 'read') {
      if (e.read) { e.read = false; }
      else {
        var missing = [];
        if (!e.dir) missing.push('a direction');
        if (!String(e.levels || '').trim()) missing.push('key levels');
        if (!String(e.setup || '').trim()) missing.push('a setup');
        var hint = document.getElementById('hint-' + pair);
        if (missing.length) { if (hint) hint.textContent = 'Add ' + missing.join(', ') + ' first.'; return; }
        if (hint) hint.textContent = '';
        e.read = true;
      }
    }
    render(); scheduleSave();
  });
  rowsEl.addEventListener('input', function (ev) {
    var field = ev.target.getAttribute('data-field'); if (!field) return;
    var pair = ev.target.getAttribute('data-pair');
    var e = entry(pair); entries[pair] = e;
    e[field] = ev.target.value;
    if (e.read) {
      // Typing un-reads the pair, but do NOT re-render here — that
      // would rebuild the input being typed in and lose its focus.
      // Update the row's read button and the progress line in place.
      e.read = false;
      var btn = rowsEl.querySelector('button[data-act="read"][data-pair="' + pair + '"]');
      if (btn) { btn.className = 'readbtn'; btn.textContent = 'Mark Read'; }
      var readCount = 0;
      PAIRS.forEach(function (p) { if (entry(p).read) readCount += 1; });
      countEl.textContent = readCount + ' of 16 read';
      barEl.style.width = (readCount / 16 * 100) + '%';
      clearEl.style.display = readCount === 16 ? 'block' : 'none';
    }
    scheduleSave();
  });
  dateEl.addEventListener('change', load);
  wipeEl.addEventListener('click', function () {
    if (!wipeArmed) { wipeArmed = true; wipeEl.textContent = 'Tap again to clear ' + dateEl.value; return; }
    entries = {}; wipeArmed = false; wipeEl.textContent = 'Clear the board';
    render(); scheduleSave();
  });

  dateEl.value = todayET();
  load();
})();
</script>`);
}

function memberBridgeDownloadPage({ subscriber, stealth, robot, referral }) {
  if (!subscriber) {
    return layout('Download', `<section class="card narrow"><h2>Download not found</h2><p>This link does not match an active 4xPulse Monthly Subscription. If you are a subscriber, check your welcome email for the correct link.</p><p><a href="/">← Back to Forex Pulse</a></p></section>`);
  }
  const product = indicators.PRODUCTS.bridge;
  const pkg = indicators.packageContents(product)[0];
  const items = pkg.items.map((it) => `<li>${esc(it)}</li>`).join('');
  return layout('Your 4xPulse MT4 Bridge download', `<section class="card narrow">
  <h2>Your 4xPulse MT4 Bridge download</h2>
  <p><b><a href="/challenge-guide/${esc(subscriber.access_token)}">20 Pip Challenge — Instructional Guide (PDF)</a></b></p>
  <p><b>${esc(product.name)}</b> — included with your 4xPulse Monthly Subscription while it is active.</p>
  <p><b><a href="/bridge/${esc(subscriber.access_token)}/download">${esc(pkg.filename)}</a></b></p>
  <ul>${items}</ul>
  ${referralSection(referral)}
  ${robotBuildSection(robot)}
  ${stealthMintSection(stealth)}
  <h3>Your Forex 5 PM Rule board</h3>
  <p>Read all 16 family members before the 6 PM posting, every session day — direction, key levels, and setup for each pair, checked off on your own board. Your board saves to your membership and opens on any device with your link.</p>
  <p><a class="btn btn-gold" href="/bridge/${esc(subscriber.access_token)}/board">Open your 5 PM Rule board</a></p>
  ${stealth ? '<p class="fine">Stealth Mode is free while your membership runs. A new token is created for each membership month.</p>' : ''}
  <p class="fine">Full steps are in the Customer install guide (PDF) inside the package.</p>
  <p class="fine">Copyright (C) 2026 DEUS. All rights reserved. Licensed for your own use only.</p>
  <p><a href="/">← Back to Forex Pulse</a></p>
</section>`);
}

function courseSuccessPage({ order, emailSent }) {
  if (!order) {
    return layout('Payment', `<section class="card narrow"><h2>Payment</h2><p>We could not confirm this payment. If you paid, the download email is on its way — otherwise please try again from the course card on the homepage.</p><p><a href="/">← Back to Forex Pulse</a></p></section>`);
  }
  return layout('Course download', `<section class="card narrow">
  <h2>Payment received — your course is ready</h2>
  <p>Your $${(order.amount_cents / 100).toFixed(2)} payment was received for <b>${esc(course.PRODUCT.name)}</b>.</p>
  <p><a class="btn btn-gold" href="/course/${esc(order.access_token)}">Download your course</a></p>
  <p>${emailSent ? 'A confirmation email with your download link was sent to ' + esc(order.buyer_email) + '.' : 'Save this page — your download link was also emailed to you if email is configured.'}</p>
  <p>Your download link (bookmark it): <a href="/course/${esc(order.access_token)}">Download any time</a></p>
  <p class="fine">Education only. This course teaches a method; it does not include live signals. Trading forex carries risk, and results are not guaranteed.</p>
  <p class="fine">Copyright (C) 2026 DEUS. All rights reserved. Licensed for your own use only — you may NOT copy, share, repost, resell or redistribute the course.</p>
  <p><a href="/">← Back to Forex Pulse</a></p>
</section>`);
}

function courseDownloadPage({ order }) {
  if (!order) {
    return layout('Download', `<section class="card narrow"><h2>Download not found</h2><p>This link does not match a paid course order. If you paid, check your confirmation email for the correct link.</p><p><a href="/">← Back to Forex Pulse</a></p></section>`);
  }
  const blocks = course.packageContents().map((pkg) => {
    const items = pkg.items.map((it) => `<li>${esc(it)}</li>`).join('');
    return `<p><b><a href="/course/${esc(order.access_token)}/${pkg.key}">${esc(pkg.filename)}</a></b></p><ul>${items}</ul>`;
  }).join('');
  return layout('Your course download', `<section class="card narrow">
  <h2>Your course download</h2>
  <p><b>${esc(course.PRODUCT.name)}</b> — paid $${(order.amount_cents / 100).toFixed(2)} on ${fmtTime(order.paid_at || order.created_at)}</p>
  ${blocks}
  <h3>How to use it</h3>
  <ol>
    <li>Download the course app file and open it in any web browser — it works offline, and your lesson check-offs save on your device.</li>
    <li>Open the course book PDF to read the same ten lessons in print, or print it and work through it on paper.</li>
    <li>Work one lesson at a time, in order, and check each lesson off in the app as you finish it.</li>
  </ol>
  <p class="fine">Education only. This course teaches a method; it does not include live signals. Trading forex carries risk, and results are not guaranteed.</p>
  <p class="fine">Copyright (C) 2026 DEUS. All rights reserved. Licensed for your own use only.</p>
  <p><a href="/">← Back to Forex Pulse</a></p>
</section>`);
}

// Result page for the Owner Stealth mint box (owner order 2026-12-28):
// shows the one token the Owner just minted for a customer account.
// Owner-session only (the route is requireOwner); the token is never
// stored or logged — it is recomputed from the account on demand.
function ownerStealthMintPage({ account, kind, expiry, token, error }) {
  if (error || !token) {
    return layout('Stealth token', `<section class="card narrow"><h2>Stealth token</h2><p>${esc(error || 'Could not mint that token.')}</p><p><a href="/owner">← Back to Owner</a></p></section>`);
  }
  const kindLabel = kind === 'M'
    ? `Member token — last valid month ${esc(String(expiry))}`
    : 'Purchase token — never expires';
  return layout('Stealth token', `<section class="card narrow">
  <h2>Stealth token minted</h2>
  <p>MT4 account <b>${esc(String(account))}</b> — ${kindLabel}</p>
  <p><code>${esc(token)}</code></p>
  <p class="fine">Send this token to the customer. They paste it into the robot's Stealth Token setting and turn Stealth Mode on.</p>
  <p><a href="/owner">← Back to Owner</a></p>
</section>`);
}

module.exports = { layout, publicPage, appLandingPage, ownerLoginPage, ownerPage, ownerStealthMintPage, successPage, unlockPage, subscriptionSuccessPage, indicatorSuccessPage, indicatorDownloadPage, memberBridgeDownloadPage, memberBoardPage, BOARD_PAIRS, courseSuccessPage, courseDownloadPage, fmtTime, fmtDate, esc, maskAccount, robotBuildSection, referralSection, affiliatesSection };
