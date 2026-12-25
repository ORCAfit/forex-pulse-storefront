'use strict';
const fs = require('fs'); const os = require('os'); const path = require('path');
process.env.DATABASE_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fp-tp3-')), 'test.db');
const test = require('node:test'); const assert = require('node:assert/strict');
const db = require('../src/db'); const mailReal = require('../src/mail'); const views = require('../src/views'); const fiveNine = require('../src/five-nine-entry');
const { createTp3RecommendationService, postingWindowRecheck, nextCycleRelease } = require('../src/tp3-recommendation');
let behavior = { sent: true }; const sent = [];
const mail = { sendTp3RecommendationEmail: async (x) => { sent.push(x); return behavior; } };
const svc = createTp3RecommendationService({ db, mail });
let seq = 0;
function signal(pair='AUD/JPY', opts={}) {
  const ts = opts.created || '2026-12-01T22:00:00.000Z';
  const r = db.db.prepare(`INSERT INTO signals (pair,direction,entry,take_profit,stop_loss,status,created_at,updated_at,tp1,tp2,tp3_status,tp3_price,tp3_time,timeframe,source) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(pair, opts.direction||'BUY', opts.entry ?? 100, opts.tp1 ?? 100.8, opts.stop ?? 99.5, opts.status||'open', ts, ts,
      opts.legacy ? null : (opts.tp1 ?? 100.8), opts.legacy ? null : (opts.tp2 ?? 101.6), opts.legacy ? null : (opts.tp3||'flipped'),
      opts.legacy ? null : (opts.tp3Price ?? 101.2), opts.legacy ? null : '2026.12.16 00:00:00', 'D1', 'five_nine_entry');
  return db.getSignal(r.lastInsertRowid);
}
function order(s, paid=true) { seq++; const o=db.createOrder({signalId:s.id,buyerName:'Buyer '+seq,buyerEmail:`b${seq}@example.test`,accessToken:'tok'+seq}); if(paid) db.markOrderPaid(o.id,'pi'); return db.getOrder(o.id); }
function draft(pair='AUDJPY', status='draft', tf='D1') { seq++; const ts='2026-12-16T20:00:00.000Z';
 return db.db.prepare(`INSERT INTO five_nine_entry_drafts (client_id,pair,timeframe,direction,rank,opening_price,opening_time,stop_loss,renko_dot,renko_dot_time,tp1,tp2,tp3_status,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
 .run('c'+seq,pair,tf,'SELL','',100,'2026.12.16 17:00:00',100.5,'MAIN','2026.12.16 00:00:00',99.2,98.4,'waiting',status,ts,ts); }
const outside = new Date('2026-12-16T15:00:00Z'); // Wed 10 AM ET

test('no replacement releases: ZERO customer emails created or sent, retry dedupes (2026-12-21)', async () => {
  const s=signal('EUR/USD'); order(s); order(s); order(s,false); const other=signal('GBP/USD'); order(other);
  const r=await svc.handleSignal(s.id,outside); assert.equal(r.status,'ready');
  // No buyer email is sent and no buyer email row is even created,
  // however many paid buyers the signal has.
  assert.equal(sent.length,0);
  assert.equal(db.listTp3RecommendationEmails(r.id).length,0);
  await svc.handleSignal(s.id,outside); assert.equal(sent.length,0);
  assert.equal(db.listTp3RecommendationEmails(r.id).length,0);
  assert.equal(svc.acknowledgement(r),'tp3_released');
  // TP3 release auto-marks the signal won (2026-12-19 rule).
  assert.equal(db.getSignal(s.id).status,'won');
  assert.equal(db.getSignal(s.id).auto_result,'tp3');
});
test('same-pair draft holds, other pair does not, explicit release sends no customer email', async () => {
  draft('USDJPY'); const s=signal('USD/CHF'); order(s); assert.equal((await svc.handleSignal(s.id,outside)).status,'ready');
  const a=signal('AUD/JPY'); order(a); draft('AUDJPY'); const before=sent.length;
  const r=await svc.handleSignal(a.id,outside); assert.equal(r.status,'held'); assert.match(r.hold_reason,/draft/); assert.equal(sent.length,before);
  assert.equal((await svc.release(r.id,outside)).status,'ready'); assert.equal(sent.length,before);
  assert.equal(db.listTp3RecommendationEmails(r.id).length,0);
});
test('newer same-pair open signal holds', async () => {
  const s=signal('NZD/USD'); order(s); signal('NZD/USD',{direction:'SELL',tp3:'waiting'});
  assert.equal((await svc.handleSignal(s.id,outside)).status,'held');
});
test('posting window recheck: no replacement sends, replacement holds; DST', async () => {
  const winter=new Date('2026-12-16T23:30:00Z'); // Wed 6:30 PM EST
  assert.equal(postingWindowRecheck(winter).toISOString(),'2026-12-17T00:00:00.000Z');
  assert.equal(postingWindowRecheck(new Date('2026-07-15T22:30:00Z')).toISOString(),'2026-07-15T23:00:00.000Z');
  const s=signal('USD/CAD'); order(s); const r=await svc.handleSignal(s.id,winter); assert.equal(r.status,'queued');
  await svc.processDue(new Date('2026-12-17T00:00:00Z')); assert.equal(db.getTp3Recommendation(r.id).status,'ready');
  const a=signal('CHF/JPY'); order(a); const q=await svc.handleSignal(a.id,winter); draft('CHFJPY');
  await svc.processDue(new Date('2026-12-17T00:01:00Z')); assert.equal(db.getTp3Recommendation(q.id).status,'held');
});
test('no SMTP state creates a buyer row: release never creates or sends customer email', async () => {
  for (const b of [{sent:false,reason:'not_configured'},{sent:false,reason:'send_failed',error:'mock'},{sent:true}]) {
    behavior=b; const s=signal('GBP/JPY'); order(s);
    const r=await svc.handleSignal(s.id,outside); assert.equal(r.status,'ready');
    assert.equal(db.listTp3RecommendationEmails(r.id).length,0);
    assert.equal(svc.acknowledgement(r),'tp3_released');
  }
  assert.equal(sent.length,0); // the customer sender was never even called
  behavior={sent:true};
});
test('legacy, waiting, closed and discarded draft do not email', async () => {
  const before=sent.length; assert.equal(await svc.handleSignal(signal('USD/JPY',{legacy:true}).id,outside),null);
  assert.equal(await svc.handleSignal(signal('USD/JPY',{tp3:'waiting'}).id,outside),null);
  assert.equal(await svc.handleSignal(signal('USD/JPY',{status:'closed'}).id,outside),null);
  draft('AUDUSD','discarded'); const s=signal('AUD/USD'); order(s); assert.equal((await svc.handleSignal(s.id,outside)).status,'ready');
  assert.equal(sent.length,before); // the release itself emailed nobody
});
test('no customer result/flip email exists in the mail module; locked public leakage', () => {
  const s=signal('EUR/USD');
  // Removed 2026-12-21: there is no TP3 customer email and no closing
  // email left to send, in any wording.
  assert.equal(mailReal.sendTp3RecommendationEmail,undefined);
  assert.equal(mailReal.tp3RecommendationEmailHtml,undefined);
  assert.equal(mailReal.sendClosingEmail,undefined);
  assert.equal(mailReal.closingEmailHtml,undefined);
  const page=views.publicPage({prices:[],updatedAt:outside,signals:[s],summary:{dateLabel:'x',newToday:[],openToday:[s],resolvedToday:[],buysToday:0,sellsToday:0},winLoss:{won:0,lost:0},newPairsToday:new Set(),unlockedIds:new Set(),priceByPair:{},calendar:{ok:true,events:[]},indicatorAvailability:{}});
  assert.doesNotMatch(page,/101\.2|5-of-9|TP3 close recommendations|Same-pair replacement hold/);
  assert.match(page,/Signal available/);
});
test('manual close supersedes a held recommendation', async () => {
  const s=signal('GBP/USD'); order(s); draft('GBPUSD'); const r=await svc.handleSignal(s.id,outside);
  assert.equal(r.status,'held'); db.setSignalStatus(s.id,'won'); svc.cancelForManualClose(s.id,outside);
  assert.equal(db.getTp3Recommendation(r.id).status,'cancelled');
});

test('held auto-releases next D1 cycle without Owner, restart-safe stored time', async () => {
  assert.equal(nextCycleRelease(new Date('2026-12-16T23:00:00Z')).toISOString(),'2026-12-17T23:00:00.000Z');
  assert.equal(nextCycleRelease(new Date('2026-12-17T23:00:00Z')).toISOString(),'2026-12-20T23:00:00.000Z');
  const s=signal('USD/JPY'); order(s); draft('USDJPY');
  const r=await svc.handleSignal(s.id,new Date('2026-12-16T23:00:00Z'));
  assert.equal(r.status,'held'); assert.equal(r.recheck_at,'2026-12-17T23:00:00.000Z');
  await svc.processDue(new Date('2026-12-17T22:59:00Z')); assert.equal(db.getTp3Recommendation(r.id).status,'held');
  await svc.processDue(new Date('2026-12-17T23:00:00Z')); assert.equal(db.getTp3Recommendation(r.id).status,'ready');
});

// Synthetic unique pairs below keep replacement state isolated in the
// shared temporary DB. Default BUY: TP2 101.6; armed TP3 102.4.
const floorAt = (price, time='2026.12.17 01:02:03') => ({ price, time });
function heldSignal(pair, opts={}) {
  const s=signal(pair,{tp3Price:102.4,...opts}); order(s); draft(pair.replace('/','')); return s;
}

test('validateRecord TP2 floor: strict all-or-none, armed sides, gap, bogus fields', () => {
  const base={client_id:'floor-test-1',pair:'EURUSD',timeframe:'D1',direction:'BUY',rank:'',opening_price:100,opening_time:'2026.12.01 00:00:00',stop_loss:99.5,renko_dot:'MAIN',renko_dot_time:'2026.12.01 00:00:00',tp1:100.8,tp2:101.6,tp3_status:'flipped',tp3_price:102.4,tp3_time:'2026.12.16 00:00:00'};
  assert.equal(fiveNine.validateRecord(base).tp2_floor_reached,false); // absent on TP3
  const f={...base,tp2_floor_reached:true,tp2_floor_price:101.6,tp2_floor_time:'2026.12.17 01:02:03'};
  assert.equal(fiveNine.validateRecord(f).tp2_floor_price,101.6);
  assert.ok(fiveNine.validateRecord({...f,tp2_floor_price:99.9})); // gap through
  const sell={...f,direction:'SELL',stop_loss:100.5,tp1:99.2,tp2:98.4,tp3_price:97.6,tp2_floor_price:100.1};
  assert.ok(fiveNine.validateRecord(sell));
  for (const bad of [
    {...f,tp2_floor_reached:false},{...f,tp2_floor_reached:'true'},
    {...base,tp2_floor_reached:true},{...base,tp2_floor_price:101.6},
    {...base,tp2_floor_time:'2026.12.17 01:02:03'},
    {...f,tp3_status:'waiting'},{...f,tp3_price:101.6},{...f,tp3_price:101.2},
    {...f,tp2_floor_price:101.61},{...f,tp2_floor_price:0},{...f,tp2_floor_price:'101.6'},
    {...f,tp2_floor_time:'2026.02.30 01:02:03'},{...f,tp2_floor_time:'2026-12-17 01:02:03'},
    {...sell,tp3_price:98.4},{...sell,tp3_price:98.8},{...sell,tp2_floor_price:98.39},
  ]) assert.equal(fiveNine.validateRecord(bad),null,JSON.stringify(bad));
  // Published levels win over claimed resend levels.
  const published={direction:'BUY',tp2:101.6,tp3_status:'flipped',tp3_price:102.4};
  assert.equal(fiveNine.tp2FloorValidForSignal(published,{...f,tp2:103,tp3_price:104,tp2_floor_price:102}),false);
  assert.equal(fiveNine.tp2FloorValidForSignal({...published,tp3_price:101.2},f),false);
  assert.equal(fiveNine.tp2FloorValidForSignal(published,f),true);
});

test('BUY and SELL held floors release before next cycle, no customer email, retry dedupes', async () => {
  const buy=heldSignal('FLA/AAA'); order(buy); order(buy,false);
  let r=await svc.handleSignal(buy.id,outside); assert.equal(r.status,'held');
  assert.equal(r.recheck_at,'2026-12-17T23:00:00.000Z');
  const before=sent.length;
  r=await svc.handleSignal(buy.id,new Date('2026-12-17T10:00:00Z'),floorAt(101.6));
  assert.equal(r.status,'ready'); assert.equal(r.release_reason,'tp2_floor');
  assert.equal(r.tp2_floor_reached,1); assert.equal(r.tp2_floor_price,101.6);
  assert.equal(r.tp2_floor_time,'2026.12.17 01:02:03'); assert.equal(sent.length,before);
  assert.equal(db.listTp3RecommendationEmails(r.id).length,0);
  await svc.handleSignal(buy.id,new Date('2026-12-17T10:01:00Z'),floorAt(99));
  assert.equal(sent.length,before); assert.equal(db.getTp3Recommendation(r.id).tp2_floor_price,101.6);
  assert.equal(db.getSignal(buy.id).status,'won'); // auto-marked at floor release

  const sell=heldSignal('FLB/BBB',{direction:'SELL',stop:100.5,tp1:99.2,tp2:98.4,tp3Price:97.6});
  r=await svc.handleSignal(sell.id,outside); assert.equal(r.status,'held');
  r=await svc.handleSignal(sell.id,new Date('2026-12-17T10:00:00Z'),floorAt(98.4));
  assert.equal(r.status,'ready'); assert.equal(r.release_reason,'tp2_floor'); assert.equal(db.getSignal(sell.id).status,'won');
});

test('gap through floor releases; next cycle first wins and later floor dedupes', async () => {
  const gap=heldSignal('FLC/CCC'); await svc.handleSignal(gap.id,outside);
  let r=await svc.handleSignal(gap.id,new Date('2026-12-17T09:00:00Z'),floorAt(98.7));
  assert.equal(r.status,'ready'); assert.equal(r.release_reason,'tp2_floor');
  const next=heldSignal('FLD/DDD'); r=await svc.handleSignal(next.id,outside);
  const before=sent.length;
  await svc.processDue(new Date(r.recheck_at)); r=db.getTp3Recommendation(r.id);
  assert.equal(r.status,'ready'); assert.equal(r.release_reason,'next_cycle'); assert.equal(sent.length,before);
  await svc.handleSignal(next.id,new Date('2026-12-18T10:00:00Z'),floorAt(100));
  assert.equal(sent.length,before); assert.equal(db.getTp3Recommendation(r.id).release_reason,'next_cycle');
});

test('TP3 at or before TP2: floor invalid, no immediate send, next-cycle fallback only', async () => {
  for (const [pair,opts,price] of [
    ['FLE/EEE',{tp3Price:101.6},101.6],
    ['FLF/FFF',{tp3Price:101.2},100],
    ['FLG/GGG',{direction:'SELL',stop:100.5,tp1:99.2,tp2:98.4,tp3Price:98.8},99],
  ]) {
    const s=heldSignal(pair,opts); let r=await svc.handleSignal(s.id,outside);
    const before=sent.length;
    r=await svc.handleSignal(s.id,new Date('2026-12-17T10:00:00Z'),floorAt(price));
    assert.equal(r.status,'held'); assert.equal(r.tp2_floor_reached,0); assert.equal(sent.length,before);
    await svc.processDue(new Date(r.recheck_at));
    r=db.getTp3Recommendation(r.id); assert.equal(r.status,'ready'); assert.equal(r.release_reason,'next_cycle');
  }
});

test('queued floor never sends early; 7 PM recheck releases with replacement, normal send without', async () => {
  const winter=new Date('2026-12-16T23:30:00Z'); // Wed 6:30 PM EST
  const s=signal('FLH/HHH',{tp3Price:102.4}); order(s);
  let r=await svc.handleSignal(s.id,winter); assert.equal(r.status,'queued');
  const before=sent.length;
  r=await svc.handleSignal(s.id,new Date('2026-12-16T23:45:00Z'),floorAt(101.5,'2026.12.16 17:45:00'));
  assert.equal(r.status,'queued'); assert.equal(r.tp2_floor_reached,1); assert.equal(sent.length,before);
  assert.equal(svc.acknowledgement(r),'tp3_queued');
  draft('FLHHHH'); // replacement appears before recheck
  await svc.processDue(new Date('2026-12-16T23:59:00Z')); assert.equal(db.getTp3Recommendation(r.id).status,'queued');
  await svc.processDue(new Date('2026-12-17T00:00:00Z'));
  r=db.getTp3Recommendation(r.id); assert.equal(r.status,'ready'); assert.equal(r.release_reason,'tp2_floor');

  const a=signal('FLI/III',{tp3Price:102.4}); order(a);
  let q=await svc.handleSignal(a.id,winter);
  q=await svc.handleSignal(a.id,new Date('2026-12-16T23:45:00Z'),floorAt(101.5,'2026.12.16 17:45:00'));
  assert.equal(q.status,'queued');
  await svc.processDue(new Date('2026-12-17T00:00:00Z'));
  q=db.getTp3Recommendation(q.id); assert.equal(q.status,'ready'); assert.equal(q.release_reason,'no_replacement');
});

test('no replacement and other-pair draft keep existing immediate send; DST next cycle', async () => {
  draft('FLKKKK'); const s=signal('FLJ/JJJ',{tp3Price:102.4}); order(s);
  const r=await svc.handleSignal(s.id,outside);
  assert.equal(r.status,'ready'); assert.equal(r.release_reason,'no_replacement');
  // Spring forward 2026: Sat Mar 7 11:30 PM EST -> Sun Mar 8 6 PM EDT
  // (a +24h probe would skip Sunday); fall: Thu Oct 29 6 PM EDT hold ->
  // Sun Nov 1 6 PM EST.
  assert.equal(nextCycleRelease(new Date('2026-03-08T04:30:00Z')).toISOString(),'2026-03-08T22:00:00.000Z');
  assert.equal(nextCycleRelease(new Date('2026-10-29T22:00:00Z')).toISOString(),'2026-11-01T23:00:00.000Z');
  assert.equal(nextCycleRelease(new Date('2026-07-15T22:30:00Z')).toISOString(),'2026-07-16T22:00:00.000Z');
});

test('stored floor/hold survive a fresh process; floor release creates no customer email in any SMTP state', async () => {
  const s=signal('FLL/LLL',{tp3Price:102.4}); order(s);
  let r=await svc.handleSignal(s.id,new Date('2026-12-16T23:30:00Z'));
  r=await svc.handleSignal(s.id,new Date('2026-12-16T23:45:00Z'),floorAt(101.5,'2026.12.16 17:45:00'));
  const {execFileSync}=require('child_process');
  const out=execFileSync(process.execPath,['-e',
    `const db=require(${JSON.stringify(path.join(__dirname,'..','src','db'))});console.log(JSON.stringify(db.getTp3Recommendation(${r.id})))`],
    {env:process.env,encoding:'utf8'});
  const stored=JSON.parse(out); assert.equal(stored.status,'queued');
  assert.equal(stored.tp2_floor_reached,1); assert.equal(stored.tp2_floor_price,101.5);
  assert.equal(stored.recheck_at,'2026-12-17T00:00:00.000Z');
  draft('FLLLLL');
  await createTp3RecommendationService({db,mail}).processDue(new Date('2026-12-17T00:00:00Z'));
  assert.equal(db.getTp3Recommendation(r.id).release_reason,'tp2_floor');

  // With email not configured, a floor release still records and
  // releases — and creates no buyer row to be pending, failed or resent.
  behavior={sent:false,reason:'not_configured'};
  const h=heldSignal('FLM/MMM'); await svc.handleSignal(h.id,outside);
  r=await svc.handleSignal(h.id,new Date('2026-12-17T10:00:00Z'),floorAt(101.6));
  assert.equal(r.status,'ready'); assert.equal(r.release_reason,'tp2_floor');
  assert.equal(db.listTp3RecommendationEmails(r.id).length,0);
  assert.equal(svc.acknowledgement(r),'tp3_released');
  await svc.handleSignal(h.id,new Date('2026-12-17T10:01:00Z'),floorAt(101.6)); // Sender retry
  assert.equal(db.listTp3RecommendationEmails(r.id).length,0); // retry dedupe: still nothing
  behavior={sent:true};
});

test('manual close supersedes queued/held floor state; closed and cancelled never send', async () => {
  const h=heldSignal('FLN/NNN'); let r=await svc.handleSignal(h.id,outside);
  db.setSignalStatus(h.id,'closed'); svc.cancelForManualClose(h.id,outside);
  const before=sent.length;
  r=await svc.handleSignal(h.id,new Date('2026-12-17T10:00:00Z'),floorAt(101.6));
  assert.equal(r.status,'cancelled'); assert.equal(sent.length,before);
  const q=signal('FLO/OOO',{tp3Price:102.4}); order(q);
  let qr=await svc.handleSignal(q.id,new Date('2026-12-16T23:30:00Z'));
  qr=await svc.handleSignal(q.id,new Date('2026-12-16T23:45:00Z'),floorAt(101.5,'2026.12.16 17:45:00'));
  db.setSignalStatus(q.id,'won'); svc.cancelForManualClose(q.id,outside);
  await svc.processDue(new Date('2026-12-17T00:00:00Z'));
  assert.equal(db.getTp3Recommendation(qr.id).status,'cancelled'); assert.equal(sent.length,before);
  assert.equal(db.getSignal(q.id).status,'won'); // only the manual mark
});

test('Owner private floor states; customer mail and public page leak no strategy', async () => {
  const armed=heldSignal('FLP/PPP'); await svc.handleSignal(armed.id,outside);
  const unarmed=heldSignal('FLQ/QQQ',{tp3Price:101.2}); await svc.handleSignal(unarmed.id,outside);
  const owner=views.ownerPage({signals:[],orders:[],indicatorOrders:[],leads:[],alertSubscribers:[],
    pairStats:[],todayPairStats:{},dailySummary:null,storeHealth:{checks:[]},smtpConfigured:false,
    fiveNineDrafts:[],closingEmails:[],tp3Recommendations:db.listTp3Recommendations(),
    tp3RecommendationEmails:db.listAllTp3RecommendationEmails()});
  assert.match(owner,/TP2 floor:<\/b> armed at TP2 101\.6/);
  assert.match(owner,/not armed \(TP3 at or before TP2; next-cycle fallback only if held\)/);
  assert.match(owner,/TP2 floor:<\/b> reached at 101\.6 \(2026\.12\.17 01:02:03 broker time\)/);
  assert.match(owner,/Same-pair replacement hold/); assert.match(owner,/Auto-release, next cycle at the latest/);
  assert.match(owner,/Emergency release\/send now/);
  const s=db.getSignal(armed.id);
  // No customer TP3 mail exists anymore (2026-12-21), so there is no
  // customer wording left to leak strategy.
  assert.equal(mailReal.sendTp3RecommendationEmail,undefined);
  const pub={...s,pair:'EUR/USD'};
  const page=views.publicPage({prices:[],updatedAt:outside,signals:[pub],summary:{dateLabel:'x',newToday:[],openToday:[pub],resolvedToday:[],buysToday:0,sellsToday:0},winLoss:{won:0,lost:0},newPairsToday:new Set(),unlockedIds:new Set(),priceByPair:{},calendar:{ok:true,events:[]},indicatorAvailability:{}});
  assert.doesNotMatch(page,/TP2 floor|102\.4|101\.6|Same-pair replacement hold|Auto-release, next cycle/);
});

test('combined first TP3+floor, legacy floor, and acknowledgement values stay existing', async () => {
  const s=heldSignal('FLR/RRR');
  const r=await svc.handleSignal(s.id,outside,floorAt(101.6));
  assert.equal(r.status,'ready'); assert.equal(r.release_reason,'tp2_floor');
  assert.equal(svc.acknowledgement(r),'tp3_released');
  assert.equal(await svc.handleSignal(signal('FLS/SSS',{legacy:true}).id,outside,floorAt(1)),null);
  const q=signal('FLT/TTT',{tp3Price:102.4}); order(q);
  const qr=await svc.handleSignal(q.id,new Date('2026-12-16T23:30:00Z'),floorAt(101.5,'2026.12.16 17:30:00'));
  assert.equal(qr.status,'queued'); assert.equal(qr.tp2_floor_reached,1); // never early
});
