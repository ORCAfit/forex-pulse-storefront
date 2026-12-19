'use strict';
/**
 * Nightly database backup (Build Two, 2026-12-19).
 *
 * Every night at 11:30 PM New York time the app snapshots its SQLite
 * database with VACUUM INTO (a SQLite-safe snapshot of the live DB —
 * never a raw file copy), emails the snapshot as an attachment to the
 * owner recipients (the same ownerEmailRecipients() resolution as the
 * TP3 and level-hit owner emails), and keeps the last 7 snapshots on
 * the disk under the data directory's backups/ folder.
 *
 * Every run is recorded in the db_backups table (snapshot outcome +
 * email outcome), and Store health reads the latest row — a failure
 * is logged and visible to the owner, never silent. Nothing here can
 * take the site down: runBackup never throws, and the scheduler is
 * fire-and-forget with an unref'd timer. The backup file and its
 * contents are never exposed on any public route — the only copies
 * are the disk rotation and the owner's mailbox.
 */
const fs = require('fs');
const path = require('path');
const { newYorkParts, newYorkTimeToUtc } = require('./tp3-recommendation');

const BACKUP_HOUR = 23;
const BACKUP_MINUTE = 30;
const KEEP_DEFAULT = 7;
const FILE_PREFIX = 'forex-pulse-backup-';

function easternDateLabel(now) {
  const p = newYorkParts(now);
  const mm = String(p.month).padStart(2, '0');
  const dd = String(p.day).padStart(2, '0');
  return `${p.year}-${mm}-${dd}`;
}

function snapshotFilename(now) {
  return `${FILE_PREFIX}${easternDateLabel(now)}.db`;
}

/** Milliseconds from `now` until the next 11:30 PM New York time. */
function nextBackupDelayMs(now = new Date()) {
  for (let add = 0; add < 3; add++) {
    const probe = new Date(now.getTime() + add * 24 * 60 * 60 * 1000);
    const p = newYorkParts(probe);
    const candidate = newYorkTimeToUtc(p.year, p.month, p.day, BACKUP_HOUR, BACKUP_MINUTE);
    if (candidate.getTime() > now.getTime()) return candidate.getTime() - now.getTime();
  }
  return 24 * 60 * 60 * 1000; // unreachable in practice; stay on a daily beat
}

function createDbBackupService({ db, mail, dir, keep = KEEP_DEFAULT }) {
  if (!db || !mail || !dir) throw new Error('createDbBackupService needs { db, mail, dir }');

  function rotate() {
    const names = fs.readdirSync(dir)
      .filter((n) => n.startsWith(FILE_PREFIX) && n.endsWith('.db'))
      .sort(); // date-stamped names sort oldest first
    while (names.length > keep) {
      const victim = names.shift();
      try { fs.unlinkSync(path.join(dir, victim)); } catch (_) { /* already gone */ }
    }
  }

  /**
   * One backup run. Never throws. Returns the db_backups row.
   * deps.fsExec is a test seam for the snapshot step itself.
   */
  async function runBackup(now = new Date()) {
    const filename = snapshotFilename(now);
    const filePath = path.join(dir, filename);
    let row;
    try {
      fs.mkdirSync(dir, { recursive: true });
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath); // VACUUM INTO needs a fresh target
      const escaped = filePath.replace(/'/g, "''");
      db.db.exec(`VACUUM INTO '${escaped}'`);
      const size = fs.statSync(filePath).size;
      if (!size) throw new Error('snapshot file is empty');
      row = db.recordDbBackup({ filename, sizeBytes: size, status: 'ok', emailStatus: 'pending' });
      console.log(`DB backup: snapshot ${filename} (${size} bytes) written.`);
    } catch (e) {
      console.error('DB backup: snapshot failed:', e.message);
      try {
        row = db.recordDbBackup({ filename, sizeBytes: null, status: 'failed', emailStatus: 'none', error: e.message });
      } catch (_) { /* even the bookkeeping failed — the log line above stands */ }
      return row || null;
    }

    try { rotate(); } catch (e) { console.error('DB backup: rotation failed:', e.message); }

    // Email the snapshot to every owner recipient. Each send is
    // independent; the aggregate outcome lands on the backup row.
    const recipients = typeof mail.ownerEmailRecipients === 'function'
      ? [...new Set((mail.ownerEmailRecipients() || []).map((r) => String(r).trim().toLowerCase()).filter(Boolean))]
      : [];
    if (!recipients.length) {
      console.error('DB backup: no owner recipients configured — backup email not sent.');
      return db.updateDbBackupEmail(row.id, 'none', 'no owner recipients configured');
    }
    let sent = 0;
    let lastError = null;
    let notConfigured = false;
    for (const to of recipients) {
      const r = typeof mail.sendDbBackupEmail === 'function'
        ? await mail.sendDbBackupEmail({ toEmail: to, filename, filePath, dateLabel: easternDateLabel(now), sizeBytes: row.size_bytes })
        : { sent: false, reason: 'not_configured', error: 'email not configured' };
      if (r.sent) sent += 1;
      else {
        lastError = r.error || r.reason || 'send failed';
        if (r.reason === 'not_configured') notConfigured = true;
      }
    }
    const emailStatus = sent === recipients.length ? 'sent'
      : sent > 0 ? 'partial'
      : notConfigured ? 'not_configured' : 'failed';
    console.log(`DB backup: email ${emailStatus} — ${sent}/${recipients.length} recipient(s).`);
    return db.updateDbBackupEmail(row.id, emailStatus, sent === recipients.length ? null : lastError);
  }

  /** Schedule the nightly run; reschedules itself after each run. */
  function start() {
    const delay = nextBackupDelayMs(new Date());
    const t = setTimeout(() => {
      runBackup(new Date()).catch((e) => console.error('DB backup run failed:', e.message)).finally(start);
    }, delay);
    if (t.unref) t.unref();
    console.log(`DB backup: next snapshot in ${Math.round(delay / 60000)} minutes (11:30 PM New York).`);
    return t;
  }

  return { runBackup, start };
}

module.exports = { createDbBackupService, nextBackupDelayMs, snapshotFilename, easternDateLabel };
