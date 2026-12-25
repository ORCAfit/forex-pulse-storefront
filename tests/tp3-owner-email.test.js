'use strict';
// Private Owner TP3 email: fake example addresses and temp DBs only,
// mocked mail, no real services. No TP3 public Telegram/Discord post.
const fs=require('fs'); const os=require('os'); const path=require('path'); const net=require('net');
const {spawn,execFileSync}=require('child_process');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'fp-tp3-owner-'));
process.env.DATABASE_PATH=path.join(dir,'test.db');
for(const k of Object.keys(process.env)) if(/^(SMTP_|OWNER_EMAIL$)/.test(k)) delete process.env[k];
const test=require('node:test'); const assert=require('node:assert/strict');
const db=require('../src/db'); const mailReal=require('../src/mail'); const views=require('../src/views');
const auth=require('../src/auth');
const {createTp3RecommendationService}=require('../src/tp3-recommendation');
const A='owner-a@example.test', B='owner-b@example.test';
let recipients=[A,B], buyerBehavior={sent:true}, ownerBehavior=()=>({sent:true});
const buyerSent=[], ownerSent=[];
const mail={
  sendTp3RecommendationEmail:async(x)=>{buyerSent.push(x);return buyerBehavior;},
  ownerEmailRecipients:()=>recipients,
  sendTp3RecommendationOwnerEmail:async(x)=>{ownerSent.push(x);return ownerBehavior(x.to);},
};
const svc=createTp3RecommendationService({db,mail});
let seq=0;
function signal(pair,opts={}){
  const ts='2026-12-01T22:00:00.000Z';
  const r=db.db.prepare(`INSERT INTO signals (pair,direction,entry,take_profit,stop_loss,status,created_at,updated_at,tp1,tp2,tp3_status,tp3_price,tp3_time,timeframe,source) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(pair,'BUY',100,100.8,99.5,'open',ts,ts,100.8,101.6,'flipped',opts.tp3Price??101.2,'2026.12.16 00:00:00','D1','five_nine_entry');
  return db.getSignal(r.lastInsertRowid);
}
function order(s,paid=true){seq++;const o=db.createOrder({signalId:s.id,buyerName:'Buyer '+seq,buyerEmail:`b${seq}@example.test`,accessToken:'tok'+seq});if(paid)db.markOrderPaid(o.id,'pi');return db.getOrder(o.id);}
function draft(pair){seq++;const ts='2026-12-16T20:00:00.000Z';
  return db.db.prepare(`INSERT INTO five_nine_entry_drafts (client_id,pair,timeframe,direction,rank,opening_price,opening_time,stop_loss,renko_dot,renko_dot_time,tp1,tp2,tp3_status,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
  .run('c'+seq,pair,'D1','SELL','',100,'2026.12.16 17:00:00',100.5,'MAIN','2026.12.16 00:00:00',99.2,98.4,'waiting','draft',ts,ts);}
function held(pair,opts={}){const s=signal(pair,{tp3Price:102.4,...opts});draft(pair.replace('/',''));return s;}
const outside=new Date('2026-12-16T15:00:00Z'); // Wed 10 AM ET
const ownerRows=(r)=>db.listTp3RecommendationOwnerEmails(r.id);
const bothSent=(r)=>{const rows=ownerRows(r);assert.deepEqual(rows.map(x=>x.recipient),[A,B]);
  assert.deepEqual(rows.map(x=>x.status),['sent','sent']);assert.deepEqual(rows.map(x=>x.attempts),[1,1]);};

test('OWNER_EMAIL comma list: validate, lowercase, dedupe; SMTP_FROM only if absent',()=>{
  assert.deepEqual(mailReal.ownerEmailRecipients(
    {OWNER_EMAIL:` ${A.toUpperCase()}, ${B},${A}, not-an-address, x@y `,SMTP_FROM:'Forex Pulse <from@example.test>'}),[A,B]);
  assert.deepEqual(mailReal.ownerEmailRecipients({SMTP_FROM:'Forex Pulse <From@Example.Test>'}),['from@example.test']);
  assert.deepEqual(mailReal.ownerEmailRecipients({SMTP_FROM:'plain@example.test'}),['plain@example.test']);
  assert.deepEqual(mailReal.ownerEmailRecipients({OWNER_EMAIL:'  ',SMTP_FROM:'Forex Pulse <from@example.test>'}),['from@example.test']);
  // Present but invalid OWNER_EMAIL: no silent fallback, no invented address.
  assert.deepEqual(mailReal.ownerEmailRecipients({OWNER_EMAIL:'nope',SMTP_FROM:'Forex Pulse <from@example.test>'}),[]);
  assert.deepEqual(mailReal.ownerEmailRecipients({SMTP_USER:'provider-username@example.test'}),[]); // never SMTP_USER
  assert.deepEqual(mailReal.ownerEmailRecipients({}),[]);
});

let first;
test('no replacement, no buyers: both Owner recipients once, ack reports the release, retry dedupes',async()=>{
  const s=signal('OWA/AAA'); first=await svc.handleSignal(s.id,outside);
  assert.equal(first.status,'ready'); assert.equal(first.release_reason,'no_replacement'); bothSent(first);
  assert.equal(svc.acknowledgement(first),'tp3_released');
  // TP3 release auto-marks the signal won (2026-12-19 rule).
  assert.equal(db.getSignal(s.id).status,'won');
  assert.equal(db.getSignal(s.id).auto_result,'tp3');
  // No buyer counts ride along anymore (2026-12-21): a release sends
  // no customer email, so there is nothing to count.
  assert.equal(ownerSent.at(-1).buyerCounts,undefined);
  assert.equal(buyerSent.length,0);
  const n=ownerSent.length;
  await svc.handleSignal(s.id,outside); await svc.processDue(new Date('2026-12-20T15:00:00Z'));
  await svc.resendOwnerEmails(first.id,outside);
  assert.equal(ownerSent.length,n); bothSent(first);
});

test('one recipient failing blocks/resends neither the release nor the other recipient; buyers get nothing',async()=>{
  const s=signal('OWB/BBB'); const o1=order(s); order(s); order(s,false);
  ownerBehavior=(to)=>to===B?{sent:false,reason:'send_failed',error:'mock'}:{sent:true};
  const before=buyerSent.length;
  const r=await svc.handleSignal(s.id,outside);
  // Paid buyers exist, yet the release emails none of them (2026-12-21)
  // and creates no buyer email rows; no buyer address reaches the
  // Owner mail either.
  assert.equal(buyerSent.length,before);
  assert.equal(db.listTp3RecommendationEmails(r.id).length,0);
  assert.equal(svc.acknowledgement(r),'tp3_released');
  let rows=ownerRows(r);
  assert.deepEqual(rows.map(x=>[x.recipient,x.status,x.attempts]),[[A,'sent',1],[B,'failed',1]]);
  assert.equal(ownerSent.at(-1).buyerCounts,undefined);
  assert.doesNotMatch(JSON.stringify(ownerSent.at(-1)),new RegExp(o1.buyer_email));
  ownerBehavior=()=>({sent:true});
  await svc.resendOwnerEmails(r.id,outside); // unsent only
  rows=ownerRows(r);
  assert.deepEqual(rows.map(x=>[x.status,x.attempts]),[['sent',1],['sent',2]]);
  const n=ownerSent.length;
  await svc.resendOwnerEmail(rows[0].id,outside); await svc.resendOwnerEmail(rows[1].id,outside);
  assert.equal(ownerSent.length,n); // sent never resent
  assert.equal(db.getSignal(s.id).status,'won'); // auto-marked at release
});

test('release paths: emergency, TP2 floor, queued 7 PM, next cycle — Owner only on release',async()=>{
  let s=held('OWC/CCC'); let r=await svc.handleSignal(s.id,outside);
  assert.equal(r.status,'held'); assert.equal(ownerRows(r).length,0);
  r=await svc.release(r.id,outside);
  assert.equal(r.release_reason,'manual_emergency'); bothSent(r);

  s=held('OWD/DDD'); order(s); r=await svc.handleSignal(s.id,outside);
  assert.equal(r.status,'held'); assert.equal(ownerRows(r).length,0);
  r=await svc.handleSignal(s.id,new Date('2026-12-17T10:00:00Z'),{price:101.6,time:'2026.12.17 01:02:03'});
  assert.equal(r.release_reason,'tp2_floor'); bothSent(r);
  const n=ownerSent.length;
  await svc.handleSignal(s.id,new Date('2026-12-17T10:01:00Z'),{price:101.6,time:'2026.12.17 01:02:03'});
  assert.equal(ownerSent.length,n);

  s=signal('OWE/EEE'); r=await svc.handleSignal(s.id,new Date('2026-12-16T23:30:00Z')); // 6:30 PM ET
  assert.equal(r.status,'queued'); assert.equal(ownerRows(r).length,0);
  await svc.processDue(new Date('2026-12-16T23:59:00Z')); assert.equal(ownerRows(r).length,0);
  await svc.processDue(new Date('2026-12-17T00:00:00Z')); // 7 PM recheck
  r=db.getTp3Recommendation(r.id); assert.equal(r.status,'ready'); bothSent(r);

  s=held('OWF/FFF'); r=await svc.handleSignal(s.id,outside);
  assert.equal(r.status,'held'); assert.equal(ownerRows(r).length,0);
  await svc.processDue(new Date(r.recheck_at));
  r=db.getTp3Recommendation(r.id); assert.equal(r.release_reason,'next_cycle'); bothSent(r);
});

test('held/queued manual-close cancelled before release: no Owner rows, never send',async()=>{
  const h=held('OWG/GGG'); let r=await svc.handleSignal(h.id,outside);
  db.setSignalStatus(h.id,'closed'); svc.cancelForManualClose(h.id,outside);
  const q=signal('OWH/HHH'); const qr=await svc.handleSignal(q.id,new Date('2026-12-16T23:30:00Z'));
  db.setSignalStatus(q.id,'won'); svc.cancelForManualClose(q.id,outside);
  const n=ownerSent.length;
  await svc.processDue(new Date('2026-12-20T15:00:00Z'));
  await svc.resendOwnerEmails(r.id,outside); await svc.resendOwnerEmails(qr.id,outside);
  assert.equal(ownerSent.length,n);
  assert.equal(db.getTp3Recommendation(r.id).status,'cancelled');
  assert.equal(ownerRows(r).length+ownerRows(qr).length,0);
});

test('SMTP absent pending without attempt spam; no recipient pending; real mail not_configured',async()=>{
  ownerBehavior=()=>({sent:false,reason:'not_configured',error:'email not configured'});
  const s=signal('OWI/III'); const r=await svc.handleSignal(s.id,outside);
  assert.deepEqual(ownerRows(r).map(x=>[x.status,x.attempts,x.last_error]),
    [['pending',1,'email not configured'],['pending',1,'email not configured']]);
  const n=ownerSent.length;
  await svc.handleSignal(s.id,outside); await svc.processDue(new Date('2026-12-20T15:00:00Z'));
  assert.equal(ownerSent.length,n); assert.deepEqual(ownerRows(r).map(x=>x.attempts),[1,1]);
  ownerBehavior=()=>({sent:true}); await svc.resendOwnerEmails(r.id,outside);
  assert.deepEqual(ownerRows(r).map(x=>[x.status,x.attempts]),[['sent',2],['sent',2]]);

  recipients=[];
  const s2=signal('OWJ/JJJ'); const r2=await svc.handleSignal(s2.id,outside);
  assert.equal(r2.status,'ready'); assert.equal(ownerRows(r2).length,0);
  recipients=[A,B]; await svc.resendOwnerEmails(r2.id,outside); bothSent(r2); // config later + resend

  // Real sender, no SMTP in env: clean not_configured, nothing contacted.
  assert.deepEqual(await mailReal.sendTp3RecommendationOwnerEmail(
    {to:A,signal:s,recommendation:r}),
    {sent:false,reason:'not_configured',error:'email not configured'});
  try{
    Object.assign(process.env,{SMTP_HOST:'smtp.example.test',SMTP_USER:'user',SMTP_PASS:'fake'});
    assert.equal((await mailReal.sendTp3RecommendationOwnerEmail(
      {to:'invalid',signal:s,recommendation:r})).error,'owner email not configured');
  } finally { for(const k of ['SMTP_HOST','SMTP_USER','SMTP_PASS']) delete process.env[k]; }
});

test('no customer TP3 email exists; Owner html states no customer notification, no counts, no levels or buyer addresses',()=>{
  const s=db.getSignal(first.signal_id);
  assert.equal(mailReal.sendTp3RecommendationEmail,undefined);
  assert.equal(mailReal.tp3RecommendationEmailHtml,undefined);
  const html=mailReal.tp3RecommendationOwnerEmailHtml({signal:s,
    recommendation:{...first,release_reason:'tp2_floor'}});
  assert.match(html,new RegExp(`${s.pair.replace('/','\\/')} \\(signal #${s.id}\\)`));
  assert.match(html,/TP2 floor/);
  assert.match(html,/The release has been recorded\. No customer notification is sent/);
  assert.doesNotMatch(html,/paid buyer emails?:/);
  assert.match(html,/did not close the signal/); assert.match(html,/not posted to the public Telegram or Discord/);
  assert.doesNotMatch(html,/101\.6|101\.2|100\.8|99\.5|@example\.test|BUY|SELL/);
});

test('migration gains empty Owner table; fresh process retry/processDue sends nothing',()=>{
  const oldPath=path.join(dir,'old.db');
  const {DatabaseSync}=require('node:sqlite'); const old=new DatabaseSync(oldPath);
  old.exec(`CREATE TABLE signal_tp3_recommendations (
    id INTEGER PRIMARY KEY AUTOINCREMENT, signal_id INTEGER NOT NULL UNIQUE,
    status TEXT NOT NULL, hold_reason TEXT, recheck_at TEXT, released_at TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    INSERT INTO signal_tp3_recommendations VALUES
    (1,7,'ready',NULL,NULL,'2026-12-16T15:00:00.000Z','2026-12-16T15:00:00.000Z','2026-12-16T15:00:00.000Z');`);
  old.close();
  const out=execFileSync(process.execPath,['-e',
    `const db=require(${JSON.stringify(path.join(__dirname,'..','src','db'))});`+
    `console.log(JSON.stringify({row:db.getTp3Recommendation(1),owner:db.listTp3RecommendationOwnerEmails(1),`+
    `cols:db.db.prepare("PRAGMA table_info(signal_tp3_recommendation_owner_emails)").all().map(c=>c.name)}))`],
    {env:{...process.env,DATABASE_PATH:oldPath},encoding:'utf8'});
  const m=JSON.parse(out);
  assert.equal(m.row.status,'ready'); assert.deepEqual(m.owner,[]);
  for(const c of ['recipient','status','attempts','last_error','sent_at']) assert.ok(m.cols.includes(c),c);

  const script=`(async()=>{const db=require(${JSON.stringify(path.join(__dirname,'..','src','db'))});`+
    `const {createTp3RecommendationService}=require(${JSON.stringify(path.join(__dirname,'..','src','tp3-recommendation'))});`+
    `let calls=0;const svc=createTp3RecommendationService({db,mail:{`+
    `sendTp3RecommendationEmail:async()=>{calls++;return{sent:true}},`+
    `ownerEmailRecipients:()=>[${JSON.stringify(A)},${JSON.stringify(B)}],`+
    `sendTp3RecommendationOwnerEmail:async()=>{calls++;return{sent:true}}}});`+
    `await svc.handleSignal(${first.signal_id},new Date('2026-12-20T15:00:00Z'));`+
    `await svc.processDue(new Date('2026-12-20T15:00:00Z'));`+
    `console.log(JSON.stringify({calls,rows:db.listTp3RecommendationOwnerEmails(${first.id})}))})()`;
  const restarted=JSON.parse(execFileSync(process.execPath,['-e',script],{env:process.env,encoding:'utf8'}));
  assert.equal(restarted.calls,0);
  assert.deepEqual(restarted.rows.map(x=>[x.recipient,x.status,x.attempts]),[[A,'sent',1],[B,'sent',1]]);
});

test('Owner view per-recipient status/resend; no-config pending visible',async()=>{
  recipients=[];
  const s=signal('OWK/KKK'); await svc.handleSignal(s.id,outside); recipients=[A,B];
  const page=views.ownerPage({signals:[],orders:[],indicatorOrders:[],leads:[],alertSubscribers:[],
    pairStats:[],todayPairStats:{},dailySummary:null,storeHealth:{checks:[]},smtpConfigured:false,
    fiveNineDrafts:[],closingEmails:[],tp3Recommendations:db.listTp3Recommendations(),
    tp3RecommendationEmails:db.listAllTp3RecommendationEmails(),
    tp3RecommendationOwnerEmails:db.listAllTp3RecommendationOwnerEmails()});
  assert.match(page,new RegExp(A)); assert.match(page,new RegExp(B));
  assert.match(page,/Owner email \(private, to you only\)/);
  assert.match(page,/Pending — not sent \(owner email not configured\)/);
  assert.match(page,/Resend unsent Owner email/);
  assert.match(page,/never posted to the public Telegram or Discord/);
});

test('resend routes require Owner auth; authed resend stays pending without SMTP',async()=>{
  const dbPath=path.join(dir,'server.db');
  const setup=`const db=require(${JSON.stringify(path.join(__dirname,'..','src','db'))});`+
    `const ts='2026-12-01T22:00:00.000Z';`+
    `const s=db.db.prepare("INSERT INTO signals (pair,direction,entry,take_profit,stop_loss,status,created_at,updated_at) VALUES ('EUR/USD','BUY',1,2,0.5,'open',?,?)").run(ts,ts);`+
    `let r=db.createTp3Recommendation(Number(s.lastInsertRowid),'ready',null,null,new Date(ts));`+
    `r=db.setTp3RecommendationStatus(r.id,'ready',null,null,new Date(ts),'no_replacement');`+
    `const rows=db.syncTp3RecommendationOwnerEmails(r,[${JSON.stringify(A)}],new Date(ts));`+
    `console.log(JSON.stringify({rec:r.id,row:rows[0].id}))`;
  const env0={...process.env,DATABASE_PATH:dbPath};
  const ids=JSON.parse(execFileSync(process.execPath,['-e',setup],{env:env0,encoding:'utf8'}));
  const port=await new Promise((resolve,reject)=>{
    const srv=net.createServer(); srv.once('error',reject);
    srv.listen(0,'127.0.0.1',()=>{const p=srv.address().port;srv.close(()=>resolve(p));});});
  const env={...env0,PORT:String(port),BASE_URL:`http://127.0.0.1:${port}`,
    SESSION_SECRET:'fake-test-secret',OWNER_PASSCODE:'fake-test-passcode'};
  for(const k of Object.keys(env)) if(/^(SMTP|STRIPE|TELEGRAM|DISCORD|ELEVENLABS)_/.test(k)||k==='OWNER_EMAIL') delete env[k];
  const child=spawn(process.execPath,[path.join(__dirname,'..','server.js')],{env,stdio:['ignore','pipe','pipe']});
  let log=''; child.stdout.on('data',d=>log+=d); child.stderr.on('data',d=>log+=d);
  try{
    for(let i=0;;i++){
      try{ if((await fetch(`http://127.0.0.1:${port}/healthz`)).ok) break; }catch(_){}
      if(i>100||child.exitCode!==null) throw new Error('server did not start: '+log);
      await new Promise(r=>setTimeout(r,50));
    }
    const url=`http://127.0.0.1:${port}/owner/tp3-recommendation-owner-emails/${ids.row}/resend`;
    let res=await fetch(url,{method:'POST',redirect:'manual'});
    assert.equal(res.status,302); assert.match(res.headers.get('location'),/\/owner\/login/);
    res=await fetch(`http://127.0.0.1:${port}/owner/tp3-recommendations/${ids.rec}/owner-email/resend`,
      {method:'POST',redirect:'manual'});
    assert.match(res.headers.get('location'),/\/owner\/login/);
    process.env.SESSION_SECRET='fake-test-secret';
    res=await fetch(url,{method:'POST',redirect:'manual',
      headers:{Cookie:`fp_owner=${auth.makeOwnerCookie()}`}});
    assert.equal(res.status,302); assert.doesNotMatch(res.headers.get('location'),/\/owner\/login/);
    const row=JSON.parse(execFileSync(process.execPath,['-e',
      `const db=require(${JSON.stringify(path.join(__dirname,'..','src','db'))});console.log(JSON.stringify(db.getTp3RecommendationOwnerEmail(${ids.row})))`],
      {env:env0,encoding:'utf8'}));
    assert.equal(row.status,'pending'); assert.equal(row.attempts,1);
    assert.equal(row.last_error,'email not configured');
    assert.doesNotMatch(log,new RegExp(A)); // recipient not logged
  } finally { child.kill(); delete process.env.SESSION_SECRET; }
});
