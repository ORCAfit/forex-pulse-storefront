'use strict';
/**
 * SQLite storage (Node 24 built-in node:sqlite — no extra dependency).
 * DATABASE_PATH env var points at the file; on Render this is on the
 * persistent disk (/var/data/forex-pulse.db). Locally it defaults to
 * ./data/forex-pulse.db so signals/orders survive restarts.
 */
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const DB_PATH = process.env.DATABASE_PATH || path.join(__dirname, '..', 'data', 'forex-pulse.db');
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL;');
db.exec(`
  CREATE TABLE IF NOT EXISTS signals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    pair TEXT NOT NULL,
    direction TEXT NOT NULL CHECK (direction IN ('BUY','SELL')),
    entry REAL NOT NULL,
    take_profit REAL NOT NULL,
    stop_loss REAL NOT NULL,
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','won','lost','closed')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    closed_at TEXT
  );
  CREATE TABLE IF NOT EXISTS orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    signal_id INTEGER NOT NULL REFERENCES signals(id),
    buyer_name TEXT NOT NULL,
    buyer_email TEXT NOT NULL,
    access_token TEXT NOT NULL UNIQUE,
    stripe_session_id TEXT,
    stripe_payment_intent TEXT,
    amount_cents INTEGER NOT NULL DEFAULT 2000,
    currency TEXT NOT NULL DEFAULT 'usd',
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','paid','failed')),
    email_status TEXT NOT NULL DEFAULT 'pending' CHECK (email_status IN ('pending','sent','failed','not_configured')),
    email_error TEXT,
    created_at TEXT NOT NULL,
    paid_at TEXT
  );
  CREATE TABLE IF NOT EXISTS indicator_orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    product TEXT NOT NULL CHECK (product IN ('flr','fbpi','bundle')),
    buyer_name TEXT NOT NULL,
    buyer_email TEXT NOT NULL,
    access_token TEXT NOT NULL UNIQUE,
    stripe_session_id TEXT,
    stripe_payment_intent TEXT,
    amount_cents INTEGER NOT NULL,
    currency TEXT NOT NULL DEFAULT 'usd',
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','paid','failed')),
    email_status TEXT NOT NULL DEFAULT 'pending' CHECK (email_status IN ('pending','sent','failed','not_configured')),
    email_error TEXT,
    created_at TEXT NOT NULL,
    paid_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_signals_status ON signals(status);
  CREATE INDEX IF NOT EXISTS idx_signals_created ON signals(created_at);
  CREATE INDEX IF NOT EXISTS idx_orders_token ON orders(access_token);
  CREATE INDEX IF NOT EXISTS idx_orders_session ON orders(stripe_session_id);
  CREATE INDEX IF NOT EXISTS idx_orders_buyer_email ON orders(buyer_email);
  CREATE INDEX IF NOT EXISTS idx_indicator_orders_token ON indicator_orders(access_token);
  CREATE INDEX IF NOT EXISTS idx_indicator_orders_session ON indicator_orders(stripe_session_id);
  -- Leads left by visitors through Ask Forex Pulse: an email address
  -- or a Telegram handle, from someone with a question about the 5 PM
  -- signal update or because the assistant could not answer. Owner-only
  -- — never shown publicly, never used
  -- for anything except the owner getting back to that visitor.
  CREATE TABLE IF NOT EXISTS leads (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    contact TEXT NOT NULL,
    contact_type TEXT NOT NULL CHECK (contact_type IN ('email','telegram')),
    reason TEXT NOT NULL CHECK (reason IN ('unanswered','signal_5pm','other')),
    note TEXT,
    status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','contacted')),
    created_at TEXT NOT NULL,
    contacted_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_leads_status ON leads(status);
  CREATE INDEX IF NOT EXISTS idx_leads_created ON leads(created_at);
  -- Signal alert subscribers: visitors who asked to be emailed when a
  -- new D1 signal posts (the email option in the public "Get signal
  -- alerts" box). Owner-only — never shown publicly, and used only
  -- for that one alert email per new signal. The active flag lets the
  -- owner (or a re-subscribe) turn a row off/on without deleting the record.
  CREATE TABLE IF NOT EXISTS alert_subscribers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL UNIQUE,
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    unsubscribed_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_alert_subscribers_active ON alert_subscribers(active);
  -- Visitor counting (aggregate counts only — no cookies, no personal
  -- data, no IP addresses, no fingerprinting). One row per metric per
  -- day (ET), so the weekly check can read totals without any passkey.
  CREATE TABLE IF NOT EXISTS visitor_counts (
    day TEXT NOT NULL,
    metric TEXT NOT NULL,
    count INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, metric)
  );
`);

