'use strict';
/**
 * Live prices.
 *
 * Primary source: Yahoo Finance chart API (query1.finance.yahoo.com) — free,
 * no API key. Originally verified 2026-11-24 from this machine for the
 * first 10 pairs; the page now carries all 16 Five Nine Entry pairs: returns
 * regularMarketPrice, regularMarketChangePercent, regularMarketDayHigh/Low and
 * chartPreviousClose plus 5-minute closes for the sparkline.
 *
 * Fallback source: Frankfurter (api.frankfurter.dev, ECB daily reference
 * rates) — free, no key. Rates from here are daily reference rates, so any
 * pair served from Frankfurter is labelled "Daily rate" and never presented
 * as a live tick.
 *
 * Server-side cache: 5 minutes, so the 30-minute client refresh and many
 * concurrent visitors do not hammer Yahoo.
 */
const PAIRS = [
  { pair: 'EUR/USD', symbol: 'EURUSD=X', pip: 0.0001, decimals: 4 },
  { pair: 'USD/JPY', symbol: 'JPY=X', pip: 0.01, decimals: 3 },
  { pair: 'GBP/USD', symbol: 'GBPUSD=X', pip: 0.0001, decimals: 4 },
  { pair: 'USD/CHF', symbol: 'CHF=X', pip: 0.0001, decimals: 4 },
  { pair: 'AUD/USD', symbol: 'AUDUSD=X', pip: 0.0001, decimals: 4 },
  { pair: 'USD/CAD', symbol: 'CAD=X', pip: 0.0001, decimals: 4 },
  { pair: 'NZD/USD', symbol: 'NZDUSD=X', pip: 0.0001, decimals: 4 },
  { pair: 'GBP/JPY', symbol: 'GBPJPY=X', pip: 0.01, decimals: 3 },
  { pair: 'AUD/JPY', symbol: 'AUDJPY=X', pip: 0.01, decimals: 3 },
  { pair: 'CHF/JPY', symbol: 'CHFJPY=X', pip: 0.01, decimals: 3 },
  { pair: 'CAD/JPY', symbol: 'CADJPY=X', pip: 0.01, decimals: 3 },
  { pair: 'EUR/AUD', symbol: 'EURAUD=X', pip: 0.0001, decimals: 4 },
  { pair: 'EUR/GBP', symbol: 'EURGBP=X', pip: 0.0001, decimals: 4 },
  { pair: 'EUR/JPY', symbol: 'EURJPY=X', pip: 0.01, decimals: 3 },
  { pair: 'GBP/AUD', symbol: 'GBPAUD=X', pip: 0.0001, decimals: 4 },
  { pair: 'NZD/JPY', symbol: 'NZDJPY=X', pip: 0.01, decimals: 3 },
];

const UA = { 'User-Agent': 'Mozilla/5.0 (compatible; ForexPulse/1.0)' };
const CACHE_MS = 5 * 60 * 1000;
let cache = { at: 0, data: null };

