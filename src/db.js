'use strict';
/**
 * SQLite storage (Node 24 built-in node:sqlite — no extra dependency).
 * DATABASE_PATH env var points at the file; on Render this is on the
 * persistent disk (/var/data/forex-pulse.db). Locally it defaults to
 * ./data/forex-pulse.db so signals/orders survive restarts.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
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
    product TEXT NOT NULL CHECK (product IN ('flr','fbpi','bundle','bridge','stealth')),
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
  -- Stealth Mode token mints (2026-12-28): one row per MT4 account
  -- number a buyer or member has minted a Stealth token for, from
  -- their download page. The token itself is a pure checksum and is
  -- recomputed on every page render — only the account is recorded,
  -- never the token. kind 'P' = $99 purchase entitlement (keyed by
  -- the buyer's email), 'M' = membership (keyed by the member's
  -- email). The Bridge licence covers up to three accounts; the
  -- routes enforce that cap against these rows.
  CREATE TABLE IF NOT EXISTS stealth_mints (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    buyer_email TEXT NOT NULL,
    account INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('P','M')),
    created_at TEXT NOT NULL,
    UNIQUE (buyer_email, account, kind)
  );
  CREATE INDEX IF NOT EXISTS idx_stealth_mints_email ON stealth_mints(buyer_email, kind);
  -- Member 5 PM Rule boards (owner order 2026-12-29): one row per
  -- subscriber per session date — the member's own Forex 5 PM Rule
  -- board for that day (the 16 pairs' direction / key levels / setup /
  -- read state) as JSON. Saved on the site against the membership so
  -- the board opens with the member's entries on any device that
  -- opens their personal link. Access is never read from this table:
  -- the routes re-check the subscription on every hit, exactly like
  -- the member Bridge page.
  CREATE TABLE IF NOT EXISTS member_boards (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    subscriber_id INTEGER NOT NULL,
    board_date TEXT NOT NULL,
    data TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (subscriber_id, board_date)
  );
  -- Robot build jobs (auto-compile delivery, owner order 2026-12-28):
  -- a Bridge buyer or member enters their MT4 account numbers (up to
  -- three) on their download page / Bridge page, and one row here is
  -- one personal-robot build. A worker program on the owner's VPS
  -- polls the queued rows over a signed API, patches the licence into
  -- a copy of the Executor source, compiles it in MetaEditor, and
  -- posts the compiled .ex4 back; the site emails it to the buyer and
  -- deletes its copy — the .ex4 is never stored here beyond the send
  -- and never served by any route. kind 'purchase' = Bridge buyer
  -- (licence MODE 2, never expires), 'member' = subscriber (MODE 1,
  -- expiry carries the member's current paid period end). Re-entering
  -- account numbers while a job is still queued replaces that job's
  -- accounts; once a job is done or failed, a new entry is a new job.
  CREATE TABLE IF NOT EXISTS robot_build_jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL,
    buyer_name TEXT,
    kind TEXT NOT NULL CHECK (kind IN ('purchase','member')),
    accounts TEXT NOT NULL,
    expiry TEXT,
    status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','done','failed')),
    fail_reason TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    completed_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_robot_build_jobs_status ON robot_build_jobs(status, created_at);
  CREATE INDEX IF NOT EXISTS idx_robot_build_jobs_email ON robot_build_jobs(lower(email), kind, status);
  -- Course orders ("20 Pips a Day — The 4xPulse D1 Method Course",
  -- $97 one-time; owner-approved package 2026-12-23): separate from
  -- signal and indicator orders, same shape as indicator_orders. One
  -- product only, so no product column — the package is defined in
  -- src/course.js.
  CREATE TABLE IF NOT EXISTS course_orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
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
  CREATE INDEX IF NOT EXISTS idx_course_orders_token ON course_orders(access_token);
  CREATE INDEX IF NOT EXISTS idx_course_orders_session ON course_orders(stripe_session_id);
  -- Leads left by visitors through Ask Forex Pulse: an email address
  -- or a Telegram handle, from someone with a question about the 6 PM
  -- signal update or because the assistant could not answer. Owner-only
  -- — never shown publicly, never used
  -- for anything except the owner getting back to that visitor.
  CREATE TABLE IF NOT EXISTS leads (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    contact TEXT NOT NULL,
    contact_type TEXT NOT NULL CHECK (contact_type IN ('email','telegram')),
    reason TEXT NOT NULL CHECK (reason IN ('unanswered','signal_5pm','other','tech_support')),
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
  -- Nightly database backups (Build Two, 2026-12-19): one row per
  -- backup run — snapshot outcome plus the owner-email outcome — so a
  -- failure is visible in the Owner Store health area, never silent.
  CREATE TABLE IF NOT EXISTS db_backups (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at TEXT NOT NULL,
    filename TEXT,
    size_bytes INTEGER,
    status TEXT NOT NULL CHECK (status IN ('ok','failed')),
    email_status TEXT NOT NULL DEFAULT 'none',
    error TEXT
  );
  -- Owner app announcements (2026-12-19): one row per channel per
  -- press of the Owner "Post app link to Telegram & Discord" button
  -- (src/notify.js postAppAnnouncement), so every deliberate post is on
  -- record with its per-channel outcome and the Owner page can show
  -- the last result under the button. status mirrors the notify
  -- channel results: sent | failed | not_configured.
  CREATE TABLE IF NOT EXISTS app_announcements (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    channel TEXT NOT NULL CHECK (channel IN ('telegram','discord')),
    status TEXT NOT NULL CHECK (status IN ('sent','failed','not_configured')),
    error TEXT,
    created_at TEXT NOT NULL
  );
  -- Self-watch state (Build Three, 2026-12-19): one row per watched
  -- check with its last known status, so a failure alerts the owner
  -- once on the OK -> bad transition (and once on recovery) and a
  -- restart never re-alerts for a failure already reported.
  CREATE TABLE IF NOT EXISTS watch_state (
    check_id TEXT PRIMARY KEY,
    status TEXT NOT NULL CHECK (status IN ('ok','bad')),
    since_at TEXT NOT NULL,
    alerted_at TEXT,
    updated_at TEXT NOT NULL
  );
  -- Visitor counting (aggregate counts only — no cookies, no personal
  -- data, no IP addresses, no fingerprinting). One row per metric per
  -- day (ET), so the weekly check can read totals without any passkey.
  CREATE TABLE IF NOT EXISTS visitor_counts (
    day TEXT NOT NULL,
    metric TEXT NOT NULL,
    count INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, metric)
  );
  -- Small key/value store for site-level facts the code itself must
  -- remember across restarts (today: the Stripe subscription price id,
  -- created once through the API and reused after — see server.js).
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT
  );
  -- Monthly subscription (owner order 2026-12-20): one row per Stripe
  -- subscription for the $199/month all-signals plan. There are no
  -- customer accounts on this site: the row is keyed by the buyer's
  -- email, and access runs through the unguessable access_token (the
  -- personal subscriber link /s/<token>). status mirrors Stripe
  -- ('active', 'trialing', 'past_due', 'canceled', ...) plus the local
  -- 'revoked' the Owner revoke control sets. current_period_end is the
  -- paid-through instant (ISO): access runs to the end of the paid
  -- month even after a cancel, then stops (see subscriberHasAccess).
  -- calculator_granted records that this email already received the
  -- free Profit Calculator through the subscription, so the shared
  -- once-per-email-ever rule can keep it from ever going out twice.
  CREATE TABLE IF NOT EXISTS subscribers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL UNIQUE,
    stripe_customer_id TEXT,
    stripe_subscription_id TEXT UNIQUE,
    status TEXT NOT NULL DEFAULT 'active',
    current_period_end TEXT,
    access_token TEXT NOT NULL UNIQUE,
    referral_code TEXT,
    referred_by_subscriber_id INTEGER REFERENCES subscribers(id),
    referral_bonus_period_end TEXT,
    calculator_granted INTEGER NOT NULL DEFAULT 0,
    welcome_email_status TEXT NOT NULL DEFAULT 'pending' CHECK (welcome_email_status IN ('pending','sent','failed','not_configured')),
    welcome_email_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_subscribers_token ON subscribers(access_token);
  CREATE INDEX IF NOT EXISTS idx_subscribers_subscription ON subscribers(stripe_subscription_id);
  -- NOTE: the unique index on subscribers(referral_code) is created in
  -- the affiliate migration block below, AFTER the column is added —
  -- creating it here crashes the boot on any database whose subscribers
  -- table predates the referral program ("no such column:
  -- referral_code", the 2027-01-01 failed deploy).
  -- Affiliate referrals (owner order 2027-01-01): one row per new
  -- paid subscriber who joined through a member's referral link and
  -- earned that member one free month. referred_subscriber_id is
  -- UNIQUE — a new subscriber can generate at most one referral
  -- reward, ever, and a webhook replay can never grant twice. The
  -- row is the permanent record: who referred, who joined, when,
  -- and the membership end before/after the free month landed.
  CREATE TABLE IF NOT EXISTS referrals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    referrer_subscriber_id INTEGER NOT NULL REFERENCES subscribers(id),
    referred_subscriber_id INTEGER NOT NULL UNIQUE REFERENCES subscribers(id),
    referred_email TEXT NOT NULL,
    created_at TEXT NOT NULL,
    reward_granted_at TEXT,
    referrer_period_end_before TEXT,
    referrer_period_end_after TEXT,
    member_email_status TEXT NOT NULL DEFAULT 'pending' CHECK (member_email_status IN ('pending','sent','failed','not_configured')),
    member_email_error TEXT,
    admin_email_status TEXT NOT NULL DEFAULT 'pending' CHECK (admin_email_status IN ('pending','sent','failed','not_configured')),
    admin_email_error TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_referrals_referrer ON referrals(referrer_subscriber_id);
  -- One row per signal per subscriber who was ACTIVE when that signal
  -- was published: the record that the unlocked signal email was
  -- delivered to them (src/subscriptions.js). It is also the recipient
  -- list for that signal's TP3 close-recommendation email — a
  -- subscriber counts as a recipient of exactly the signals published
  -- while they were active, never of earlier or later ones.
  CREATE TABLE IF NOT EXISTS signal_subscriber_deliveries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    signal_id INTEGER NOT NULL REFERENCES signals(id),
    subscriber_id INTEGER NOT NULL REFERENCES subscribers(id),
    email TEXT NOT NULL,
    email_status TEXT NOT NULL DEFAULT 'pending' CHECK (email_status IN ('pending','sent','failed','not_configured')),
    email_error TEXT,
    created_at TEXT NOT NULL,
    sent_at TEXT,
    UNIQUE (signal_id, subscriber_id)
  );
  CREATE INDEX IF NOT EXISTS idx_sub_deliveries_signal ON signal_subscriber_deliveries(signal_id);
  -- TP3 close-recommendation emails to subscribers: one row per
  -- recommendation per delivered subscriber, mirroring the paid-order
  -- rows in signal_tp3_recommendation_emails. UNIQUE makes release
  -- retries and resends duplicate-safe; a sent row is never resent.
  CREATE TABLE IF NOT EXISTS signal_tp3_recommendation_subscriber_emails (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    recommendation_id INTEGER NOT NULL REFERENCES signal_tp3_recommendations(id),
    signal_id INTEGER NOT NULL REFERENCES signals(id),
    subscriber_id INTEGER NOT NULL REFERENCES subscribers(id),
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','failed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    sent_at TEXT,
    UNIQUE (signal_id, subscriber_id)
  );
  CREATE INDEX IF NOT EXISTS idx_tp3_sub_emails_rec ON signal_tp3_recommendation_subscriber_emails(recommendation_id);
`);

// --- Affiliate referral columns on subscribers (2027-01-01) ---------------
// Databases created before the referral program have none of the
// three columns; add the missing ones, then backfill a referral code
// for every subscriber who lacks one (a code is a random public
// shareable id — unlike the access token it unlocks nothing).
{
  const cols = db.prepare('PRAGMA table_info(subscribers)').all().map((c) => c.name);
  const add = {
    referral_code: 'TEXT',
    referred_by_subscriber_id: 'INTEGER REFERENCES subscribers(id)',
    referral_bonus_period_end: 'TEXT',
  };
  for (const [name, type] of Object.entries(add)) {
    if (!cols.includes(name)) db.exec(`ALTER TABLE subscribers ADD COLUMN ${name} ${type}`);
  }
  const used = new Set(
    db.prepare('SELECT referral_code FROM subscribers WHERE referral_code IS NOT NULL').all().map((r) => r.referral_code)
  );
  const missing = db.prepare('SELECT id FROM subscribers WHERE referral_code IS NULL').all();
  for (const row of missing) {
    let code = crypto.randomBytes(18).toString('hex');
    while (used.has(code)) code = crypto.randomBytes(18).toString('hex');
    used.add(code);
    db.prepare('UPDATE subscribers SET referral_code = ? WHERE id = ?').run(code, row.id);
  }
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_subscribers_referral_code ON subscribers(referral_code)');
}

// --- Tech Support lead reason (2026-12-27) --------------------------------
// The leads table's original CHECK allows only the three assistant-lead
// reasons. Tech Support requests save with reason 'tech_support', so an
// existing table is rebuilt once with the widened CHECK — every row is
// copied across unchanged. Guarded by the table's own SQL: once the new
// CHECK is in place this block never runs again.
{
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='leads'").get();
  if (row && row.sql && !row.sql.includes("'tech_support'")) {
    db.exec(`
      BEGIN;
      CREATE TABLE leads_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        contact TEXT NOT NULL,
        contact_type TEXT NOT NULL CHECK (contact_type IN ('email','telegram')),
        reason TEXT NOT NULL CHECK (reason IN ('unanswered','signal_5pm','other','tech_support')),
        note TEXT,
        status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','contacted')),
        created_at TEXT NOT NULL,
        contacted_at TEXT
      );
      INSERT INTO leads_new (id, contact, contact_type, reason, note, status, created_at, contacted_at)
        SELECT id, contact, contact_type, reason, note, status, created_at, contacted_at FROM leads;
      DROP TABLE leads;
      ALTER TABLE leads_new RENAME TO leads;
      CREATE INDEX IF NOT EXISTS idx_leads_status ON leads(status);
      CREATE INDEX IF NOT EXISTS idx_leads_created ON leads(created_at);
      COMMIT;
    `);
  }
}

// --- Bridge product in indicator_orders (2026-12-28) -----------------------
// The Bridge (product 'bridge', added to the store 2026-12-27) sells
// through the indicator order flow, but the table's original CHECK
// allows only flr/fbpi/bundle — an order insert for 'bridge' would be
// rejected, so Bridge checkout could never start. An existing table is
// rebuilt once with the widened CHECK, every row copied unchanged.
// Guarded by the table's own SQL, exactly like the leads rebuild above.
{
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='indicator_orders'").get();
  if (row && row.sql && !row.sql.includes("'bridge'")) {
    db.exec(`
      BEGIN;
      CREATE TABLE indicator_orders_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        product TEXT NOT NULL CHECK (product IN ('flr','fbpi','bundle','bridge')),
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
      INSERT INTO indicator_orders_new (id, product, buyer_name, buyer_email, access_token, stripe_session_id, stripe_payment_intent, amount_cents, currency, status, email_status, email_error, created_at, paid_at)
        SELECT id, product, buyer_name, buyer_email, access_token, stripe_session_id, stripe_payment_intent, amount_cents, currency, status, email_status, email_error, created_at, paid_at FROM indicator_orders;
      DROP TABLE indicator_orders;
      ALTER TABLE indicator_orders_new RENAME TO indicator_orders;
      CREATE INDEX IF NOT EXISTS idx_indicator_orders_token ON indicator_orders(access_token);
      CREATE INDEX IF NOT EXISTS idx_indicator_orders_session ON indicator_orders(stripe_session_id);
      COMMIT;
    `);
  }
}

// --- Stealth add-on product in indicator_orders (2026-12-28) --------------
// Stealth Mode (product 'stealth', the $99 Bridge add-on) also sells
// through the indicator order flow; the table CHECK must allow it or
// the order insert is rejected and checkout can never start. Same
// one-time guarded rebuild as the Bridge widening above.
{
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='indicator_orders'").get();
  if (row && row.sql && !row.sql.includes("'stealth'")) {
    db.exec(`
      BEGIN;
      CREATE TABLE indicator_orders_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        product TEXT NOT NULL CHECK (product IN ('flr','fbpi','bundle','bridge','stealth')),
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
      INSERT INTO indicator_orders_new (id, product, buyer_name, buyer_email, access_token, stripe_session_id, stripe_payment_intent, amount_cents, currency, status, email_status, email_error, created_at, paid_at)
        SELECT id, product, buyer_name, buyer_email, access_token, stripe_session_id, stripe_payment_intent, amount_cents, currency, status, email_status, email_error, created_at, paid_at FROM indicator_orders;
      DROP TABLE indicator_orders;
      ALTER TABLE indicator_orders_new RENAME TO indicator_orders;
      CREATE INDEX IF NOT EXISTS idx_indicator_orders_token ON indicator_orders(access_token);
      CREATE INDEX IF NOT EXISTS idx_indicator_orders_session ON indicator_orders(stripe_session_id);
      COMMIT;
    `);
  }
}

// --- Five Nine Entry migrations (backward compatible) ---------------------
// Existing databases keep every row: the signals columns are added only
// when PRAGMA says they are missing, and they are all nullable, so a
// signal typed in by hand (one take_profit, no tp1/tp2/tp3) works
// exactly as before. A published Five Nine Entry signal stores
// take_profit = tp1 for the old NOT NULL column, shows all three targets
// to its buyer, and is EXCLUDED from automatic price closing (see
// src/prices.js evaluateSignals) — only the owner closes it by hand.
// The *_hit_at columns are Owner-only price-hit tracking for a published
// Five Nine signal (TP1 / TP2 / stop loss): the first time the live
// price touches each level, recorded by evaluateSignals. Record-only —
// a hit never changes the signal's status and never sends any email.
{
  const cols = db.prepare('PRAGMA table_info(signals)').all().map((c) => c.name);
  const add = {
    tp1: 'REAL', tp2: 'REAL', tp3_status: 'TEXT', tp3_price: 'REAL',
    tp3_time: 'TEXT', timeframe: 'TEXT', source: 'TEXT',
    tp1_hit_at: 'TEXT', tp2_hit_at: 'TEXT', sl_hit_at: 'TEXT',
    // Which automatic finish line closed the signal ('tp1', 'tp3' or
    // 'sl'), set only by the automatic won/lost recording; NULL for
    // hand-closed and still-open signals. The TP3 release path uses it
    // to tell a system-closed signal (still releasable) from a
    // hand-closed one (which supersedes the recommendation).
    auto_result: 'TEXT',
    // Previous closed D1 bar for the pair (owner order, 2026-12-31):
    // prev_open / prev_high / prev_low / prev_close, read by the
    // indicator at draft time and carried onto the signal at publish
    // (see publishFiveNineDraft). Buyer-only — rendered solely on the
    // unlocked signal views, never on a locked or public surface.
    // NULL when the draft carried no previous-day bar (older
    // indicator versions send none).
    prev_open: 'REAL', prev_high: 'REAL', prev_low: 'REAL', prev_close: 'REAL',
  };
  for (const [name, type] of Object.entries(add)) {
    if (!cols.includes(name)) db.exec(`ALTER TABLE signals ADD COLUMN ${name} ${type}`);
  }
  // The handwritten pair setup note mechanism was replaced the same
  // day by the automatic previous-day levels above: drop its snapshot
  // column wherever an earlier build added it. Nothing reads it.
  if (cols.includes('setup_note')) db.exec('ALTER TABLE signals DROP COLUMN setup_note');
}
db.exec(`
  -- Five Nine Entry drafts from the MT4 indicator (contract in
  -- src/five-nine-entry.js). Owner-only: a draft is never shown on any
  -- public page, API or alert. client_id is the indicator's own id for
  -- the record, so a resend (for example the TP3 flip) updates the same
  -- row instead of duplicating it. signal_id links the public signal
  -- once the owner publishes the draft.
  CREATE TABLE IF NOT EXISTS five_nine_entry_drafts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    client_id TEXT NOT NULL UNIQUE,
    pair TEXT NOT NULL,
    timeframe TEXT NOT NULL,
    direction TEXT NOT NULL CHECK (direction IN ('BUY','SELL')),
    rank TEXT NOT NULL DEFAULT '',
    opening_price REAL NOT NULL,
    opening_time TEXT NOT NULL,
    stop_loss REAL NOT NULL,
    renko_dot TEXT NOT NULL,
    renko_dot_time TEXT NOT NULL,
    tp1 REAL NOT NULL,
    tp2 REAL NOT NULL,
    tp3_status TEXT NOT NULL DEFAULT 'waiting' CHECK (tp3_status IN ('waiting','flipped')),
    tp3_price REAL,
    tp3_time TEXT,
    status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published','discarded')),
    signal_id INTEGER REFERENCES signals(id),
    prev_open REAL,
    prev_high REAL,
    prev_low REAL,
    prev_close REAL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_fne_drafts_status ON five_nine_entry_drafts(status);
  -- Legacy (pre-2026-12-21): one row per paid order per manually
  -- closed signal — the closing email's own record. Since the owner's
  -- 2026-12-21 order, a manual close creates and sends NO buyer
  -- email, so nothing writes this table anymore; it is retained only
  -- so any historical rows stay readable. status is
  -- pending | sent | failed; "pending" includes email not configured.
  CREATE TABLE IF NOT EXISTS signal_closing_emails (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    signal_id INTEGER NOT NULL REFERENCES signals(id),
    order_id INTEGER NOT NULL REFERENCES orders(id),
    result TEXT NOT NULL CHECK (result IN ('won','lost','closed')),
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','failed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    sent_at TEXT,
    UNIQUE (signal_id, order_id)
  );
  CREATE INDEX IF NOT EXISTS idx_closing_emails_signal ON signal_closing_emails(signal_id);
  -- TP3 close recommendation: one private control row per published
  -- three-target signal. (Buyer email rows in the table below are
  -- legacy: since 2026-12-21 a release creates and sends no customer
  -- email — only the private Owner email rows further down.) The
  -- control row can be queued for the 6 PM posting-window recheck,
  -- held because a same-pair replacement exists, ready (released), or
  -- cancelled when a manual close supersedes it. It never closes the
  -- signal itself.
  CREATE TABLE IF NOT EXISTS signal_tp3_recommendations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    signal_id INTEGER NOT NULL UNIQUE REFERENCES signals(id),
    status TEXT NOT NULL CHECK (status IN ('queued','held','ready','cancelled')),
    hold_reason TEXT,
    recheck_at TEXT,
    tp2_floor_reached INTEGER NOT NULL DEFAULT 0,
    tp2_floor_price REAL,
    tp2_floor_time TEXT,
    release_reason TEXT,
    released_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS signal_tp3_recommendation_emails (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    recommendation_id INTEGER NOT NULL REFERENCES signal_tp3_recommendations(id),
    signal_id INTEGER NOT NULL REFERENCES signals(id),
    order_id INTEGER NOT NULL REFERENCES orders(id),
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','failed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    sent_at TEXT,
    UNIQUE (signal_id, order_id)
  );
  -- One row per configured private Owner recipient per recommendation,
  -- created only when the recommendation is released. The unique pair
  -- makes restarts and Sender retries duplicate-safe, and each recipient
  -- keeps their own pending | sent | failed state, so one failing
  -- address can neither block nor resend the other. "pending" includes
  -- email not configured. Recipients come from config only (OWNER_EMAIL,
  -- else SMTP_FROM — see src/mail.js); no address lives in code.
  CREATE TABLE IF NOT EXISTS signal_tp3_recommendation_owner_emails (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    recommendation_id INTEGER NOT NULL REFERENCES signal_tp3_recommendations(id),
    signal_id INTEGER NOT NULL REFERENCES signals(id),
    recipient TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','failed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    sent_at TEXT,
    UNIQUE (recommendation_id, recipient)
  );
  CREATE INDEX IF NOT EXISTS idx_tp3_recommendations_status ON signal_tp3_recommendations(status, recheck_at);
  CREATE INDEX IF NOT EXISTS idx_tp3_recommendation_emails_rec ON signal_tp3_recommendation_emails(recommendation_id);
  CREATE INDEX IF NOT EXISTS idx_tp3_owner_emails_rec ON signal_tp3_recommendation_owner_emails(recommendation_id);
  -- Owner price-hit emails: one row per configured private Owner
  -- recipient per level (tp1 | tp2 | sl) of a published Five Nine
  -- signal, created only when that level's FIRST hit is recorded.
  -- The unique triple makes restarts, repeat evaluations and resends
  -- duplicate-safe: one email per level per signal per recipient.
  -- Level price and hit time are read from the signal row itself
  -- (tp1 / tp2 / stop_loss and tp1_hit_at / tp2_hit_at / sl_hit_at),
  -- which never change after publish / first hit. status is
  -- pending | sent | failed; "pending" includes email not configured.
  -- Owner-only: a hit email never goes to a buyer, and a hit never
  -- closes the signal or creates a buyer closing email.
  CREATE TABLE IF NOT EXISTS signal_level_hit_emails (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    signal_id INTEGER NOT NULL REFERENCES signals(id),
    level TEXT NOT NULL CHECK (level IN ('tp1','tp2','sl')),
    recipient TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','failed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    sent_at TEXT,
    UNIQUE (signal_id, level, recipient)
  );
  CREATE INDEX IF NOT EXISTS idx_level_hit_emails_signal ON signal_level_hit_emails(signal_id);
`);

// Previous-day-bar migration for draft tables created before the four
// prev_* columns existed (owner order, 2026-12-31). All nullable: a
// draft sent by an older indicator version simply carries no bar.
{
  const cols = db.prepare('PRAGMA table_info(five_nine_entry_drafts)').all().map((c) => c.name);
  const add = { prev_open: 'REAL', prev_high: 'REAL', prev_low: 'REAL', prev_close: 'REAL' };
  for (const [name, type] of Object.entries(add)) {
    if (!cols.includes(name)) db.exec(`ALTER TABLE five_nine_entry_drafts ADD COLUMN ${name} ${type}`);
  }
}

// TP2-floor migration for databases created before the floor existed.
// Nullable/defaulted columns preserve every recommendation already held,
// queued, ready or cancelled; their stored recheck time remains the
// next-cycle fallback after a restart. The private Owner-email table
// above is CREATE TABLE IF NOT EXISTS, so an older database gains it
// empty: a recommendation already ready before it existed has no Owner
// rows, shown in Owner as pending with a resend control — nothing is
// sent for it automatically.
{
  const cols = db.prepare('PRAGMA table_info(signal_tp3_recommendations)').all().map((c) => c.name);
  const add = {
    tp2_floor_reached: 'INTEGER NOT NULL DEFAULT 0', tp2_floor_price: 'REAL',
    tp2_floor_time: 'TEXT', release_reason: 'TEXT',
  };
  for (const [name, type] of Object.entries(add)) {
    if (!cols.includes(name)) db.exec(`ALTER TABLE signal_tp3_recommendations ADD COLUMN ${name} ${type}`);
  }
}

// Discarded = totally deleted (owner's call, 2026-12-17): published is
// the record, so no discarded pile is kept. This startup cleanup removes
// any discarded rows an older database still holds; waiting and published
// rows are never touched here.
db.exec("DELETE FROM five_nine_entry_drafts WHERE status = 'discarded'");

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

// Automatic won/lost recording for Five Nine signals. Sources:
// 'tp1' — a fresh TP1 price hit marks 'won' (owner's rule, 2026-12-21:
// TP1 is the Performance Log's win decider, from src/prices.js);
// 'sl' — the first stop-loss hit marks 'lost' (2026-12-19, from
// src/prices.js); 'tp3' — the TP3 flip marks 'won' (2026-12-19, from
// src/tp3-recommendation.js after its emails are attempted; since
// 2026-12-21 this only lands on a signal still open at release,
// because TP1 or SL normally decided it first). First finish line
// crossed decides: the UPDATE only lands while the signal is still
// open, so an already-finished or hand-closed signal is never
// touched. Manual closes go through setSignalStatus and leave
// auto_result NULL.
function autoMarkSignalResult(id, status, source) {
  const ts = nowIso();
  db.prepare("UPDATE signals SET status = ?, auto_result = ?, updated_at = ?, closed_at = ? WHERE id = ? AND status = 'open'")
    .run(status, source, ts, ts, id);
  return getSignal(id);
}

// --- Owner-only price-hit tracking (Five Nine Entry signals) -------------
// Record the FIRST time the live price touched TP1, TP2 or the stop loss
// of an open published Five Nine signal. Each level is independent: the
// IS NULL guard keeps the first hit, so a later evaluation can never
// move a stored time, and one level's hit never blocks another's. This
// is record-only — it never touches status, closed_at or updated_at
// and never creates closing emails. The automatic won/lost marks that
// ride on fresh hits live in evaluateSignals (src/prices.js), not
// here, and the TP3 / TP2-floor logic is untouched by this function.
function recordSignalLevelHits(id, hits) {
  const ts = nowIso();
  if (hits.tp1) {
    db.prepare('UPDATE signals SET tp1_hit_at = ? WHERE id = ? AND tp1_hit_at IS NULL').run(ts, id);
  }
  if (hits.tp2) {
    db.prepare('UPDATE signals SET tp2_hit_at = ? WHERE id = ? AND tp2_hit_at IS NULL').run(ts, id);
  }
  if (hits.sl) {
    db.prepare('UPDATE signals SET sl_hit_at = ? WHERE id = ? AND sl_hit_at IS NULL').run(ts, id);
  }
  return getSignal(id);
}

function deleteSignal(id) {
  // A signal published from a Five Nine Entry draft could never be
  // deleted (found live 2026-12-30, owner deleting a test signal):
  // the draft row — and the signal's own tracking rows — reference
  // the signal, and the foreign-key check refused the bare DELETE,
  // so the Owner Delete button returned a server error. The draft
  // itself is the record and is never deleted (owner's rule), so it
  // is detached (signal_id set NULL) and kept; the signal's own
  // operational rows (deliveries, TP3 recommendation and its email
  // rows, closing emails, level-hit emails) go with the signal.
  // Orders are NOT touched: a signal with orders still cannot be
  // deleted, exactly as before — a sold signal is a sales record.
  db.exec('BEGIN');
  try {
    db.prepare('UPDATE five_nine_entry_drafts SET signal_id = NULL WHERE signal_id = ?').run(id);
    db.prepare('DELETE FROM signal_subscriber_deliveries WHERE signal_id = ?').run(id);
    db.prepare('DELETE FROM signal_tp3_recommendation_subscriber_emails WHERE signal_id = ?').run(id);
    db.prepare('DELETE FROM signal_tp3_recommendation_emails WHERE signal_id = ?').run(id);
    db.prepare('DELETE FROM signal_tp3_recommendation_owner_emails WHERE signal_id = ?').run(id);
    db.prepare('DELETE FROM signal_tp3_recommendations WHERE signal_id = ?').run(id);
    db.prepare('DELETE FROM signal_closing_emails WHERE signal_id = ?').run(id);
    db.prepare('DELETE FROM signal_level_hit_emails WHERE signal_id = ?').run(id);
    db.prepare('DELETE FROM signals WHERE id = ?').run(id);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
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

function countPaidSignalOrders(email) {
  const row = db.prepare(
    "SELECT COUNT(*) AS n FROM orders WHERE LOWER(buyer_email) = LOWER(?) AND status = 'paid'"
  ).get(email);
  return row ? row.n : 0;
}

// The calculator grant is once per email EVER, across both paths that
// can give it: the first paid $20 signal order (above) and a new
// monthly subscription (below). A subscription grant is recorded on the
// subscriber row; this check is what stops a later first signal order
// from granting the calculator a second time to the same email.
function subscriberCalculatorGranted(email) {
  if (!email) return false;
  const row = db.prepare(
    'SELECT COUNT(*) AS n FROM subscribers WHERE LOWER(email) = LOWER(?) AND calculator_granted = 1'
  ).get(email);
  return row ? row.n > 0 : false;
}

function isFirstPaidSignalOrder(order) {
  if (!order || order.status !== 'paid') return false;
  if (subscriberCalculatorGranted(order.buyer_email)) return false;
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

// --- Settings (key/value) -------------------------------------------------
function getSetting(key) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : null;
}

function setSetting(key, value) {
  db.prepare(`INSERT INTO settings (key, value) VALUES (?,?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(key, value == null ? null : String(value));
  return getSetting(key);
}

// --- Monthly subscribers ($199/month, owner order 2026-12-20) -------------
// Access rule (owner's wording): a subscriber is active while the
// subscription is active, or cancelled but the paid period has not
// ended yet — access runs to the end of the month they paid for, then
// stops. 'revoked' (the Owner control) ends access at once: the revoke
// also moves current_period_end to the revoke moment, so this rule
// returns false for it from then on.
function subscriberHasAccess(subscriber, now) {
  if (!subscriber) return false;
  if (subscriber.status === 'active' || subscriber.status === 'trialing') return true;
  if (!subscriber.current_period_end) return false;
  const t = (now || new Date()).getTime();
  return new Date(subscriber.current_period_end).getTime() > t;
}

// Create or refresh the row for one Stripe subscription. Keyed by the
// Stripe subscription id when present, else by email. The access token
// is generated once (by the caller, only for a brand-new row) and never
// changes afterwards, so a subscriber's personal link stays stable
// across renewals, webhook retries and success-page replays.
// The later of two ISO instants (either may be null).
function latestIso(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  return new Date(a).getTime() >= new Date(b).getTime() ? a : b;
}

// A fresh referral code: random, unguessable enough to share safely
// (it unlocks nothing — it only attributes a signup), unique across
// subscribers.
function generateReferralCode() {
  for (;;) {
    const code = crypto.randomBytes(18).toString('hex');
    if (!db.prepare('SELECT id FROM subscribers WHERE referral_code = ?').get(code)) return code;
  }
}

function upsertSubscriber({ email, stripeCustomerId, stripeSubscriptionId, status, currentPeriodEnd, accessToken }) {
  const ts = nowIso();
  const cleanEmail = String(email || '').trim().toLowerCase();
  let existing = null;
  if (stripeSubscriptionId) {
    existing = db.prepare('SELECT * FROM subscribers WHERE stripe_subscription_id = ?').get(stripeSubscriptionId) || null;
  }
  if (!existing && cleanEmail) {
    existing = db.prepare('SELECT * FROM subscribers WHERE LOWER(email) = LOWER(?)').get(cleanEmail) || null;
  }
  if (!existing) {
    const r = db.prepare(`INSERT INTO subscribers
      (email, stripe_customer_id, stripe_subscription_id, status, current_period_end,
       access_token, referral_code, calculator_granted, welcome_email_status, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,0,'pending',?,?)`)
      .run(cleanEmail, stripeCustomerId || null, stripeSubscriptionId || null,
        status || 'active', currentPeriodEnd || null, accessToken, generateReferralCode(), ts, ts);
    return { subscriber: getSubscriber(r.lastInsertRowid), created: true };
  }
  // A Stripe-side period end never shortens a membership below a
  // referral bonus end already granted: the free month is the
  // member's, whatever order lifecycle events arrive in.
  const effectivePeriodEnd = latestIso(currentPeriodEnd, existing.referral_bonus_period_end);
  db.prepare(`UPDATE subscribers SET email = ?, stripe_customer_id = COALESCE(?, stripe_customer_id),
    stripe_subscription_id = COALESCE(?, stripe_subscription_id), status = ?,
    current_period_end = COALESCE(?, current_period_end),
    referral_code = COALESCE(referral_code, ?), updated_at = ? WHERE id = ?`)
    .run(cleanEmail || existing.email, stripeCustomerId || null, stripeSubscriptionId || null,
      status || existing.status, effectivePeriodEnd, generateReferralCode(), ts, existing.id);
  return { subscriber: getSubscriber(existing.id), created: false };
}

function getSubscriber(id) {
  return db.prepare('SELECT * FROM subscribers WHERE id = ?').get(id) || null;
}

function getSubscriberByToken(token) {
  if (!token) return null;
  return db.prepare('SELECT * FROM subscribers WHERE access_token = ?').get(token) || null;
}

function getSubscriberByEmail(email) {
  if (!email) return null;
  return db.prepare('SELECT * FROM subscribers WHERE LOWER(email) = LOWER(?)').get(String(email).trim()) || null;
}

function getSubscriberBySubscriptionId(subscriptionId) {
  if (!subscriptionId) return null;
  return db.prepare('SELECT * FROM subscribers WHERE stripe_subscription_id = ?').get(subscriptionId) || null;
}

function listSubscribers() {
  return db.prepare('SELECT * FROM subscribers ORDER BY created_at DESC, id DESC').all();
}

// Subscribers whose access is live right now (the publish-delivery list).
function listActiveSubscribers(now) {
  return listSubscribers().filter((s) => subscriberHasAccess(s, now));
}

// Stripe lifecycle sync (customer.subscription.updated / .deleted and
// invoice.payment_failed): keep status and current_period_end current.
// A locally revoked row is never resurrected by a late Stripe event.
function updateSubscriberFromStripe(subscriptionId, { status, currentPeriodEnd }) {
  const existing = getSubscriberBySubscriptionId(subscriptionId);
  if (!existing || existing.status === 'revoked') return existing;
  // Same bonus protection as upsertSubscriber: a Stripe period end
  // never pulls the membership end back below a granted referral
  // bonus end.
  const effectivePeriodEnd = latestIso(currentPeriodEnd, existing.referral_bonus_period_end);
  db.prepare('UPDATE subscribers SET status = ?, current_period_end = COALESCE(?, current_period_end), updated_at = ? WHERE id = ?')
    .run(status || existing.status, effectivePeriodEnd, nowIso(), existing.id);
  return getSubscriber(existing.id);
}

function setSubscriberCalculatorGranted(id) {
  db.prepare('UPDATE subscribers SET calculator_granted = 1, updated_at = ? WHERE id = ?').run(nowIso(), id);
  return getSubscriber(id);
}

function setSubscriberWelcomeEmailStatus(id, status, error) {
  db.prepare('UPDATE subscribers SET welcome_email_status = ?, welcome_email_error = ?, updated_at = ? WHERE id = ?')
    .run(status, error || null, nowIso(), id);
  return getSubscriber(id);
}

// Owner revoke: access ends now. The Stripe-side cancel is attempted by
// the route (best effort); this row change alone stops site access and
// deliveries, and updateSubscriberFromStripe never undoes it.
function revokeSubscriber(id) {
  const ts = nowIso();
  db.prepare("UPDATE subscribers SET status = 'revoked', current_period_end = ?, updated_at = ? WHERE id = ?")
    .run(ts, ts, id);
  return getSubscriber(id);
}

// --- Affiliate referrals (owner order 2027-01-01) ---------------------------
// A member's referral link carries their referral_code (never their
// access token — the code unlocks nothing). When a visitor who
// arrived through it completes a paid subscription, the new
// subscriber's row records the referrer (first recorded referrer
// wins) and the referrer earns one free month, granted exactly once
// per referred subscriber by grantReferralReward below.
function getSubscriberByReferralCode(code) {
  if (!code) return null;
  return db.prepare('SELECT * FROM subscribers WHERE referral_code = ?').get(String(code).trim()) || null;
}

// Record who referred a brand-new subscriber. First recorded
// referrer wins: a row that already names a referrer keeps it.
// Self-referral (same subscriber, or the same email on both sides)
// records nothing.
function setSubscriberReferrer(referredId, referrerId) {
  const referred = getSubscriber(referredId);
  const referrer = getSubscriber(referrerId);
  if (!referred || !referrer) return null;
  if (referred.id === referrer.id) return null;
  if (referred.email.toLowerCase() === referrer.email.toLowerCase()) return null;
  if (referred.referred_by_subscriber_id) {
    return referred.referred_by_subscriber_id === referrer.id ? referred : null;
  }
  db.prepare('UPDATE subscribers SET referred_by_subscriber_id = ?, updated_at = ? WHERE id = ?')
    .run(referrer.id, nowIso(), referred.id);
  return getSubscriber(referred.id);
}

// One calendar month after an ISO instant, keeping the time of day
// and clamping the day to the target month's last day (Jan 31 + one
// month lands on Feb 28/29, never Mar 3).
function addCalendarMonth(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + 1);
  const lastDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, lastDay));
  return d.toISOString();
}

function getReferral(id) {
  return db.prepare('SELECT * FROM referrals WHERE id = ?').get(id) || null;
}

function getReferralByReferredSubscriber(subscriberId) {
  return db.prepare('SELECT * FROM referrals WHERE referred_subscriber_id = ?').get(subscriberId) || null;
}

// Grant the free month for one referred subscriber: insert the
// permanent referral row and extend the referrer's membership end by
// one month, in one transaction. The UNIQUE referred_subscriber_id
// makes a repeat call (webhook replay, success-page replay) return
// the existing row with created: false and change nothing — free
// months stack across DIFFERENT referred subscribers, never twice
// for the same one.
function grantReferralReward({ referrerId, referredSubscriberId }) {
  const referrer = getSubscriber(referrerId);
  const referred = getSubscriber(referredSubscriberId);
  if (!referrer || !referred) return null;
  if (referrer.id === referred.id) return null;
  if (referrer.email.toLowerCase() === referred.email.toLowerCase()) return null;
  const existing = getReferralByReferredSubscriber(referred.id);
  if (existing) return { referral: existing, referrer: getSubscriber(existing.referrer_subscriber_id), created: false };
  const ts = nowIso();
  const before = referrer.current_period_end || null;
  const base = before && new Date(before).getTime() > Date.now() ? before : ts;
  const after = addCalendarMonth(base);
  db.exec('BEGIN');
  try {
    const r = db.prepare(`INSERT INTO referrals
      (referrer_subscriber_id, referred_subscriber_id, referred_email, created_at,
       reward_granted_at, referrer_period_end_before, referrer_period_end_after)
      VALUES (?,?,?,?,?,?,?)`)
      .run(referrer.id, referred.id, referred.email, ts, ts, before, after);
    db.prepare(`UPDATE subscribers SET current_period_end = ?, referral_bonus_period_end = ?,
      updated_at = ? WHERE id = ?`).run(after, after, ts, referrer.id);
    db.exec('COMMIT');
    return { referral: getReferral(r.lastInsertRowid), referrer: getSubscriber(referrer.id), created: true };
  } catch (e) {
    db.exec('ROLLBACK');
    // A concurrent grant for the same referred subscriber won the
    // UNIQUE race — that row is the one grant.
    const raced = getReferralByReferredSubscriber(referred.id);
    if (raced) return { referral: raced, referrer: getSubscriber(raced.referrer_subscriber_id), created: false };
    throw e;
  }
}

function setReferralEmailResult(id, kind, status, error) {
  if (kind !== 'member' && kind !== 'admin') return null;
  db.prepare(`UPDATE referrals SET ${kind}_email_status = ?, ${kind}_email_error = ? WHERE id = ?`)
    .run(status, error || null, id);
  return getReferral(id);
}

// One member's referral record: how many paid subscribers they have
// brought in and how many free months those referrals earned.
function getReferralStats(subscriberId) {
  const rows = db.prepare('SELECT * FROM referrals WHERE referrer_subscriber_id = ? ORDER BY created_at ASC, id ASC')
    .all(subscriberId);
  return {
    paidReferrals: rows.length,
    freeMonths: rows.filter((r) => r.reward_granted_at).length,
    referrals: rows,
  };
}

// The Owner Affiliates list: one row per member who has referred at
// least one paid subscriber, with their counts.
function listReferralAffiliates() {
  return db.prepare(`SELECT s.id AS referrer_subscriber_id, s.email AS referrer_email,
      COUNT(r.id) AS paid_referrals,
      SUM(CASE WHEN r.reward_granted_at IS NOT NULL THEN 1 ELSE 0 END) AS free_months
    FROM referrals r JOIN subscribers s ON s.id = r.referrer_subscriber_id
    GROUP BY s.id, s.email
    ORDER BY paid_referrals DESC, s.email ASC`).all();
}

// --- Subscriber signal deliveries ------------------------------------------
// INSERT OR IGNORE per (signal, subscriber): a publish retry can never
// record — or email — the same delivery twice.
function recordSubscriberDelivery(signalId, subscriber) {
  const ts = nowIso();
  const r = db.prepare(`INSERT OR IGNORE INTO signal_subscriber_deliveries
    (signal_id, subscriber_id, email, email_status, created_at) VALUES (?,?,?,'pending',?)`)
    .run(signalId, subscriber.id, subscriber.email, ts);
  if (!r.changes) {
    return db.prepare('SELECT * FROM signal_subscriber_deliveries WHERE signal_id = ? AND subscriber_id = ?')
      .get(signalId, subscriber.id);
  }
  return db.prepare('SELECT * FROM signal_subscriber_deliveries WHERE id = ?').get(r.lastInsertRowid);
}

function listSubscriberDeliveriesForSignal(signalId) {
  return db.prepare('SELECT * FROM signal_subscriber_deliveries WHERE signal_id = ? ORDER BY id').all(signalId);
}

function getSubscriberDelivery(id) {
  return db.prepare('SELECT * FROM signal_subscriber_deliveries WHERE id = ?').get(id) || null;
}

function setSubscriberDeliveryEmailResult(id, status, error) {
  const ts = nowIso();
  db.prepare(`UPDATE signal_subscriber_deliveries SET email_status = ?, email_error = ?,
    sent_at = CASE WHEN ? = 'sent' THEN ? ELSE sent_at END WHERE id = ?`)
    .run(status, error || null, status, ts, id);
  return getSubscriberDelivery(id);
}

// --- TP3 close-recommendation emails to subscribers -------------------------
// Recipients are exactly the subscribers who were delivered this signal
// (signal_subscriber_deliveries) — the same recipient rule as the paid
// orders, one recorded row each, sent at most once.
function syncTp3RecommendationSubscriberEmails(recommendation, now) {
  const ts = (now || new Date()).toISOString();
  const delivered = listSubscriberDeliveriesForSignal(recommendation.signal_id);
  for (const d of delivered) {
    db.prepare(`INSERT OR IGNORE INTO signal_tp3_recommendation_subscriber_emails
      (recommendation_id, signal_id, subscriber_id, status, attempts, created_at, updated_at)
      VALUES (?,?,?,'pending',0,?,?)`).run(recommendation.id, recommendation.signal_id, d.subscriber_id, ts, ts);
  }
  return listTp3RecommendationSubscriberEmails(recommendation.id);
}

function listTp3RecommendationSubscriberEmails(recommendationId) {
  return db.prepare(`SELECT e.*, s.email AS subscriber_email
    FROM signal_tp3_recommendation_subscriber_emails e
    JOIN subscribers s ON s.id = e.subscriber_id
    WHERE e.recommendation_id = ? ORDER BY e.id`).all(recommendationId);
}

function getTp3RecommendationSubscriberEmail(id) {
  return db.prepare(`SELECT e.*, s.email AS subscriber_email
    FROM signal_tp3_recommendation_subscriber_emails e
    JOIN subscribers s ON s.id = e.subscriber_id
    WHERE e.id = ?`).get(id) || null;
}

function setTp3RecommendationSubscriberEmailResult(id, status, error, now) {
  const ts = (now || new Date()).toISOString();
  db.prepare(`UPDATE signal_tp3_recommendation_subscriber_emails SET status = ?, attempts = attempts + 1,
    last_error = ?, updated_at = ?, sent_at = ? WHERE id = ?`)
    .run(status, error || null, ts, status === 'sent' ? ts : null, id);
  return getTp3RecommendationSubscriberEmail(id);
}

// --- Nightly database backups (Build Two, 2026-12-19) -------------------
// One row per backup run, written by src/db-backup.js. Store health
// reads the latest row, so a failed snapshot or a failed backup email
// is visible to the owner instead of silent.
function recordDbBackup({ filename, sizeBytes, status, emailStatus, error }) {
  const r = db.prepare(
    'INSERT INTO db_backups (created_at, filename, size_bytes, status, email_status, error) VALUES (?,?,?,?,?,?)'
  ).run(nowIso(), filename || null, sizeBytes == null ? null : sizeBytes, status, emailStatus || 'none', error || null);
  return db.prepare('SELECT * FROM db_backups WHERE id = ?').get(r.lastInsertRowid);
}

function updateDbBackupEmail(id, emailStatus, error) {
  db.prepare('UPDATE db_backups SET email_status = ?, error = COALESCE(?, error) WHERE id = ?')
    .run(emailStatus, error || null, id);
  return db.prepare('SELECT * FROM db_backups WHERE id = ?').get(id);
}

function getLatestDbBackup() {
  return db.prepare('SELECT * FROM db_backups ORDER BY id DESC LIMIT 1').get() || null;
}

function listDbBackups(limit = 14) {
  return db.prepare('SELECT * FROM db_backups ORDER BY id DESC LIMIT ?').all(limit);
}

// --- Owner app announcements (2026-12-19) -------------------------------
// One row per channel per press of the Owner app-announce button,
// written by src/notify.js postAppAnnouncement. The Owner page shows
// the latest row per channel under the button.
function recordAppAnnouncement({ channel, status, error }) {
  const r = db.prepare(
    'INSERT INTO app_announcements (channel, status, error, created_at) VALUES (?,?,?,?)'
  ).run(channel, status, error || null, nowIso());
  return db.prepare('SELECT * FROM app_announcements WHERE id = ?').get(r.lastInsertRowid);
}

function listAppAnnouncements(limit = 10) {
  return db.prepare('SELECT * FROM app_announcements ORDER BY id DESC LIMIT ?').all(limit);
}

function getLatestAppAnnouncements() {
  const rows = db.prepare(
    'SELECT * FROM app_announcements WHERE id IN (SELECT MAX(id) FROM app_announcements GROUP BY channel)'
  ).all();
  const latest = { telegram: null, discord: null };
  for (const row of rows) latest[row.channel] = row;
  return latest;
}

// --- Self-watch state (Build Three, 2026-12-19) --------------------------
function getWatchState(checkId) {
  return db.prepare('SELECT * FROM watch_state WHERE check_id = ?').get(checkId) || null;
}

function setWatchState(checkId, status, alertedAt) {
  const ts = nowIso();
  const prev = getWatchState(checkId);
  const since = prev && prev.status === status ? prev.since_at : ts;
  db.prepare(`INSERT INTO watch_state (check_id, status, since_at, alerted_at, updated_at)
    VALUES (?,?,?,?,?)
    ON CONFLICT(check_id) DO UPDATE SET status = excluded.status, since_at = excluded.since_at,
      alerted_at = excluded.alerted_at, updated_at = excluded.updated_at`)
    .run(checkId, status, since, alertedAt === undefined ? (prev ? prev.alerted_at : null) : alertedAt, ts);
  return getWatchState(checkId);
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

// --- Stealth Mode tokens (2026-12-28) --------------------------------------
// The $99 Stealth add-on is an ordinary indicator order with product
// 'stealth'; a PAID one is the purchase entitlement for the buyer
// email (case-insensitive — the buyer may type a different case at
// the add-on checkout than at the Bridge checkout).
function hasPaidStealthOrder(email) {
  if (!email) return false;
  const row = db.prepare(
    "SELECT id FROM indicator_orders WHERE product = 'stealth' AND status = 'paid' AND lower(buyer_email) = lower(?) LIMIT 1"
  ).get(String(email).trim());
  return !!row;
}

// Record one minted Stealth account (idempotent per email+account+
// kind). Only the account number is stored — the token is a pure
// checksum, recomputed from the account on every page render.
function addStealthMint({ buyerEmail, account, kind }) {
  const ts = nowIso();
  db.prepare(
    'INSERT OR IGNORE INTO stealth_mints (buyer_email, account, kind, created_at) VALUES (?,?,?,?)'
  ).run(String(buyerEmail).trim().toLowerCase(), account, kind, ts);
  return listStealthMints(buyerEmail, kind);
}

// --- Member 5 PM Rule boards (owner order 2026-12-29) ----------------------
// One member's board for one session date, as the parsed entries
// object ({ PAIR: { dir, levels, setup, read } }) or null when the
// member has not saved that day yet. The routes sanitize the entries
// before saving, so what is stored is always the clean shape.
function getMemberBoard(subscriberId, boardDate) {
  const row = db.prepare(
    'SELECT data FROM member_boards WHERE subscriber_id = ? AND board_date = ?'
  ).get(subscriberId, boardDate);
  if (!row) return null;
  try { return JSON.parse(row.data); } catch (_) { return null; }
}

// Save (or replace) one member's board for one session date.
function saveMemberBoard(subscriberId, boardDate, entries) {
  db.prepare(
    `INSERT INTO member_boards (subscriber_id, board_date, data, updated_at) VALUES (?,?,?,?)
     ON CONFLICT(subscriber_id, board_date) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`
  ).run(subscriberId, boardDate, JSON.stringify(entries || {}), nowIso());
  return getMemberBoard(subscriberId, boardDate);
}

// The accounts minted for an email + kind, oldest first:
// [{ account, created_at }]. The routes cap this at three accounts
// (the Bridge licence covers up to three MT4 accounts).
function listStealthMints(buyerEmail, kind) {
  if (!buyerEmail) return [];
  return db.prepare(
    'SELECT account, created_at FROM stealth_mints WHERE lower(buyer_email) = lower(?) AND kind = ? ORDER BY created_at ASC, id ASC'
  ).all(String(buyerEmail).trim(), kind);
}

// --- Robot build jobs (auto-compile delivery, 2026-12-28) ------------------
// One row = one personal Executor robot build for a Bridge buyer
// (kind 'purchase') or a member (kind 'member'). accounts is a JSON
// array of 1–3 MT4 account numbers; expiry is the member's current
// paid period end (ISO) for member jobs, null for purchases.
function robotBuildRow(row) {
  if (!row) return null;
  let accounts = [];
  try { accounts = JSON.parse(row.accounts || '[]'); } catch (_) { accounts = []; }
  return { ...row, accounts: Array.isArray(accounts) ? accounts : [] };
}

function getRobotBuild(id) {
  return robotBuildRow(db.prepare('SELECT * FROM robot_build_jobs WHERE id = ?').get(id));
}

// Queue a build for an email + kind. If a job for the same email +
// kind is still queued, its accounts (and member expiry) are replaced
// in place — the customer corrected their numbers before the build
// ran. A done or failed job is history: a fresh entry is a new job.
function queueRobotBuild({ email, buyerName, kind, accounts, expiry }) {
  const ts = nowIso();
  const normEmail = String(email).trim().toLowerCase();
  const existing = db.prepare(
    "SELECT * FROM robot_build_jobs WHERE lower(email) = ? AND kind = ? AND status = 'queued' ORDER BY created_at ASC, id ASC LIMIT 1"
  ).get(normEmail, kind);
  if (existing) {
    db.prepare('UPDATE robot_build_jobs SET accounts = ?, expiry = ?, buyer_name = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(accounts), expiry || null, buyerName || existing.buyer_name || null, ts, existing.id);
    return getRobotBuild(existing.id);
  }
  const r = db.prepare(
    'INSERT INTO robot_build_jobs (email, buyer_name, kind, accounts, expiry, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)'
  ).run(normEmail, buyerName || null, kind, JSON.stringify(accounts), expiry || null, 'queued', ts, ts);
  return getRobotBuild(r.lastInsertRowid);
}

// The most recent job for an email + kind (any status) — the pages
// show its state under the account-number form.
function getLatestRobotBuild(email, kind) {
  if (!email) return null;
  return robotBuildRow(db.prepare(
    'SELECT * FROM robot_build_jobs WHERE lower(email) = lower(?) AND kind = ? ORDER BY created_at DESC, id DESC LIMIT 1'
  ).get(String(email).trim(), kind));
}

// Queued jobs, oldest first — the compile worker's work list. Full
// account numbers live here and in the signed worker API only; no
// page ever renders them whole.
function listQueuedRobotBuilds() {
  return db.prepare(
    "SELECT * FROM robot_build_jobs WHERE status = 'queued' ORDER BY created_at ASC, id ASC"
  ).all().map(robotBuildRow);
}

function listRobotBuilds(limit = 50) {
  return db.prepare('SELECT * FROM robot_build_jobs ORDER BY created_at DESC, id DESC LIMIT ?')
    .all(limit).map(robotBuildRow);
}

function completeRobotBuild(id) {
  const ts = nowIso();
  db.prepare("UPDATE robot_build_jobs SET status = 'done', completed_at = ?, updated_at = ? WHERE id = ?")
    .run(ts, ts, id);
  return getRobotBuild(id);
}

function failRobotBuild(id, reason) {
  const ts = nowIso();
  db.prepare("UPDATE robot_build_jobs SET status = 'failed', fail_reason = ?, completed_at = ?, updated_at = ? WHERE id = ?")
    .run(String(reason || 'Build failed.').slice(0, 300), ts, ts, id);
  return getRobotBuild(id);
}

// --- Course orders ($97 course package; separate from signal and
// indicator orders, same lifecycle: pending -> paid, delivery email
// status tracked on the row) -------------------------------------------
function createCourseOrder({ buyerName, buyerEmail, accessToken, amountCents }) {
  const ts = nowIso();
  const r = db.prepare(
    'INSERT INTO course_orders (buyer_name, buyer_email, access_token, amount_cents, status, email_status, created_at) VALUES (?,?,?,?,?,?,?)'
  ).run(buyerName, buyerEmail, accessToken, amountCents, 'pending', 'pending', ts);
  return getCourseOrder(r.lastInsertRowid);
}

function getCourseOrder(id) {
  return db.prepare('SELECT * FROM course_orders WHERE id = ?').get(id) || null;
}

function getCourseOrderByToken(token) {
  return db.prepare('SELECT * FROM course_orders WHERE access_token = ?').get(token) || null;
}

function getCourseOrderBySession(sessionId) {
  return db.prepare('SELECT * FROM course_orders WHERE stripe_session_id = ?').get(sessionId) || null;
}

function setCourseOrderSession(id, sessionId) {
  db.prepare('UPDATE course_orders SET stripe_session_id = ? WHERE id = ?').run(sessionId, id);
  return getCourseOrder(id);
}

function markCourseOrderPaid(id, paymentIntent) {
  const ts = nowIso();
  db.prepare("UPDATE course_orders SET status = 'paid', stripe_payment_intent = ?, paid_at = ? WHERE id = ?")
    .run(paymentIntent || null, ts, id);
  return getCourseOrder(id);
}

function setCourseOrderEmailStatus(id, emailStatus, error) {
  db.prepare('UPDATE course_orders SET email_status = ?, email_error = ? WHERE id = ?')
    .run(emailStatus, error || null, id);
  return getCourseOrder(id);
}

function listCourseOrders() {
  return db.prepare('SELECT * FROM course_orders ORDER BY created_at DESC').all();
}

function deleteCourseOrder(id) {
  // Hard guard: only a pending (unpaid) order can ever be deleted —
  // the status condition is in the SQL itself, so a paid order (a
  // sales record) is refused even if a caller skips the route check.
  // Returns true when a row was actually removed.
  return db.prepare("DELETE FROM course_orders WHERE id = ? AND status = 'pending'").run(id).changes > 0;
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

// --- Five Nine Entry drafts (Owner view only) ------------------------------
function getFiveNineDraft(id) {
  return db.prepare('SELECT * FROM five_nine_entry_drafts WHERE id = ?').get(id) || null;
}

function getFiveNineDraftByClientId(clientId) {
  return db.prepare('SELECT * FROM five_nine_entry_drafts WHERE client_id = ?').get(clientId) || null;
}

function listFiveNineDrafts() {
  return db.prepare('SELECT * FROM five_nine_entry_drafts ORDER BY created_at DESC, id DESC').all();
}

// TP3 only ever moves forward: a waiting record never un-flips a flipped
// TP3. Once published (or on a TP2-floor event) a completed TP3 is also
// immutable, so a resend cannot rewrite a published level to arm or
// trigger the floor.
function mergedTp3(existing, record) {
  if (existing.tp3_status === 'flipped' &&
      (record.tp3_status !== 'flipped' || existing.status === 'published' || record.tp2_floor_reached)) {
    return { tp3_status: existing.tp3_status, tp3_price: existing.tp3_price, tp3_time: existing.tp3_time };
  }
  return { tp3_status: record.tp3_status, tp3_price: record.tp3_price, tp3_time: record.tp3_time };
}

/**
 * Idempotent upsert by client_id. Returns { draft, created }.
 *   - new client_id: a fresh draft;
 *   - still a draft: the latest snapshot replaces the fields (TP3 never
 *     goes backwards) — the owner reads it before anything is published;
 *   - published: ONLY a waiting TP3 may complete, on the draft and the
 *     linked signal together. The published direction, entry, stop loss,
 *     TP1, TP2 and completed TP3 are kept exactly, whatever a resend says;
 *   - discarded rows do not exist (discard deletes outright), so a later
 *     TP3-flip or TP2-floor event for an unknown client_id is acknowledged
 *     without storing anything — it can never resurrect a visible draft,
 *     signal or email. Only a waiting-TP3 record can create a draft.
 */
