'use strict';
const fs = require('fs'); const os = require('os'); const path = require('path');
process.env.DATABASE_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fp-tp3-')), 'test.db');
const test = require('node:test'); const assert = require('node:assert/strict');
const db = require('../src/db'); const mailReal = require('../src/mail'); const views = require('../src/views');
const { createTp3RecommendationService, postingWindowRecheck } = require('../src/tp3-recommendation');
let behavior = { sent: true }; const sent = [];
const mail = { sendTp3RecommendationEmail: async (x) => { sent.push(x); return behavior; } };
const svc = createTp3RecommendationService({ db, mail });
let seq = 0;
function signal(pair='AUD/JPY', opts={}) {
  const ts = opts.created || '2026-12-01T22:00:00.000Z';
  const r = db.db.prepare(`INSERT INTO signals (pair,direction,entry,take_profit,stop_loss,status,created_at,updated_at,tp1,tp2,tp3_status,tp3_price,tp3_time,timeframe,source) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(pair, opts.direction||'BUY', 100, 100.8, 99.5, opts.status||'open', ts, ts,
      opts.legacy ? null : 100.8, opts.legacy ? null : 101.6, opts.legacy ? null : (opts.tp3||'flipped'),
      opts.legacy ? null : 101.2, opts.legacy ? null : '2026.12.16 00:00:00', 'D1', 'five_nine_entry');
  return db.getSignal(r.lastInsertRowid);
}
function order(s, paid=true) { seq++; const o=db.createOrder({signalId:s.id,buyerName:'Buyer '+seq,buyerEmail:`b${seq}@example.test`,accessToken:'tok'+seq}); if(paid) db.markOrderPaid(o.id,'pi'); return db.getOrder(o.id); }
function draft(pair='AUDJPY', status='draft', tf='D1') { seq++; const ts='2026-12-16T20:00:00.000Z';
 return db.db.prepare(`INSERT INTO five_nine_entry_drafts (client_id,pair,timeframe,direction,rank,opening_price,opening_time,stop_loss,renko_dot,renko_dot_time,tp1,tp2,tp3_status,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
 .run('c'+seq,pair,tf,'SELL','',100,'2026.12.16 17:00:00',100.5,'MAIN','2026.12.16 00:00:00',99.2,98.4,'waiting',status,ts,ts); }
const outside = new Date('2026-12-16T15:00:00Z'); // Wed 10 AM ET

test('no replacement sends exact paid buyers once and retry dedupes', async () => {
  const s=signal('EUR/USD'); order(s); order(s); order(s,false); const other=signal('GBP/USD'); order(other);
  const r=await svc.handleSignal(s.id,outside); assert.equal(r.status,'ready'); assert.equal(sent.length,2);
  await svc.handleSignal(s.id,outside); assert.equal(sent.length,2); assert.equal(svc.acknowledgement(r),'tp3_email_sent');
  assert.equal(db.getSignal(s.id).status,'open');
});
test('same-pair draft holds, other pair does not, explicit release sends', async () => {
  draft('USDJPY'); const s=signal('USD/CHF'); order(s); assert.equal((await svc.handleSignal(s.id,outside)).status,'ready');
  const a=signal('AUD/JPY'); order(a); draft('AUDJPY'); const before=sent.length;
  const r=await svc.handleSignal(a.id,outside); assert.equal(r.status,'held'); assert.match(r.hold_reason,/draft/); assert.equal(sent.length,before);
  assert.equal((await svc.release(r.id,outside)).status,'ready'); assert.equal(sent.length,before+1);
});
test('newer same-pair open signal holds', async () => {
  const s=signal('NZD/USD'); order(s); signal('NZD/USD',{direction:'SELL',tp3:'waiting'});
  assert.equal((await svc.handleSignal(s.id,outside)).status,'held');
});
test('posting window recheck: no replacement sends, replacement holds; DST', async () => {
  const winter=new Date('2026-12-16T22:30:00Z'); // Wed 5:30 PM EST
  assert.equal(postingWindowRecheck(winter).toISOString(),'2026-12-16T23:00:00.000Z');
  assert.equal(postingWindowRecheck(new Date('2026-07-15T21:30:00Z')).toISOString(),'2026-07-15T22:00:00.000Z');
  const s=signal('USD/CAD'); order(s); const r=await svc.handleSignal(s.id,winter); assert.equal(r.status,'queued');
  await svc.processDue(new Date('2026-12-16T23:00:00Z')); assert.equal(db.getTp3Recommendation(r.id).status,'ready');
  const a=signal('CHF/JPY'); order(a); const q=await svc.handleSignal(a.id,winter); draft('CHFJPY');
  await svc.processDue(new Date('2026-12-16T23:01:00Z')); assert.equal(db.getTp3Recommendation(q.id).status,'held');
});
test('SMTP absent pending, failure and resend', async () => {
  behavior={sent:false,reason:'not_configured'}; const s=signal('GBP/JPY'); order(s);
  const r=await svc.handleSignal(s.id,outside); let e=db.listTp3RecommendationEmails(r.id)[0];
  assert.equal(e.status,'pending'); assert.equal(svc.acknowledgement(r),'tp3_email_pending');
  behavior={sent:false,reason:'send_failed',error:'mock'}; e=await svc.resendEmail(e.id,outside); assert.equal(e.status,'failed');
  behavior={sent:true}; e=await svc.resendEmail(e.id,outside); assert.equal(e.status,'sent');
  const n=sent.length; await svc.resendEmail(e.id,outside); assert.equal(sent.length,n);
});
test('legacy, waiting, closed and discarded draft do not email', async () => {
  const before=sent.length; assert.equal(await svc.handleSignal(signal('USD/JPY',{legacy:true}).id,outside),null);
  assert.equal(await svc.handleSignal(signal('USD/JPY',{tp3:'waiting'}).id,outside),null);
  assert.equal(await svc.handleSignal(signal('USD/JPY',{status:'closed'}).id,outside),null);
  draft('AUDUSD','discarded'); const s=signal('AUD/USD'); order(s); assert.equal((await svc.handleSignal(s.id,outside)).status,'ready');
  assert.equal(sent.length,before+1);
});
test('generic customer wording and locked public leakage', () => {
  const s=signal('EUR/USD'); const html=mailReal.tp3RecommendationEmailHtml({buyerName:'A',signal:s});
  assert.doesNotMatch(html,/Five Nine|5-of-9|flip|reversal|Renko|101\.2|BUY|SELL/i);
  const page=views.publicPage({prices:[],updatedAt:outside,signals:[s],summary:{dateLabel:'x',newToday:[],openToday:[s],resolvedToday:[],buysToday:0,sellsToday:0},winLoss:{won:0,lost:0},newPairsToday:new Set(),unlockedIds:new Set(),priceByPair:{},calendar:{ok:true,events:[]},indicatorAvailability:{}});
  assert.doesNotMatch(page,/101\.2|5-of-9|TP3 close recommendations|Same-pair replacement hold/);
  assert.match(page,/Signal available/);
});
test('manual close supersedes held and closing rows still work', async () => {
  const s=signal('GBP/USD'); order(s); draft('GBPUSD'); const r=await svc.handleSignal(s.id,outside);
  assert.equal(r.status,'held'); db.setSignalStatus(s.id,'won'); svc.cancelForManualClose(s.id,outside);
  assert.equal(db.getTp3Recommendation(r.id).status,'cancelled');
  assert.equal(db.createClosingEmails(s.id,'won').length,1);
});