async function fetchJson(url, timeoutMs = 10000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers: UA, signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

async function fetchYahoo(p) {
  const j = await fetchJson(
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(p.symbol)}?range=1d&interval=5m`
  );
  const result = j && j.chart && j.chart.result && j.chart.result[0];
  if (!result || !result.meta || typeof result.meta.regularMarketPrice !== 'number') {
    throw new Error(`No Yahoo quote for ${p.symbol}`);
  }
  const m = result.meta;
  const closes = (result.timestamp || [])
    .map((ts, i) => (result.indicators && result.indicators.quote && result.indicators.quote[0].close || [])[i])
    .filter((v) => typeof v === 'number');
  return {
    pair: p.pair,
    price: m.regularMarketPrice,
    changePct: typeof m.regularMarketChangePercent === 'number' ? m.regularMarketChangePercent : null,
    dayHigh: typeof m.regularMarketDayHigh === 'number' ? m.regularMarketDayHigh : null,
    dayLow: typeof m.regularMarketDayLow === 'number' ? m.regularMarketDayLow : null,
    prevClose: typeof m.chartPreviousClose === 'number' ? m.chartPreviousClose : null,
    open: typeof m.chartPreviousClose === 'number' ? m.chartPreviousClose : null,
    source: 'live',
    sparkline: closes.slice(-60),
  };
}

// --- Frankfurter fallback (ECB daily reference rates, base USD) ---
// rate(p) converts a USD-base Frankfurter rates map into the pair price.
function crossRate(rates, pair) {
  const r = (ccy) => (ccy === 'USD' ? 1 : rates[ccy]);
  switch (pair) {
    case 'EUR/USD': return 1 / r('EUR');
    case 'USD/JPY': return r('JPY');
    case 'GBP/USD': return 1 / r('GBP');
    case 'USD/CHF': return r('CHF');
    case 'AUD/USD': return 1 / r('AUD');
    case 'USD/CAD': return r('CAD');
    case 'NZD/USD': return 1 / r('NZD');
    case 'GBP/JPY': return r('JPY') / r('GBP');
    case 'AUD/JPY': return r('JPY') / r('AUD');
    case 'CHF/JPY': return r('JPY') / r('CHF');
    case 'CAD/JPY': return r('JPY') / r('CAD');
    case 'EUR/AUD': return r('AUD') / r('EUR');
    case 'EUR/GBP': return r('GBP') / r('EUR');
    case 'EUR/JPY': return r('JPY') / r('EUR');
    case 'GBP/AUD': return r('AUD') / r('GBP');
    case 'NZD/JPY': return r('JPY') / r('NZD');
    default: return null;
  }
}

function prevBusinessDay(d) {
  const x = new Date(d);
  do { x.setDate(x.getDate() - 1); } while (x.getDay() === 0 || x.getDay() === 6);
  return x.toISOString().slice(0, 10);
}

async function fetchFrankfurter() {
  const today = await fetchJson('https://api.frankfurter.dev/v1/latest?base=USD');
  if (!today || !today.rates) throw new Error('Frankfurter returned no rates');
  let prev = null;
  let date = prevBusinessDay(new Date(today.date + 'T12:00:00Z'));
  for (let i = 0; i < 5 && !prev; i++) {
    try {
      const j = await fetchJson(`https://api.frankfurter.dev/v1/${date}?base=USD`);
      if (j && j.rates) prev = j;
    } catch (_) { /* try an earlier day */ }
    date = prevBusinessDay(new Date(date + 'T12:00:00Z'));
  }
  return PAIRS.map((p) => {
    const price = crossRate(today.rates, p.pair);
    const prevPrice = prev ? crossRate(prev.rates, p.pair) : null;
    return {
      pair: p.pair,
      price,
      changePct: prevPrice ? ((price - prevPrice) / prevPrice) * 100 : null,
      dayHigh: null,
      dayLow: null,
      prevClose: prevPrice,
      open: prevPrice,
      source: 'daily',
      sparkline: [],
    };
  });
}

async function getPrices() {
  if (cache.data && Date.now() - cache.at < CACHE_MS) return cache.data;
  const results = await Promise.allSettled(PAIRS.map((p) => fetchYahoo(p)));
  const live = results.map((r, i) => (r.status === 'fulfilled' ? r.value : null));
  const missing = live.some((v) => v === null);
  let fallback = null;
  if (missing) {
    try { fallback = await fetchFrankfurter(); } catch (e) { console.error('Frankfurter fallback failed:', e.message); }
  }
  const prices = PAIRS.map((p, i) => {
    if (live[i]) return live[i];
    if (fallback) return fallback[i];
    return {
      pair: p.pair, price: null, changePct: null, dayHigh: null, dayLow: null,
      prevClose: null, open: null, source: 'unavailable', sparkline: [],
    };
  });
  const data = { prices, updatedAt: new Date().toISOString() };
  cache = { at: Date.now(), data };
  return data;
}

/** Evaluate open signals against the live prices.
 * Legacy hand-typed signals: marked won/lost when the live price
 * touches TP or SL.
 * Five Nine Entry signals (tp1/tp2 set): price evaluation records the
 * first touch of TP1, TP2 and the stop loss (db.recordSignalLevelHits)
 * so the owner can see in the Owner view when each level was hit. TP2
 * hits are record-only. Two automatic results ride on the hits
 * (owner's rules): the FIRST stop-loss hit marks the signal 'lost'
 * (2026-12-19), and a FRESH TP1 hit marks it 'won' (2026-12-21 — TP1
 * replaced the TP3 flip as the Performance Log's win decider; the TP3
 * release in src/tp3-recommendation.js still sends its emails and
 * still marks 'won' any signal still open when it releases). First
 * finish line crossed decides: both marks only ever land on an open
 * signal, so a signal already finished (or closed by hand) is never
 * touched here. The TP1 mark is fresh-hits-only on purpose: a TP1
 * stamp recorded before the 2026-12-21 rule shipped never closes a
 * signal retroactively. No closing emails are created by a hit; the
 * owner's manual Mark won / Mark lost / Close controls are untouched.
 * Returns the FIRST hits recorded by this call as
 * [{ signalId, level }] (level: 'tp1' | 'tp2' | 'sl') so the caller can
 * notify the owner once per level (src/level-hit-email.js); a level
 * already recorded by an earlier call is never returned again. */
