'use strict';
/**
 * 4xPulse Bridge — Stealth Mode activation tokens (server-side only).
 *
 * A Stealth token is a pure checksum: 64 bits of splitmix64-style
 * mixing over (account, kind, expiry, SALT), printed as four groups of
 * four uppercase hex characters (XXXX-XXXX-XXXX-XXXX). The token
 * itself carries nothing decodable; the Bridge Executor EA recomputes
 * the same value from the MT4 account it is running on and compares.
 *
 * This module is a byte-exact port of the owner's minting tool
 * (make_stealth_token.py) and of StealthMix() in the Executor EA
 * source — all three MUST agree, and the test suite proves the Node
 * port against the Python generator's known-good vectors.
 *
 * Kinds: 'P' purchase ($99 one-time, never expires, expiry 0),
 * 'M' member (free while the membership runs; expiry is the YYYYMM of
 * the last valid month), 'MASTER' the owner's own token (account 0,
 * bound to no account, activates stealth on any account — Owner page
 * only, never given to customers).
 *
 * The SALT below is a code constant by design — the same value ships
 * inside the compiled .ex4, and customers never receive the .mq4
 * source. It is not a credential. This module is required only by
 * server code; nothing here is ever sent to a public page.
 */
const SALT = 0x243F6A8885A308D3n;
const MASK64 = 0xFFFFFFFFFFFFFFFFn;
const MIX_A = 0xBF58476D1CE4E5B9n;
const MIX_B = 0x94D049BB133111EBn;

const KIND_CODES = { P: 1n, M: 2n, MASTER: 9n };

function mix64(account, kindCode, expiry) {
  let x = ((BigInt(account) * 1000003n) & MASK64)
    ^ ((kindCode << 40n) & MASK64)
    ^ ((BigInt(expiry) * 97n) & MASK64)
    ^ SALT;
  let z = x;
  z = ((z ^ (z >> 30n)) * MIX_A) & MASK64;
  z = ((z ^ (z >> 27n)) * MIX_B) & MASK64;
  return (z ^ (z >> 31n)) & MASK64;
}

function formatToken(value) {
  const h = value.toString(16).toUpperCase().padStart(16, '0');
  return `${h.slice(0, 4)}-${h.slice(4, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}`;
}

function validYyyymm(v) {
  if (!Number.isInteger(v)) return false;
  const year = Math.floor(v / 100);
  const month = v % 100;
  return v >= 100000 && v <= 999999 && year >= 2020 && month >= 1 && month <= 12;
}

/**
 * Mint a Stealth token.
 *   mintStealthToken(account, 'P')            — purchase, never expires
 *   mintStealthToken(account, 'M', yyyymm)    — member, last valid month
 * Account must be a positive integer MT4 account number.
 */
function mintStealthToken(account, kind, expiryYYYYMM) {
  if (!Number.isInteger(account) || account <= 0) {
    throw new Error('account must be a positive integer MT4 account number');
  }
  if (kind !== 'P' && kind !== 'M') {
    throw new Error("kind must be 'P' (purchase) or 'M' (member)");
  }
  let expiry = 0;
  if (kind === 'M') {
    if (!validYyyymm(expiryYYYYMM)) {
      throw new Error('member tokens need a valid expiry month (YYYYMM)');
    }
    expiry = expiryYYYYMM;
  }
  return formatToken(mix64(account, KIND_CODES[kind], expiry));
}

/** The owner's master token: account 0, kind MASTER, never expires. */
function mintMasterToken() {
  return formatToken(mix64(0, KIND_CODES.MASTER, 0));
}

/**
 * The YYYYMM expiry for a member token: the month the member's current
 * paid period ends (the token stays valid through that whole month,
 * matching the Executor's check against its own calendar month).
 * Takes the subscriber's current_period_end (ISO timestamp).
 */
function memberExpiryYYYYMM(currentPeriodEnd) {
  if (!currentPeriodEnd) return null;
  const d = new Date(currentPeriodEnd);
  if (Number.isNaN(d.getTime())) return null;
  return d.getUTCFullYear() * 100 + (d.getUTCMonth() + 1);
}

module.exports = { mintStealthToken, mintMasterToken, memberExpiryYYYYMM, validYyyymm };
