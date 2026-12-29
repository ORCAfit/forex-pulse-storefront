'use strict';
/**
 * Robot build jobs — the site half of the auto-compile delivery
 * (owner order 2026-12-28). Buyers and members queue a build from
 * their download page / Bridge page (src/db.js robot_build_jobs); a
 * worker program on the owner's VPS polls the queue over the signed
 * /api/compile API in server.js, compiles the personal Executor robot
 * in MetaEditor, and posts the compiled .ex4 back here.
 *
 * completeJob is the ONLY place a compiled .ex4 exists on this
 * server: it is written to a temp file inside storageDir just long
 * enough to ride as the delivery email's attachment, then deleted in
 * every outcome. No route serves it, and the job row keeps only the
 * outcome — never the file. If the delivery email itself cannot be
 * sent (no SMTP, or the send fails), the job is marked FAILED with
 * the reason and the owner is notified: the customer silently
 * receiving nothing is the one outcome this flow must never produce,
 * and the worker keeps the built .ex4 in the job folder on the VPS,
 * so the owner can still send it by hand.
 */
const fs = require('fs');
const path = require('path');

const ROBOT_FILENAME = '4xPulse_Signal_Executor.ex4';

function createRobotBuildService({ db, mail, storageDir }) {
  async function notifyOwnerFailed(job, reason) {
    if (!job || !mail.ownerEmailRecipients || !mail.sendRobotBuildFailedOwnerEmail) return;
    for (const to of mail.ownerEmailRecipients()) {
      try {
        await mail.sendRobotBuildFailedOwnerEmail({ to, job, reason });
      } catch (e) {
        console.error('Robot build owner notification failed:', e.message);
      }
    }
  }

  // The worker compiled the robot: email it to the buyer/member as an
  // attachment and mark the job done. Returns { ok, emailed } or
  // { ok: false, status, error } for an unknown / already-finished /
  // file-less job.
  async function completeJob(id, ex4Buffer) {
    const job = db.getRobotBuild(id);
    if (!job) return { ok: false, status: 404, error: 'Unknown job.' };
    if (job.status !== 'queued') return { ok: false, status: 409, error: 'Job is not queued.' };
    if (!ex4Buffer || !ex4Buffer.length) return { ok: false, status: 400, error: 'Missing compiled file.' };
    fs.mkdirSync(storageDir, { recursive: true });
    const filePath = path.join(storageDir, `robot-job-${job.id}.ex4`);
    fs.writeFileSync(filePath, ex4Buffer);
    let result;
    try {
      result = await mail.sendRobotEmail({
        buyerName: job.buyer_name || '', buyerEmail: job.email, kind: job.kind, filePath,
      });
    } finally {
      try { fs.unlinkSync(filePath); } catch (_) { /* already gone */ }
    }
    if (result && result.sent) {
      db.completeRobotBuild(job.id);
      return { ok: true, emailed: true };
    }
    const reason = `Robot built, but the delivery email failed (${(result && (result.error || result.reason)) || 'unknown error'}). The compiled file is in the worker's job folder on the VPS — send it to the customer by hand.`;
    db.failRobotBuild(job.id, reason);
    await notifyOwnerFailed(db.getRobotBuild(job.id), reason);
    return { ok: true, emailed: false };
  }

  // The worker could not build the robot: mark it failed, notify the
  // owner, and email NOTHING to the customer.
  async function failJob(id, reason) {
    const job = db.getRobotBuild(id);
    if (!job) return { ok: false, status: 404, error: 'Unknown job.' };
    if (job.status !== 'queued') return { ok: false, status: 409, error: 'Job is not queued.' };
    const clean = String(reason || 'Build failed.').slice(0, 300);
    db.failRobotBuild(job.id, clean);
    await notifyOwnerFailed(db.getRobotBuild(job.id), clean);
    return { ok: true };
  }

  return { completeJob, failJob, notifyOwnerFailed, ROBOT_FILENAME };
}

module.exports = { createRobotBuildService, ROBOT_FILENAME };