function evaluateSignals(db, prices) {
  const byPair = Object.fromEntries(prices.map((p) => [p.pair, p.price]));
  const open = db.listSignals('open');
  const newHits = [];
  for (const s of open) {
    const price = byPair[s.pair];
    if (typeof price !== 'number') continue;
    if (s.tp1 != null && s.tp2 != null) {
      const fresh = trackFiveNineHits(db, s, price);
      for (const level of fresh) {
        newHits.push({ signalId: s.id, level });
      }
      // Auto-record the win (owner's rule, 2026-12-21): TP1 is the
      // Performance Log's win decider. A FRESH TP1 hit on an open
      // signal whose stop loss has not been hit marks it 'won'
      // (auto_result 'tp1'). The post-hit re-read matters: a TP1 stamp
      // from before this rule shipped is never fresh, so it can never
      // close a signal retroactively, and an already-recorded SL hit
      // (fresh in this same evaluation, or stamped earlier) blocks
      // the win — the loss below decides instead.
      if (fresh.includes('tp1')) {
        const afterHits = db.getSignal(s.id);
        if (afterHits && afterHits.status === 'open' && afterHits.sl_hit_at == null) {
          db.autoMarkSignalResult(s.id, 'won', 'tp1');
        }
      }
      // Auto-record the loss: the first stop-loss hit on an open Five
      // Nine signal marks it 'lost' (see the header comment). The
      // snapshot check also covers a hit recorded before this rule
      // shipped, so the state settles on the next evaluation. The
      // atomic mark only lands while the signal is open, so a signal
      // the TP1 mark just won can never be flipped here.
      if (fresh.includes('sl') || s.sl_hit_at != null) {
        db.autoMarkSignalResult(s.id, 'lost', 'sl');
      }
      continue;
    }
    let won = false;
    let lost = false;
    if (s.direction === 'BUY') {
      won = price >= s.take_profit;
      lost = price <= s.stop_loss;
    } else {
      won = price <= s.take_profit;
      lost = price >= s.stop_loss;
    }
    if (won) db.setSignalStatus(s.id, 'won');
    else if (lost) db.setSignalStatus(s.id, 'lost');
  }
  return newHits;
}

/** Direction-aware first-hit check for one open Five Nine Entry signal.
 * BUY: a take profit is hit at or above its level, the stop loss at or
 * below it; SELL is the inverse. Each level is judged on its own, so a
 * stop-loss hit is still recorded after a take-profit hit (and the
 * reverse). Recording only — this function never changes the status;
 * the caller (evaluateSignals) applies the automatic results, the
 * fresh-TP1-hit 'won' mark and the first-SL-hit 'lost' mark. Returns the levels whose FIRST hit
 * this call recorded (their *_hit_at was still null on the snapshot
 * the caller read), so the owner can be notified once. */
function trackFiveNineHits(db, s, price) {
  let hits;
  if (s.direction === 'BUY') {
    hits = { tp1: price >= s.tp1, tp2: price >= s.tp2, sl: price <= s.stop_loss };
  } else {
    hits = { tp1: price <= s.tp1, tp2: price <= s.tp2, sl: price >= s.stop_loss };
  }
  if (!(hits.tp1 || hits.tp2 || hits.sl)) return [];
  db.recordSignalLevelHits(s.id, hits);
  const fresh = [];
  if (hits.tp1 && s.tp1_hit_at == null) fresh.push('tp1');
  if (hits.tp2 && s.tp2_hit_at == null) fresh.push('tp2');
  if (hits.sl && s.sl_hit_at == null) fresh.push('sl');
  return fresh;
}

/** Live pips for an open signal at the given price (positive = in profit). */
function pipsFor(signal, price) {
  if (typeof price !== 'number') return null;
  const pip = PAIRS.find((p) => p.pair === signal.pair)?.pip || 0.0001;
  const diff = signal.direction === 'BUY' ? price - signal.entry : signal.entry - price;
  return Math.round((diff / pip) * 10) / 10;
}

/**
 * Freshness snapshot of the most recent getPrices() assembly, for the
 * self-watch (src/self-watch.js): when it last ran and how the pairs
 * were served — 'live' (Yahoo), 'daily' (Frankfurter fallback) or
 * 'unavailable' (both feeds failed for that pair).
 */
function lastFetchStatus() {
  if (!cache.data) return { at: null, live: 0, daily: 0, unavailable: PAIRS.length, total: PAIRS.length };
  const counts = { live: 0, daily: 0, unavailable: 0 };
  for (const p of cache.data.prices) if (counts[p.source] !== undefined) counts[p.source] += 1;
  return { at: cache.at, ...counts, total: PAIRS.length };
}

module.exports = { PAIRS, getPrices, evaluateSignals, trackFiveNineHits, pipsFor, crossRate, lastFetchStatus };