const nowIso = () => new Date().toISOString();

function createSignal({ pair, direction, entry, takeProfit, stopLoss }) {
  const ts = nowIso();
  const r = db.prepare(
    'INSERT INTO signals (pair, direction, entry, take_profit, stop_loss, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)'
  ).run(pair, direction, entry, takeProfit, stopLoss, 'open', ts, ts);
  return getSignal(r.lastInsertRowid);
}

function getSignal(id) {
  return db.prepare('SELECT * FROM signals WHERE id = ?').get(id) || null;
}

function listSignals(status) {
  if (status) {
    return db.prepare('SELECT * FROM signals WHERE status = ? ORDER BY created_at DESC').all(status);
  }
  return db.prepare('SELECT * FROM signals ORDER BY created_at DESC').all();
}

function setSignalStatus(id, status) {
  const ts = nowIso();
  db.prepare('UPDATE signals SET status = ?, updated_at = ?, closed_at = ? WHERE id = ?')
    .run(status, ts, status === 'open' ? null : ts, id);
  return getSignal(id);
}

function deleteSignal(id) {
  db.prepare('DELETE FROM signals WHERE id = ?').run(id);
}

function createOrder({ signalId, buyerName, buyerEmail, accessToken }) {
  const ts = nowIso();
  const r = db.prepare(
    'INSERT INTO orders (signal_id, buyer_name, buyer_email, access_token, status, email_status, created_at) VALUES (?,?,?,?,?,?,?)'
  ).run(signalId, buyerName, buyerEmail, accessToken, 'pending', 'pending', ts);
  return getOrder(r.lastInsertRowid);
}

function getOrder(id) {
  return db.prepare('SELECT * FROM orders WHERE id = ?').get(id) || null;
}

function getOrderByToken(token) {
  return db.prepare('SELECT * FROM orders WHERE access_token = ?').get(token) || null;
}

function getOrderBySession(sessionId) {
  return db.prepare('SELECT * FROM orders WHERE stripe_session_id = ?').get(sessionId) || null;
}

function setOrderSession(id, sessionId) {
  db.prepare('UPDATE orders SET stripe_session_id = ? WHERE id = ?').run(sessionId, id);
  return getOrder(id);
}

function markOrderPaid(id, paymentIntent) {
  const ts = nowIso();
  db.prepare("UPDATE orders SET status = 'paid', stripe_payment_intent = ?, paid_at = ? WHERE id = ?")
    .run(paymentIntent || null, ts, id);
  return getOrder(id);
}

function setOrderEmailStatus(id, emailStatus, error) {
  db.prepare('UPDATE orders SET email_status = ?, email_error = ? WHERE id = ?')
    .run(emailStatus, error || null, id);
  return getOrder(id);
}

function listOrders() {
  return db.prepare(`
    SELECT o.*, s.pair AS signal_pair, s.direction AS signal_direction
    FROM orders o JOIN signals s ON s.id = o.signal_id
    ORDER BY o.created_at DESC
  `).all();
}

// --- First-purchase bonus (Forex Pulse Profit Calculator) -----------------
// A signal buyer gets the calculator free ONLY with their first-ever paid
// signal order. The check is by buyer_email across the orders table:
// count paid signal orders for that email created BEFORE this one
// (smaller id — ids grow in creation order). Email is compared
// case-insensitively (a buyer who types Bob@x.com one day and bob@x.com
// the next is the same buyer). A repeat buyer — same email, next day or
// any later purchase — never sees the bonus again, on any delivery path
// (success page, unlock page, unlock email, or the download route
// itself). A later purchase never takes the bonus away from the first
// order's own link: the first order keeps counting zero earlier orders.
function countEarlierPaidSignalOrders(email, excludeOrderId) {
  const row = db.prepare(
    "SELECT COUNT(*) AS n FROM orders WHERE LOWER(buyer_email) = LOWER(?) AND status = 'paid' AND id < ?"
  ).get(email, excludeOrderId);
  return row ? row.n : 0;
}