function upsertFiveNineDraft(record) {
  const ts = nowIso();
  // The previous-day bar is optional (older indicator versions send
  // none): anything that is not a finite number stores as NULL.
  const prevNum = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const prev = {
    open: prevNum(record.prev_open), high: prevNum(record.prev_high),
    low: prevNum(record.prev_low), close: prevNum(record.prev_close),
  };
  const existing = getFiveNineDraftByClientId(record.client_id);
  if (!existing && (record.tp3_status === 'flipped' || record.tp2_floor_reached)) {
    return { draft: null, created: false, ignored: true };
  }
  if (!existing) {
    const r = db.prepare(`INSERT INTO five_nine_entry_drafts
      (client_id, pair, timeframe, direction, rank, opening_price, opening_time,
       stop_loss, renko_dot, renko_dot_time, tp1, tp2, tp3_status, tp3_price,
       tp3_time, prev_open, prev_high, prev_low, prev_close,
       status, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      record.client_id, record.pair, record.timeframe, record.direction,
      record.rank, record.opening_price, record.opening_time, record.stop_loss,
      record.renko_dot, record.renko_dot_time, record.tp1, record.tp2,
      record.tp3_status, record.tp3_price, record.tp3_time,
      prev.open, prev.high, prev.low, prev.close,
      'draft', ts, ts);
    return { draft: getFiveNineDraft(r.lastInsertRowid), created: true };
  }
  const tp3 = mergedTp3(existing, record);
  if (existing.status === 'draft') {
    db.prepare(`UPDATE five_nine_entry_drafts SET pair = ?, timeframe = ?,
      direction = ?, rank = ?, opening_price = ?, opening_time = ?,
      stop_loss = ?, renko_dot = ?, renko_dot_time = ?, tp1 = ?, tp2 = ?,
      tp3_status = ?, tp3_price = ?, tp3_time = ?,
      prev_open = ?, prev_high = ?, prev_low = ?, prev_close = ?,
      updated_at = ? WHERE id = ?`).run(
      record.pair, record.timeframe, record.direction, record.rank,
      record.opening_price, record.opening_time, record.stop_loss,
      record.renko_dot, record.renko_dot_time, record.tp1, record.tp2,
      tp3.tp3_status, tp3.tp3_price, tp3.tp3_time,
      prev.open, prev.high, prev.low, prev.close,
      ts, existing.id);
  } else {
    db.prepare(`UPDATE five_nine_entry_drafts SET tp3_status = ?, tp3_price = ?,
      tp3_time = ?, updated_at = ? WHERE id = ?`)
      .run(tp3.tp3_status, tp3.tp3_price, tp3.tp3_time, ts, existing.id);
    if (existing.status === 'published' && existing.signal_id) {
      db.prepare(`UPDATE signals SET tp3_status = ?, tp3_price = ?, tp3_time = ?,
        updated_at = ? WHERE id = ?`)
        .run(tp3.tp3_status, tp3.tp3_price, tp3.tp3_time, ts, existing.signal_id);
    }
  }
  return { draft: getFiveNineDraft(existing.id), created: false };
}

function discardFiveNineDraft(id) {
  // Discard deletes the row outright (2026-12-17) — no discarded pile.
  // Only a waiting draft can be discarded; a published record is never
  // deleted from here (its TP3 updates still need it).
  const before = getFiveNineDraft(id);
  if (!before) return null;
  const r = db.prepare("DELETE FROM five_nine_entry_drafts WHERE id = ? AND status = 'draft'").run(id);
  return { draft: before, deleted: r.changes > 0 };
}

/**
 * Publish one draft as a public signal, once. The caller has already
 * checked the gates (D1 only, a public pair — see
 * src/five-nine-entry.js publishBlockReason) and passes the public pair
 * spelling ("EUR/USD"). An already-published draft returns its linked
 * signal with created: false, so a second click can never duplicate the
 * signal or its notice. take_profit = tp1 keeps the old NOT NULL column
 * filled; tp1/tp2/tp3 carry the real three targets. The draft's
 * previous-day D1 bar (prev_open / prev_high / prev_low / prev_close,
 * when the indicator sent one) is carried onto the new signal — this
 * one function is the publish path for BOTH the Owner Publish click
 * and auto-publish, so both carry the bar the same way.
 */
function publishFiveNineDraft(id, publicPairName) {
  const draft = getFiveNineDraft(id);
  if (!draft) return null;
  if (draft.status === 'published') {
    return { draft, signal: draft.signal_id ? getSignal(draft.signal_id) : null, created: false };
  }
  if (draft.status !== 'draft') return { draft, signal: null, created: false };
  const ts = nowIso();
  db.exec('BEGIN');
  try {
    const r = db.prepare(`INSERT INTO signals
      (pair, direction, entry, take_profit, stop_loss, status, created_at,
       updated_at, tp1, tp2, tp3_status, tp3_price, tp3_time, timeframe, source,
       prev_open, prev_high, prev_low, prev_close)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      publicPairName, draft.direction, draft.opening_price, draft.tp1,
      draft.stop_loss, 'open', ts, ts, draft.tp1, draft.tp2, draft.tp3_status,
      draft.tp3_price, draft.tp3_time, draft.timeframe, 'five_nine_entry',
      draft.prev_open, draft.prev_high, draft.prev_low, draft.prev_close);
    db.prepare("UPDATE five_nine_entry_drafts SET status = 'published', signal_id = ?, updated_at = ? WHERE id = ?")
      .run(r.lastInsertRowid, ts, draft.id);
    db.exec('COMMIT');
    return { draft: getFiveNineDraft(draft.id), signal: getSignal(r.lastInsertRowid), created: true };
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

// --- Closing emails (legacy) ----------------------------------------------
// Retained for historical rows only: since 2026-12-21 the manual-close
// handler creates and sends no closing email, so nothing calls
// createClosingEmails anymore. The UNIQUE (signal_id, order_id) made a
// repeated close or resend safe while the emails existed.
function createClosingEmails(signalId, result) {
  const ts = nowIso();
  const paid = db.prepare("SELECT * FROM orders WHERE signal_id = ? AND status = 'paid' ORDER BY id").all(signalId);
  for (const o of paid) {
    db.prepare(`INSERT OR IGNORE INTO signal_closing_emails
      (signal_id, order_id, result, status, attempts, created_at, updated_at)
      VALUES (?,?,?,?,0,?,?)`).run(signalId, o.id, result, 'pending', ts, ts);
  }
  return listClosingEmailsForSignal(signalId);
}

function listClosingEmailsForSignal(signalId) {
  return db.prepare('SELECT * FROM signal_closing_emails WHERE signal_id = ? ORDER BY id').all(signalId);
}

function getClosingEmail(id) {
  return db.prepare('SELECT * FROM signal_closing_emails WHERE id = ?').get(id) || null;
}

function listClosingEmails() {
  return db.prepare(`SELECT c.*, s.pair AS signal_pair, o.buyer_name, o.buyer_email
    FROM signal_closing_emails c
    JOIN signals s ON s.id = c.signal_id
    JOIN orders o ON o.id = c.order_id
    ORDER BY c.created_at DESC, c.id DESC`).all();
}

function setClosingEmailResult(id, status, error) {
  const ts = nowIso();
  db.prepare(`UPDATE signal_closing_emails SET status = ?, attempts = attempts + 1,
    last_error = ?, updated_at = ?, sent_at = ? WHERE id = ?`)
    .run(status, error || null, ts, status === 'sent' ? ts : null, id);
  return getClosingEmail(id);
}

// --- TP3 close recommendations (Owner control; buyer + Owner email) -----
function getTp3Recommendation(id) {
  return db.prepare('SELECT * FROM signal_tp3_recommendations WHERE id = ?').get(id) || null;
}
function getTp3RecommendationForSignal(signalId) {
  return db.prepare('SELECT * FROM signal_tp3_recommendations WHERE signal_id = ?').get(signalId) || null;
}
function createTp3Recommendation(signalId, status, holdReason, recheckAt, now) {
  const ts = (now || new Date()).toISOString();
  db.prepare(`INSERT OR IGNORE INTO signal_tp3_recommendations
    (signal_id, status, hold_reason, recheck_at, created_at, updated_at)
    VALUES (?,?,?,?,?,?)`).run(signalId, status, holdReason || null, recheckAt || null, ts, ts);
  return getTp3RecommendationForSignal(signalId);
}
function setTp3RecommendationStatus(id, status, holdReason, recheckAt, now, releaseReason) {
  const ts = (now || new Date()).toISOString();
  db.prepare(`UPDATE signal_tp3_recommendations SET status = ?, hold_reason = ?,
    recheck_at = ?, release_reason = CASE WHEN ? IS NOT NULL THEN ? ELSE release_reason END,
    released_at = CASE WHEN ? = 'ready' AND released_at IS NULL THEN ? ELSE released_at END,
    updated_at = ? WHERE id = ?`)
    .run(status, holdReason || null, recheckAt || null, releaseReason || null,
      releaseReason || null, status, ts, ts, id);
  return getTp3Recommendation(id);
}
function recordTp2Floor(id, price, time, now) {
  const ts = (now || new Date()).toISOString();
  // First valid reach wins: Sender retries can neither move the stored
  // private floor fact nor duplicate a release or an email.
  db.prepare(`UPDATE signal_tp3_recommendations SET tp2_floor_reached = 1,
    tp2_floor_price = ?, tp2_floor_time = ?, updated_at = ?
    WHERE id = ? AND tp2_floor_reached = 0`).run(price, time, ts, id);
  return getTp3Recommendation(id);
}
function listDueTp3Recommendations(now) {
  return db.prepare(`SELECT * FROM signal_tp3_recommendations
    WHERE status IN ('queued','held') AND recheck_at IS NOT NULL AND recheck_at <= ? ORDER BY id`)
    .all((now || new Date()).toISOString());
}
function listTp3Recommendations() {
  return db.prepare(`SELECT r.*, s.pair AS signal_pair, s.direction AS signal_direction,
      s.status AS signal_status, s.tp2 AS signal_tp2,
      s.tp3_status AS signal_tp3_status, s.tp3_price AS signal_tp3_price
    FROM signal_tp3_recommendations r JOIN signals s ON s.id = r.signal_id
    ORDER BY r.created_at DESC, r.id DESC`).all();
}
function findSamePairReplacement(signal) {
  if (!signal) return null;
  const newer = db.prepare(`SELECT * FROM signals
    WHERE pair = ? AND id > ? AND status = 'open' ORDER BY id LIMIT 1`)
    .get(signal.pair, signal.id);
  if (newer) return { type: 'signal', id: newer.id, pair: newer.pair, created_at: newer.created_at };
  // A publishable replacement draft is D1, still unpublished, for this
  // already-public pair, and touched after the old signal was published.
  // Discarded, non-D1 and other-pair drafts never hold the email.
  const draft = db.prepare(`SELECT * FROM five_nine_entry_drafts
    WHERE pair = ? AND timeframe = 'D1' AND status = 'draft' AND updated_at > ?
    ORDER BY updated_at DESC, id DESC LIMIT 1`)
    .get(signal.pair.replace('/', ''), signal.created_at);
  return draft ? { type: 'draft', id: draft.id, pair: signal.pair, created_at: draft.created_at } : null;
}
function syncTp3RecommendationEmails(recommendation, now) {
  const ts = (now || new Date()).toISOString();
  const paid = db.prepare("SELECT * FROM orders WHERE signal_id = ? AND status = 'paid' ORDER BY id")
    .all(recommendation.signal_id);
  for (const o of paid) {
    db.prepare(`INSERT OR IGNORE INTO signal_tp3_recommendation_emails
      (recommendation_id, signal_id, order_id, status, attempts, created_at, updated_at)
      VALUES (?,?,?,'pending',0,?,?)`).run(recommendation.id, recommendation.signal_id, o.id, ts, ts);
  }
  return listTp3RecommendationEmails(recommendation.id);
}
function listTp3RecommendationEmails(recommendationId) {
  return db.prepare('SELECT * FROM signal_tp3_recommendation_emails WHERE recommendation_id = ? ORDER BY id')
    .all(recommendationId);
}
function listAllTp3RecommendationEmails() {
  return db.prepare(`SELECT e.*, o.buyer_name, o.buyer_email
    FROM signal_tp3_recommendation_emails e JOIN orders o ON o.id = e.order_id
    ORDER BY e.recommendation_id DESC, e.id`).all();
}
function getTp3RecommendationEmail(id) {
  return db.prepare('SELECT * FROM signal_tp3_recommendation_emails WHERE id = ?').get(id) || null;
}
function setTp3RecommendationEmailResult(id, status, error, now) {
  const ts = (now || new Date()).toISOString();
  db.prepare(`UPDATE signal_tp3_recommendation_emails SET status = ?, attempts = attempts + 1,
    last_error = ?, updated_at = ?, sent_at = ? WHERE id = ?`)
    .run(status, error || null, ts, status === 'sent' ? ts : null, id);
  return getTp3RecommendationEmail(id);
}
function syncTp3RecommendationOwnerEmails(recommendation, recipients, now) {
  const ts = (now || new Date()).toISOString();
  for (const recipient of recipients || []) {
    db.prepare(`INSERT OR IGNORE INTO signal_tp3_recommendation_owner_emails
      (recommendation_id, signal_id, recipient, status, attempts, created_at, updated_at)
      VALUES (?,?,?,'pending',0,?,?)`).run(recommendation.id, recommendation.signal_id, recipient, ts, ts);
  }
  return listTp3RecommendationOwnerEmails(recommendation.id);
}
function listTp3RecommendationOwnerEmails(recommendationId) {
  return db.prepare('SELECT * FROM signal_tp3_recommendation_owner_emails WHERE recommendation_id = ? ORDER BY id')
    .all(recommendationId);
}
function listAllTp3RecommendationOwnerEmails() {
  return db.prepare(`SELECT * FROM signal_tp3_recommendation_owner_emails
    ORDER BY recommendation_id DESC, id`).all();
}
function getTp3RecommendationOwnerEmail(id) {
  return db.prepare('SELECT * FROM signal_tp3_recommendation_owner_emails WHERE id = ?').get(id) || null;
}
function setTp3RecommendationOwnerEmailResult(id, status, error, now) {
  const ts = (now || new Date()).toISOString();
  db.prepare(`UPDATE signal_tp3_recommendation_owner_emails SET status = ?, attempts = attempts + 1,
    last_error = ?, updated_at = ?, sent_at = ? WHERE id = ?`)
    .run(status, error || null, ts, status === 'sent' ? ts : null, id);
  return getTp3RecommendationOwnerEmail(id);
}

// --- Owner price-hit emails (one per level per signal per recipient) ----
// Mirrors the TP3 Owner-email rows above: recipients come from config
// only (OWNER_EMAIL, else SMTP_FROM — see src/mail.js), each recipient
// keeps their own pending | sent | failed row, and the UNIQUE triple
// makes a repeated sync a no-op for rows that already exist.
function syncLevelHitEmails(signalId, level, recipients, now) {
  const ts = (now || new Date()).toISOString();
  for (const recipient of recipients || []) {
    db.prepare(`INSERT OR IGNORE INTO signal_level_hit_emails
      (signal_id, level, recipient, status, attempts, created_at, updated_at)
      VALUES (?,?,?,'pending',0,?,?)`).run(signalId, level, recipient, ts, ts);
  }
  return listLevelHitEmails(signalId, level);
}
function listLevelHitEmails(signalId, level) {
  if (level) {
    return db.prepare('SELECT * FROM signal_level_hit_emails WHERE signal_id = ? AND level = ? ORDER BY id')
      .all(signalId, level);
  }
  return db.prepare('SELECT * FROM signal_level_hit_emails WHERE signal_id = ? ORDER BY id').all(signalId);
}
function listAllLevelHitEmails() {
  return db.prepare(`SELECT e.*, s.pair AS signal_pair, s.direction AS signal_direction,
      s.status AS signal_status
    FROM signal_level_hit_emails e JOIN signals s ON s.id = e.signal_id
    ORDER BY e.created_at DESC, e.id DESC`).all();
}
function getLevelHitEmail(id) {
  return db.prepare('SELECT * FROM signal_level_hit_emails WHERE id = ?').get(id) || null;
}
function setLevelHitEmailResult(id, status, error, now) {
  const ts = (now || new Date()).toISOString();
  db.prepare(`UPDATE signal_level_hit_emails SET status = ?, attempts = attempts + 1,
    last_error = ?, updated_at = ?, sent_at = ? WHERE id = ?`)
    .run(status, error || null, ts, status === 'sent' ? ts : null, id);
  return getLevelHitEmail(id);
}

module.exports = {
  db, nowIso, createSignal, getSignal, listSignals, setSignalStatus, autoMarkSignalResult, deleteSignal,
  recordSignalLevelHits,
  createOrder, getOrder, getOrderByToken, getOrderBySession, setOrderSession,
  markOrderPaid, setOrderEmailStatus, listOrders, countWonLost, pairWinLoss,
  countEarlierPaidSignalOrders, isFirstPaidSignalOrder,
  countPaidSignalOrders, subscriberCalculatorGranted,
  getSetting, setSetting,
  subscriberHasAccess, upsertSubscriber, getSubscriber, getSubscriberByToken,
  getSubscriberByEmail, getSubscriberBySubscriptionId, listSubscribers,
  getSubscriberByReferralCode, setSubscriberReferrer, addCalendarMonth,
  getReferral, getReferralByReferredSubscriber, grantReferralReward,
  setReferralEmailResult, getReferralStats, listReferralAffiliates,
  listActiveSubscribers, updateSubscriberFromStripe, setSubscriberCalculatorGranted,
  setSubscriberWelcomeEmailStatus, revokeSubscriber,
  recordSubscriberDelivery, listSubscriberDeliveriesForSignal,
  getSubscriberDelivery, setSubscriberDeliveryEmailResult,
  syncTp3RecommendationSubscriberEmails, listTp3RecommendationSubscriberEmails,
  getTp3RecommendationSubscriberEmail, setTp3RecommendationSubscriberEmailResult,
  createLead, getLead, listLeads, setLeadContacted, deleteLead,
  subscribeAlert, getAlertSubscriber, listAlertSubscribers,
  listActiveAlertSubscribers, countActiveAlertSubscribers,
  setAlertSubscriberActive, deleteAlertSubscriber,
  createIndicatorOrder, getIndicatorOrder, getIndicatorOrderByToken,
  getIndicatorOrderBySession, setIndicatorOrderSession, markIndicatorOrderPaid,
  setIndicatorOrderEmailStatus, listIndicatorOrders,
  hasPaidStealthOrder, addStealthMint, listStealthMints,
  getMemberBoard, saveMemberBoard,
  queueRobotBuild, getRobotBuild, getLatestRobotBuild,
  listQueuedRobotBuilds, listRobotBuilds, completeRobotBuild, failRobotBuild,
  createCourseOrder, getCourseOrder, getCourseOrderByToken,
  getCourseOrderBySession, setCourseOrderSession, markCourseOrderPaid,
  setCourseOrderEmailStatus, listCourseOrders, deleteCourseOrder,
  recordVisitorMetric, getVisitorStats, VISITOR_METRICS,
  getFiveNineDraft, getFiveNineDraftByClientId, listFiveNineDrafts,
  upsertFiveNineDraft, discardFiveNineDraft, publishFiveNineDraft,
  createClosingEmails, listClosingEmailsForSignal, getClosingEmail,
  listClosingEmails, setClosingEmailResult,
  getTp3Recommendation, getTp3RecommendationForSignal, createTp3Recommendation,
  setTp3RecommendationStatus, recordTp2Floor, listDueTp3Recommendations, listTp3Recommendations,
  findSamePairReplacement, syncTp3RecommendationEmails,
  listTp3RecommendationEmails, listAllTp3RecommendationEmails,
  getTp3RecommendationEmail, setTp3RecommendationEmailResult,
  syncTp3RecommendationOwnerEmails, listTp3RecommendationOwnerEmails,
  listAllTp3RecommendationOwnerEmails, getTp3RecommendationOwnerEmail,
  setTp3RecommendationOwnerEmailResult,
  syncLevelHitEmails, listLevelHitEmails, listAllLevelHitEmails,
  getLevelHitEmail, setLevelHitEmailResult,
  recordDbBackup, updateDbBackupEmail, getLatestDbBackup, listDbBackups,
  recordAppAnnouncement, listAppAnnouncements, getLatestAppAnnouncements,
  getWatchState, setWatchState,
};
