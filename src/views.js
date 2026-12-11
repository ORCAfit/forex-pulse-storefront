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
const agent = require('./agent');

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
      <span>Take profit <b>${esc(s.take_profit)}</b></span>
      <span>Stop loss <b>${esc(s.stop_loss)}</b></span>
      <span>Live pips <b class="${livePips == null ? '' : livePips >= 0 ? 'up' : 'down'}">${livePips == null ? '—' : (livePips >= 0 ? '+' : '') + livePips}</b></span>
    </div>
    <p class="unlocked-note">Unlocked — paid $20.</p>`;
  } else if (s.status === 'open') {
    body = `<p class="locked-note">Entry, take profit and stop loss are locked until paid.</p>
    <button class="btn btn-gold unlock-btn" data-signal="${s.id}">Unlock this signal — $20</button>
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
  const buyForm = (product) => {
    if (!avail[product.id]) {
      return `<p><button class="btn btn-gold" disabled>Coming soon — ${product.priceLabel}</button></p>
      <p class="fine">The download file for this indicator has not been published yet — check back soon.</p>`;
    }
    return `<form class="indicator-order-form" data-product="${product.id}">
      <input type="text" name="name" placeholder="Your name" required>
      <input type="email" name="email" placeholder="Your email" required>
      <button type="submit" class="btn btn-gold">Buy — ${product.priceLabel} with card</button>
      <p class="form-hint">One-time purchase, no expiration date. You will be taken to secure Stripe Checkout. After payment, your download link is emailed to you and shown on the confirmation page.</p>
    </form>`;
  };
  const flr = indicators.PRODUCTS.flr;
  const fbpi = indicators.PRODUCTS.fbpi;
  const bundle = indicators.PRODUCTS.bundle;
  return `<section class="card" id="indicators">
  <h2>MT4 Indicators</h2>
  <p class="dash-sub">Two original indicators by DEUS, built for MT4. FLR finds the level. FBPI tells you whether the bigger picture is worth trading at all. One-time purchase, no expiration date — one payment, one download, licensed for the buyer's own use only.</p>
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
      <h3>Bundle — Both Indicators</h3>
      <p class="fine">FLR-MT4-001 + FBPI-MT4-001</p>
      <p>Both indicators together: use FBPI for direction, FLR for the level. One payment, both downloads, licensed for your own use only.</p>
      <p class="ind-price">${bundle.priceLabel} <span class="ind-per">one-time · launch price</span> <span class="ind-save">Save $49 vs. buying separately</span></p>
      ${buyForm(bundle)}
    </article>
  </div>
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
// them through the 8 lessons by voice (spoken is the main one), or they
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
      <p>The Forex Pulse assistant talks you through the 8 lessons by voice, one at a time.</p>
      <p><button type="button" class="btn btn-gold" id="tutorial-start-btn">Start the spoken tutorial</button></p>
    </div>
    <div style="flex:1;min-width:230px;border:1px solid var(--gold-dim);border-radius:10px;padding:14px">
      <h3 style="color:var(--gold);margin:0 0 6px">Written steps</h3>
      <p>The same 8 lessons in print — read them at your own pace.</p>
      <p><button type="button" class="btn" id="tutorial-read-btn">Read the written steps</button></p>
    </div>
  </div>
  <details id="tutorial-written">
    <summary>Read the written steps — all 8 lessons</summary>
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

// --- Get signal alerts: the public signup box. Three options, and the
// visitor picks ONE — Telegram, Discord, or email. The alert only ever
// says a new signal has been posted; it never promises the signal
// itself, and never shows direction, entry, take profit or stop loss.
function alertsSection() {
  return `<section class="card" id="signal-alerts">
  <h2>Get signal alerts</h2>
  <p class="dash-sub">New D1 signals post Sunday through Thursday at 5:00 PM New York time. Pick one way to hear about it — we'll tell you when a new signal has been posted.</p>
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
  <p class="fine">One alert per new signal, only when a signal posts. The alert says which pair has a new signal and links back here — direction, entry, take profit and stop loss stay locked until purchase ($20 per signal).</p>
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
      <button type="button" class="fp-agent-lead-toggle" id="fp-agent-lead-toggle">Have a question about the 5 PM signal update? Leave your contact</button>
      <form class="fp-agent-lead-form" id="fp-agent-lead-form" hidden>
        <input type="text" id="fp-agent-lead-input" placeholder="Email or Telegram handle (e.g. @yourname)" autocomplete="off" maxlength="120">
        <select id="fp-agent-lead-reason" aria-label="Why are you leaving your contact?">
          <option value="signal_5pm">I have a question about the 5 PM signal update</option>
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
    : '<p class="empty">No open signals right now. Check back after the 5:00 PM New York update.</p>';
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
<header class="dash-head">
  <div class="dash-brand">
    <span class="logo-mark"><svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#22c55e" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12h4l3-8 4 16 3-8h6"/></svg></span>
    <span class="brand-text"><span class="brand-name">Forex Pulse</span><span class="brand-sub">SIGNAL</span></span>
  </div>
  <a class="dash-icon" href="#signals" aria-label="Go to signals"><svg width="22" height="22" viewBox="0 0 24 24" fill="#22c55e" aria-hidden="true"><path d="M13 2 3 14h7l-1 8 10-12h-7l1-8z"/></svg></a>