function isFirstPaidSignalOrder(order) {
  if (!order || order.status !== 'paid') return false;
  return countEarlierPaidSignalOrders(order.buyer_email, order.id) === 0;
}

function countWonLost() {
  const row = db.prepare(
    "SELECT SUM(CASE WHEN status='won' THEN 1 ELSE 0 END) AS won, SUM(CASE WHEN status='lost' THEN 1 ELSE 0 END) AS lost FROM signals"
  ).get();
  return { won: row.won || 0, lost: row.lost || 0 };
}

// Win/loss per pair, from finished signals only (status won/lost).
// One row per pair that has at least one finished signal.
function pairWinLoss() {
  return db.prepare(`
    SELECT pair,
      SUM(CASE WHEN status='won' THEN 1 ELSE 0 END) AS won,
      SUM(CASE WHEN status='lost' THEN 1 ELSE 0 END) AS lost,
      SUM(CASE WHEN status IN ('won','lost') THEN 1 ELSE 0 END) AS finished
    FROM signals
    WHERE status IN ('won','lost')
    GROUP BY pair ORDER BY pair
  `).all();
}

// --- Leads (Ask Forex Pulse lead capture — Owner view only) --------------
function createLead({ contact, contactType, reason, note }) {
  const ts = nowIso();
  const r = db.prepare(
    'INSERT INTO leads (contact, contact_type, reason, note, status, created_at) VALUES (?,?,?,?,?,?)'
  ).run(contact, contactType, reason, note || null, 'new', ts);
  return getLead(r.lastInsertRowid);
}

function getLead(id) {
  return db.prepare('SELECT * FROM leads WHERE id = ?').get(id) || null;
}

function listLeads() {
  return db.prepare('SELECT * FROM leads ORDER BY created_at DESC').all();
}

function setLeadContacted(id) {
  const ts = nowIso();
  db.prepare("UPDATE leads SET status = 'contacted', contacted_at = ? WHERE id = ?").run(ts, id);
  return getLead(id);
}

function deleteLead(id) {
  db.prepare('DELETE FROM leads WHERE id = ?').run(id);
}

// --- Signal alert subscribers (email alerts — Owner view only) ---------
// Email is stored lower-cased; the UNIQUE constraint makes duplicates
// impossible. A re-subscribe after an unsubscribe reactivates the row.
function subscribeAlert(email) {
  const ts = nowIso();
  const existing = db.prepare('SELECT * FROM alert_subscribers WHERE email = ?').get(email);
  if (existing) {
    if (existing.active) return { subscriber: existing, already: true };
    db.prepare('UPDATE alert_subscribers SET active = 1, unsubscribed_at = NULL WHERE id = ?').run(existing.id);
    return { subscriber: getAlertSubscriber(existing.id), already: false, reactivated: true };
  }
  const r = db.prepare('INSERT INTO alert_subscribers (email, active, created_at) VALUES (?,?,?)')
    .run(email, 1, ts);
  return { subscriber: getAlertSubscriber(r.lastInsertRowid), already: false };
}

function getAlertSubscriber(id) {
  return db.prepare('SELECT * FROM alert_subscribers WHERE id = ?').get(id) || null;
}

function listAlertSubscribers() {
  return db.prepare('SELECT * FROM alert_subscribers ORDER BY created_at DESC').all();
}

function listActiveAlertSubscribers() {
  return db.prepare('SELECT * FROM alert_subscribers WHERE active = 1 ORDER BY created_at ASC').all();
}

function countActiveAlertSubscribers() {
  const row = db.prepare('SELECT COUNT(*) AS n FROM alert_subscribers WHERE active = 1').get();
  return row ? row.n : 0;
}

function setAlertSubscriberActive(id, active) {
  const ts = nowIso();
  db.prepare('UPDATE alert_subscribers SET active = ?, unsubscribed_at = ? WHERE id = ?')
    .run(active ? 1 : 0, active ? null : ts, id);
  return getAlertSubscriber(id);
}

function deleteAlertSubscriber(id) {
  db.prepare('DELETE FROM alert_subscribers WHERE id = ?').run(id);
}

