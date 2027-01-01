'use strict';
/**
 * Five Nine Entry — Owner drafts sent by the MT4 indicator.
 *
 * SHARED CONTRACT with the indicator (do not change one side alone):
 *   POST /api/five-nine-entry/records
 *   Header: X-Five-Nine-Entry-Key: <key>   Content-Type: application/json
 *   The key lives ONLY in the FIVE_NINE_ENTRY_INGEST_KEY env var (set by
 *   hand in Render and in the indicator inputs — never in code, logs or
 *   responses). Absent or shorter than 24 characters disables the
 *   endpoint entirely (503). A wrong key is a generic 401; the
 *   comparison is constant-time.
 *   JSON: { client_id, pair, timeframe, direction, rank, opening_price,
 *           opening_time, stop_loss, renko_dot, renko_dot_time, tp1, tp2,
 *           tp3_status, tp3_price, tp3_time }
 *   A record may also carry the previous closed D1 bar for its pair —
 *   prev_open, prev_high, prev_low, prev_close — strictly all four or
 *   none (older indicator versions send none and stay valid). When all
 *   four are present they must be positive with prev_high >= prev_low.
 *   The four values ride the draft onto the published signal and are
 *   shown to its buyer only, with the unlocked levels.
 *   A later TP2-floor event is that same full record plus exactly
 *   tp2_floor_reached: true, tp2_floor_price (positive) and
 *   tp2_floor_time ("YYYY.MM.DD HH:MM:SS"). Those three fields are
 *   absent on draft and TP3 events; a partial set is invalid.
 *   Times are "YYYY.MM.DD HH:MM:SS" broker-time strings. Success is
 *   { ok: true, status: "draft" | "published" | "discarded" } and never
 *   echoes a level; a bad record is a generic 400.
 *
 * A record is an Owner DRAFT, never a public signal: drafts, and every
 * direction / entry / stop / target in them, stay in the Owner area
 * until the owner publishes one by hand. Records are stored for any of
 * the indicator's 16 pairs and any timeframe, but publishing keeps the
 * storefront rule — D1 only. The public page carries all 16 indicator
 * pairs (src/prices.js PAIRS), so a D1 draft for any of them can be
 * published; non-D1 drafts stay record-only.
 *
 * Upsert rules by client_id (see src/db.js upsertFiveNineDraft):
 *   - still a draft: the latest snapshot replaces the fields, except
 *     TP3 never goes backwards from flipped to waiting;
 *   - published: ONLY a waiting TP3 may complete (draft and the linked
 *     signal together) — a resend can never silently rewrite the
 *     published direction, entry, stop loss, TP1, TP2 or completed TP3;
 *   - discarded: deleted outright, no row kept (2026-12-17). A later
 *     TP3-flip or TP2-floor event for an unknown client_id is
 *     acknowledged (status "discarded", whitelisted received ack)
 *     without storing anything — never a resurrected draft, signal
 *     or email. Only a waiting-TP3 record can create a draft.
 */
const crypto = require('crypto');
const { PAIRS } = require('./prices');

// The indicator's 16 pairs, in its own no-slash form.
const INDICATOR_PAIRS = [
  'AUDJPY', 'AUDUSD', 'CADJPY', 'CHFJPY', 'EURAUD', 'EURGBP', 'EURJPY',
  'EURUSD', 'GBPAUD', 'GBPJPY', 'GBPUSD', 'NZDJPY', 'NZDUSD', 'USDCAD',
  'USDCHF', 'USDJPY',
];
const TIMEFRAMES = ['W1', 'D1', 'H4', 'H1', 'M15'];
const RANKS = ['DOM', 'MAJ', 'MIN', ''];

// "EURUSD" -> "EUR/USD" for the pairs the public page carries, else null.
function publicPair(pair) {
  const found = PAIRS.find((p) => p.pair.replace('/', '') === pair);
  return found ? found.pair : null;
}

function ingestConfigured() {
  const key = process.env.FIVE_NINE_ENTRY_INGEST_KEY || '';
  return key.length >= 24;
}