</header>

<section class="dash-intro">
  <p class="dash-label">Signal Dashboard</p>
  <h1 class="dash-title">Real-time forex signals across all major pairs</h1>
  <p class="dash-sub">Live prices &amp; daily D1 signals — $20 per signal</p>
  <p class="bonus-note">Get the Forex Pulse Profit Calculator — a $49 value — free when you buy your first $20 signal.</p>
  <p class="bonus-desc">A 240-day Excel planner — set your lot size, risk and pips per day, and it projects your balance day by day, so you can see the compounding picture before you trade it.</p>
  <img class="calc-preview" src="/calculator-preview.png" alt="Preview of the Forex Pulse Profit Calculator — a 240-day Excel planner showing the balance projection table" loading="lazy">
  <p><button type="button" class="btn btn-gold" id="tutorial-open-btn">Forex Tutorial</button></p>
  <div class="view-toggle">
    <button class="view-btn active" data-view="matrix">Matrix</button>
    <button class="view-btn" data-view="cards">Cards</button>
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
  <h2>Forex Signals</h2>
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
  <p class="owner-link"><a href="/owner">Owner</a></p>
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

function ownerPage({ signals, orders, indicatorOrders, leads, alertSubscribers, pairStats, todayPairStats, dailySummary, storeHealth, smtpConfigured, notice, error }) {
  const pairOptions = PAIRS.map((p) => `<option value="${esc(p.pair)}">${esc(p.pair)}</option>`).join('');
  const openSignals = signals.filter((s) => s.status === 'open');
  const history = signals.filter((s) => s.status !== 'open');
  const signalRow = (s, isOpen) => `<tr>
    <td>${esc(s.pair)}</td><td class="${s.direction === 'BUY' ? 'up' : 'down'}">${s.direction}</td>
    <td>${esc(s.entry)}</td><td>${esc(s.take_profit)}</td><td>${esc(s.stop_loss)}</td>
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
      ? `<div class="manual-send"><b>Send manually:</b> To ${esc(o.buyer_email)} — ${esc(sig.pair)} ${sig.direction}, entry ${esc(sig.entry)}, TP ${esc(sig.take_profit)}, SL ${esc(sig.stop_loss)}, posted ${fmtTime(sig.created_at)}.</div>` : '';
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
  <h2>Leads</h2>
  <p class="fine">Visitors who left an email address or Telegram handle through Ask Forex Pulse — because the assistant could not answer them, or because they have a question about the 5 PM signal update. Owner-only: leads are never shown anywhere public. Reply to the visitor yourself; nothing here promises a signal.</p>
  ${(leads || []).length ? `<table class="tbl"><thead><tr><th>Contact</th><th>Type</th><th>Reason</th><th>Left</th><th>Status</th><th>Actions</th></tr></thead><tbody>
  ${leads.map((l) => `<tr>
    <td>${esc(l.contact)}${l.note ? `<br><span class="fine">${esc(l.note)}</span>` : ''}</td>
    <td>${esc(l.contact_type)}</td>
    <td>${l.reason === 'signal_5pm' ? 'Has a question about the 5 PM signal update' : l.reason === 'unanswered' ? 'Question not answered' : 'Other'}</td>
    <td>${fmtTime(l.created_at)}</td>
    <td>${l.status === 'contacted' ? 'Contacted' : 'New'}</td>
    <td>${l.status === 'new' ? `<form method="post" action="/owner/leads/${l.id}/contacted" style="display:inline"><button class="btn btn-small">Mark contacted</button></form>` : ''}
      <form method="post" action="/owner/leads/${l.id}/delete" style="display:inline" onsubmit="return confirm('Delete this lead?')"><button class="btn btn-small btn-danger">Delete</button></form></td>
  </tr>`).join('')}
  </tbody></table>` : '<p class="empty">No leads yet.</p>'}
</section>

<section class="card">
  <h2>Signal alert subscribers (${(alertSubscribers || []).filter((s) => s.active).length} active)</h2>
  <p class="fine">Visitors who signed up for an email alert when a new signal posts — from the "Get signal alerts" box on the storefront. Owner-only: subscriber emails are never shown anywhere public. When a signal posts, each active subscriber gets one short email saying only that a new signal was posted for that pair, with a link to the storefront. Unsubscribe keeps the record (a re-subscribe reactivates it); delete removes the row.</p>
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
  ${openSignals.length ? `<table class="tbl"><thead><tr><th>Pair</th><th>Dir</th><th>Entry</th><th>TP</th><th>SL</th><th>Status</th><th>Posted</th><th>Actions</th></tr></thead><tbody>${openSignals.map((s) => signalRow(s, true)).join('')}</tbody></table>` : '<p class="empty">No open signals.</p>'}
  <h3 class="subhead">History</h3>
  ${history.length ? `<table class="tbl"><thead><tr><th>Pair</th><th>Dir</th><th>Entry</th><th>TP</th><th>SL</th><th>Status</th><th>Posted</th><th>Actions</th></tr></thead><tbody>${history.map((s) => signalRow(s, false)).join('')}</tbody></table>` : '<p class="empty">No finished signals yet.</p>'}
</section>

<section class="card">
  <h2>Orders</h2>
  ${orders.length ? `<table class="tbl"><thead><tr><th>Order</th><th>Signal</th><th>Buyer</th><th>Status</th><th>Amount</th><th>Confirmation email</th><th>Placed</th><th></th></tr></thead><tbody>${orders.map(orderRow).join('')}</tbody></table>` : '<p class="empty">No orders yet.</p>'}
</section>

<section class="card">
  <h2>Indicator orders</h2>
  ${(indicatorOrders || []).length ? `<table class="tbl"><thead><tr><th>Order</th><th>Product</th><th>Buyer</th><th>Status</th><th>Amount</th><th>Download email</th><th>Placed</th><th></th></tr></thead><tbody>${(indicatorOrders || []).map(indicatorOrderRow).join('')}</tbody></table>` : '<p class="empty">No indicator orders yet.</p>'}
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
    <tr><td><b>Take profit</b></td><td>${esc(signal.take_profit)}</td></tr>
    <tr><td><b>Stop loss</b></td><td>${esc(signal.stop_loss)}</td></tr>
    <tr><td><b>Posted</b></td><td>${fmtTime(signal.created_at)}</td></tr>
  </tbody></table>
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
    <tr><td><b>Take profit</b></td><td>${esc(signal.take_profit)}</td></tr>
    <tr><td><b>Stop loss</b></td><td>${esc(signal.stop_loss)}</td></tr>
    <tr><td><b>Posted</b></td><td>${fmtTime(signal.created_at)}</td></tr>
  </tbody></table>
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

function indicatorDownloadPage({ order }) {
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
  <p><b>${esc(product ? product.name : order.product)}</b> — paid $${(order.amount_cents / 100).toFixed(2)} on ${fmtTime(order.paid_at || order.created_at)}</p>
  ${blocks}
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

module.exports = { layout, publicPage, ownerLoginPage, ownerPage, successPage, unlockPage, indicatorSuccessPage, indicatorDownloadPage, fmtTime, fmtDate, esc };