// --- Indicator orders (MT4 .ex4 sales; separate from signal orders) -------
function createIndicatorOrder({ product, buyerName, buyerEmail, accessToken, amountCents }) {
  const ts = nowIso();
  const r = db.prepare(
    'INSERT INTO indicator_orders (product, buyer_name, buyer_email, access_token, amount_cents, status, email_status, created_at) VALUES (?,?,?,?,?,?,?,?)'
  ).run(product, buyerName, buyerEmail, accessToken, amountCents, 'pending', 'pending', ts);
  return getIndicatorOrder(r.lastInsertRowid);
}

function getIndicatorOrder(id) {
  return db.prepare('SELECT * FROM indicator_orders WHERE id = ?').get(id) || null;
}

function getIndicatorOrderByToken(token) {
  return db.prepare('SELECT * FROM indicator_orders WHERE access_token = ?').get(token) || null;
}

function getIndicatorOrderBySession(sessionId) {
  return db.prepare('SELECT * FROM indicator_orders WHERE stripe_session_id = ?').get(sessionId) || null;
}

function setIndicatorOrderSession(id, sessionId) {
  db.prepare('UPDATE indicator_orders SET stripe_session_id = ? WHERE id = ?').run(sessionId, id);
  return getIndicatorOrder(id);
}

function markIndicatorOrderPaid(id, paymentIntent) {
  const ts = nowIso();
  db.prepare("UPDATE indicator_orders SET status = 'paid', stripe_payment_intent = ?, paid_at = ? WHERE id = ?")
    .run(paymentIntent || null, ts, id);
  return getIndicatorOrder(id);
}

function setIndicatorOrderEmailStatus(id, emailStatus, error) {
  db.prepare('UPDATE indicator_orders SET email_status = ?, email_error = ? WHERE id = ?')
    .run(emailStatus, error || null, id);
  return getIndicatorOrder(id);
}

function listIndicatorOrders() {
  return db.prepare('SELECT * FROM indicator_orders ORDER BY created_at DESC').all();
}

// --- Visitor counting (aggregate only) ------------------------------------
// Metrics: visit (landing page load), chat_open (Ask Forex Pulse panel
// opened), question (agent message sent), buy_click (unlock button or a
// checkout submit), contact_intent (visitor asked to be contacted / to
// book a call / to speak to someone), unanswered (agent had no answer).
const VISITOR_METRICS = ['visit', 'chat_open', 'question', 'buy_click', 'contact_intent', 'unanswered', 'lead', 'alert_subscribe'];

function todayET() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
}

function recordVisitorMetric(metric) {
  if (!VISITOR_METRICS.includes(metric)) return;
  db.prepare(`INSERT INTO visitor_counts (day, metric, count) VALUES (?,?,1)
    ON CONFLICT(day, metric) DO UPDATE SET count = count + 1`).run(todayET(), metric);
}

function getVisitorStats() {
  const rows = db.prepare('SELECT metric, SUM(count) AS total FROM visitor_counts GROUP BY metric').all();
  const totals = {};
  for (const m of VISITOR_METRICS) totals[m] = 0;
  for (const r of rows) if (r.metric in totals) totals[r.metric] = r.total;
  return totals;
}

module.exports = {
  db, nowIso, createSignal, getSignal, listSignals, setSignalStatus, deleteSignal,
  createOrder, getOrder, getOrderByToken, getOrderBySession, setOrderSession,
  markOrderPaid, setOrderEmailStatus, listOrders, countWonLost, pairWinLoss,
  countEarlierPaidSignalOrders, isFirstPaidSignalOrder,
  createLead, getLead, listLeads, setLeadContacted, deleteLead,
  subscribeAlert, getAlertSubscriber, listAlertSubscribers,
  listActiveAlertSubscribers, countActiveAlertSubscribers,
  setAlertSubscriberActive, deleteAlertSubscriber,
  createIndicatorOrder, getIndicatorOrder, getIndicatorOrderByToken,
  getIndicatorOrderBySession, setIndicatorOrderSession, markIndicatorOrderPaid,
  setIndicatorOrderEmailStatus, listIndicatorOrders,
  recordVisitorMetric, getVisitorStats, VISITOR_METRICS,
};