// Constant-time key check: both sides are hashed first, so neither the
// key nor its length can be read from the timing. Returns false when
// the endpoint is not configured — the caller answers 503 before this.
function ingestKeyOk(candidate) {
  const expected = process.env.FIVE_NINE_ENTRY_INGEST_KEY || '';
  if (expected.length < 24 || typeof candidate !== 'string' || !candidate) return false;
  const a = crypto.createHash('sha256').update(candidate).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

const TIME_RE = /^(\d{4})\.(\d{2})\.(\d{2}) (\d{2}):(\d{2}):(\d{2})$/;
function validTimeString(s) {
  if (typeof s !== 'string') return false;
  const m = TIME_RE.exec(s);
  if (!m) return false;
  const [, y, mo, d, h, mi, se] = m.map(Number);
  if (h > 23 || mi > 59 || se > 59) return false;
  // Round-trip through a UTC date so 2026.02.30 and month 13 are refused.
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

const positive = (v) => typeof v === 'number' && Number.isFinite(v) && v > 0;

/**
 * Validate one contract record. Returns the cleaned record, or null for
 * anything invalid — the route answers one generic 400 either way, so a
 * bad request never learns which field or level was wrong. The
 * indicator only sends checked snapshots; the server still checks every
 * enum, price side and time itself.
 */
function validateRecord(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const b = body;
  if (typeof b.client_id !== 'string' || !/^[A-Za-z0-9._-]{1,80}$/.test(b.client_id)) return null;
  if (!INDICATOR_PAIRS.includes(b.pair)) return null;
  if (!TIMEFRAMES.includes(b.timeframe)) return null;
  if (b.direction !== 'BUY' && b.direction !== 'SELL') return null;
  if (!RANKS.includes(b.rank)) return null;
  if (![b.opening_price, b.stop_loss, b.tp1, b.tp2].every(positive)) return null;
  if (!validTimeString(b.opening_time) || !validTimeString(b.renko_dot_time)) return null;
  if (b.renko_dot !== 'MAIN' && b.renko_dot !== 'WEAK') return null;
  // Stop on the losing side, TP1 then TP2 (farther) on the winning side.
  if (b.direction === 'BUY' && !(b.stop_loss < b.opening_price && b.opening_price < b.tp1 && b.tp1 < b.tp2)) return null;
  if (b.direction === 'SELL' && !(b.stop_loss > b.opening_price && b.opening_price > b.tp1 && b.tp1 > b.tp2)) return null;
  if (b.tp3_status !== 'waiting' && b.tp3_status !== 'flipped') return null;
  let tp3Price = null;
  let tp3Time = null;
  if (b.tp3_status === 'flipped') {
    // A flipped TP3 must carry its price and time. No side check: the
    // 5-of-9 flip can print anywhere, and that is the record's fact.
    if (!positive(b.tp3_price) || !validTimeString(b.tp3_time)) return null;
    tp3Price = b.tp3_price;
    tp3Time = b.tp3_time;
  }
  // A waiting TP3 is stored with no price and no time, whatever rode along.
  const floorFields = ['tp2_floor_reached', 'tp2_floor_price', 'tp2_floor_time'];
  const floorPresent = floorFields.filter((f) => Object.prototype.hasOwnProperty.call(b, f));
  let floor = null;
  if (floorPresent.length) {
    // Strictly all-or-none, only after TP3, and only when TP3 finished
    // beyond TP2 in the profit direction. Equality with TP2 is a reach;
    // a gap through TP2 is also a reach. TP3 at/before TP2 never arms it.
    if (floorPresent.length !== floorFields.length || b.tp2_floor_reached !== true ||
        b.tp3_status !== 'flipped' || !positive(b.tp2_floor_price) ||
        !validTimeString(b.tp2_floor_time) ||
        !tp2FloorPriceValid(b.direction, b.tp2, tp3Price, b.tp2_floor_price)) return null;
    floor = { price: b.tp2_floor_price, time: b.tp2_floor_time };
  }
  // Previous closed D1 bar (owner order, 2026-12-31): optional, and
  // strictly all-or-none like the floor fields — a partial set, a
  // non-positive value, or a high below the low makes the whole record
  // invalid. Absent on records from older indicator versions.
  const prevFields = ['prev_open', 'prev_high', 'prev_low', 'prev_close'];
  const prevPresent = prevFields.filter((f) => Object.prototype.hasOwnProperty.call(b, f));
  let prev = null;
  if (prevPresent.length) {
    if (prevPresent.length !== prevFields.length ||
        !prevFields.every((f) => positive(b[f])) ||
        b.prev_high < b.prev_low) return null;
    prev = { open: b.prev_open, high: b.prev_high, low: b.prev_low, close: b.prev_close };
  }
  return {
    client_id: b.client_id,
    pair: b.pair,
    timeframe: b.timeframe,
    direction: b.direction,
    rank: b.rank,
    opening_price: b.opening_price,
    opening_time: b.opening_time,
    stop_loss: b.stop_loss,
    renko_dot: b.renko_dot,
    renko_dot_time: b.renko_dot_time,
    tp1: b.tp1,
    tp2: b.tp2,
    tp3_status: b.tp3_status,
    tp3_price: tp3Price,
    tp3_time: tp3Time,
    tp2_floor_reached: !!floor,
    tp2_floor_price: floor ? floor.price : null,
    tp2_floor_time: floor ? floor.time : null,
    prev_open: prev ? prev.open : null,
    prev_high: prev ? prev.high : null,
    prev_low: prev ? prev.low : null,
    prev_close: prev ? prev.close : null,
  };
}

// The floor is armed only by a TP3 beyond TP2 in the profit direction.
function tp2FloorArmed(direction, tp2, tp3Price) {
  if (!positive(tp2) || !positive(tp3Price)) return false;
  return direction === 'BUY' ? tp3Price > tp2
    : direction === 'SELL' ? tp3Price < tp2 : false;
}
function tp2FloorPriceValid(direction, tp2, tp3Price, floorPrice) {
  if (!tp2FloorArmed(direction, tp2, tp3Price) || !positive(floorPrice)) return false;
  return direction === 'BUY' ? floorPrice <= tp2 : floorPrice >= tp2;
}

/**
 * Check a floor event against the PUBLISHED signal, never the levels a
 * resend claims. A completed TP3 already on the signal is authoritative;
 * the record's TP3 price is used only when this same record is the first
 * completion, and even then direction and TP2 come from the signal.
 */
function tp2FloorValidForSignal(signal, record) {
  if (!signal || !record || !record.tp2_floor_reached || signal.tp2 == null ||
      record.tp3_status !== 'flipped' || !validTimeString(record.tp2_floor_time)) return false;
  const tp3Price = signal.tp3_status === 'flipped' ? signal.tp3_price : record.tp3_price;
  return tp2FloorPriceValid(signal.direction, signal.tp2, tp3Price, record.tp2_floor_price);
}

/**
 * Why a draft cannot be published, in plain Owner-page words, or null
 * when it can. Signals here are D1 only and the public page carries all
 * 16 indicator pairs — a non-D1 draft is kept for the owner to read and
 * never published. The pair check stays as a guard if the sets ever drift.
 */
function publishBlockReason(draft) {
  if (!draft) return 'Draft not found.';
  if (draft.status === 'published') return 'Already published.';
  if (draft.status === 'discarded') return 'Discarded — a discarded draft cannot be published.';
  if (draft.timeframe !== 'D1') {
    return `Not D1 (${draft.timeframe}) — signals on this site are D1 only, so this draft cannot be published.`;
  }
  if (!publicPair(draft.pair)) {
    return `${draft.pair} is not one of the pairs on the public page, so this draft cannot be published.`;
  }
  return null;
}

// A published Five Nine Entry signal carries three targets; a signal
// typed in by hand (legacy) has the one take_profit column only.
function isThreeTp(signal) {
  return !!signal && signal.tp1 != null && signal.tp2 != null;
}

// TP3 in plain words for the Owner page only. The time is the
// indicator's broker-time string, and says so.
function tp3Label(row) {
  if (row && row.tp3_status === 'flipped') {
    return `Flipped at ${row.tp3_price} (${row.tp3_time} broker time)`;
  }
  return 'Waiting for the 5-of-9 flip';
}

// Buyer-facing TP3 words: status only. No trigger, price, time,
// indicator or strategy detail ever leaves the Owner area.
function customerTp3Label(row) {
  return row && row.tp3_status === 'flipped' ? 'Completed' : 'Open';
}

module.exports = {
  INDICATOR_PAIRS, TIMEFRAMES, publicPair, ingestConfigured, ingestKeyOk,
  validateRecord, publishBlockReason, isThreeTp, tp3Label, customerTp3Label,
  tp2FloorArmed, tp2FloorPriceValid, tp2FloorValidForSignal, validTimeString,
};
