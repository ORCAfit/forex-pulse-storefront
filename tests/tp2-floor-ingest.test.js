'use strict';
const fs=require('fs'); const os=require('os'); const path=require('path');
const crypto=require('crypto'); const net=require('net');
const {spawn,execFileSync}=require('child_process');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'fp-floor-ingest-'));
process.env.DATABASE_PATH=path.join(dir,'test.db');
const test=require('node:test'); const assert=require('node:assert/strict');
const db=require('../src/db');

test('existing DB migration preserves recommendation and adds floor columns',()=>{
  const oldPath=path.join(dir,'old.db');
  const {DatabaseSync}=require('node:sqlite'); const old=new DatabaseSync(oldPath);
  old.exec(`CREATE TABLE signal_tp3_recommendations (
    id INTEGER PRIMARY KEY AUTOINCREMENT, signal_id INTEGER NOT NULL UNIQUE,
    status TEXT NOT NULL, hold_reason TEXT, recheck_at TEXT, released_at TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    INSERT INTO signal_tp3_recommendations VALUES
    (1,7,'held','hold','2026-12-17T22:00:00.000Z',NULL,'2026-12-16T15:00:00.000Z','2026-12-16T15:00:00.000Z');`);
  old.close();
  const out=execFileSync(process.execPath,['-e',
    `const db=require(${JSON.stringify(path.join(__dirname,'..','src','db'))});`+
    `console.log(JSON.stringify({cols:db.db.prepare("PRAGMA table_info(signal_tp3_recommendations)").all().map(c=>c.name),row:db.getTp3Recommendation(1)}))`],
    {env:{...process.env,DATABASE_PATH:oldPath},encoding:'utf8'});
  const {cols,row}=JSON.parse(out);
  for(const c of ['tp2_floor_reached','tp2_floor_price','tp2_floor_time','release_reason']) assert.ok(cols.includes(c),c);
  assert.equal(row.status,'held'); assert.equal(row.recheck_at,'2026-12-17T22:00:00.000Z');
  assert.equal(row.tp2_floor_reached,0);
});

test('ingest: TP3 holds, bogus/partial floor generic 400, valid floor releases once pending',async()=>{
  const ts='2026-12-01T22:00:00.000Z';
  const sig=db.db.prepare(`INSERT INTO signals (pair,direction,entry,take_profit,stop_loss,status,created_at,updated_at,tp1,tp2,tp3_status,timeframe,source)
    VALUES ('EUR/USD','BUY',1.1,1.108,1.095,'open',?,?,1.108,1.116,'waiting','D1','five_nine_entry')`).run(ts,ts);
  const signalId=Number(sig.lastInsertRowid);
  const draftSql=`INSERT INTO five_nine_entry_drafts (client_id,pair,timeframe,direction,rank,opening_price,opening_time,stop_loss,renko_dot,renko_dot_time,tp1,tp2,tp3_status,status,signal_id,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`;
  db.db.prepare(draftSql).run('published-1','EURUSD','D1','BUY','',1.1,'2026.12.01 00:00:00',1.095,'MAIN','2026.12.01 00:00:00',1.108,1.116,'waiting','published',signalId,ts,ts);
  db.db.prepare(draftSql).run('replacement-1','EURUSD','D1','SELL','',1.12,'2026.12.16 00:00:00',1.125,'MAIN','2026.12.16 00:00:00',1.112,1.104,'waiting','draft',null,'2026-12-16T20:00:00.000Z','2026-12-16T20:00:00.000Z');
  db.db.prepare(draftSql).run('discarded-1','AUDUSD','D1','BUY','',0.65,'2026.12.01 00:00:00',0.645,'MAIN','2026.12.01 00:00:00',0.658,0.666,'waiting','discarded',null,ts,ts);
  const o=db.createOrder({signalId,buyerName:'Buyer',buyerEmail:'buyer@example.test',accessToken:'floor-token'});
  db.markOrderPaid(o.id,'pi-test');

  const port=await new Promise((resolve,reject)=>{
    const srv=net.createServer(); srv.once('error',reject);
    srv.listen(0,'127.0.0.1',()=>{const p=srv.address().port; srv.close(()=>resolve(p));});
  });
  const key=crypto.randomBytes(24).toString('hex'); // fake, child env only
  const env={...process.env,PORT:String(port),DATABASE_PATH:process.env.DATABASE_PATH,
    FIVE_NINE_ENTRY_INGEST_KEY:key,BASE_URL:`http://127.0.0.1:${port}`};
  for(const k of Object.keys(env)) if(/^(SMTP|STRIPE|TELEGRAM|DISCORD|ELEVENLABS)_/.test(k)) delete env[k];
  const child=spawn(process.execPath,[path.join(__dirname,'..','server.js')],
    {env,stdio:['ignore','pipe','pipe']});
  let log=''; child.stdout.on('data',d=>log+=d); child.stderr.on('data',d=>log+=d);
  try{
    for(let i=0;;i++){
      try{ if((await fetch(`http://127.0.0.1:${port}/healthz`)).ok) break; }catch(_){}
      if(i>100||child.exitCode!==null) throw new Error('server did not start: '+log);
      await new Promise(r=>setTimeout(r,50));
    }
    const post=async(body)=>{
      const res=await fetch(`http://127.0.0.1:${port}/api/five-nine-entry/records`,{
        method:'POST',headers:{'Content-Type':'application/json','X-Five-Nine-Entry-Key':key},
        body:JSON.stringify(body)});
      return {status:res.status,body:await res.json()};
    };
    const record={client_id:'published-1',pair:'EURUSD',timeframe:'D1',direction:'BUY',rank:'',
      opening_price:1.1,opening_time:'2026.12.01 00:00:00',stop_loss:1.095,renko_dot:'MAIN',
      renko_dot_time:'2026.12.01 00:00:00',tp1:1.108,tp2:1.116,tp3_status:'flipped',
      tp3_price:1.12,tp3_time:'2026.12.16 00:00:00'};
    let r=await post(record);
    assert.equal(r.status,200); assert.deepEqual(r.body,{ok:true,status:'published',site_status:'tp3_held'});
    // Internally consistent, but claimed levels would trigger above the
    // published TP2 and rewrite completed TP3: generic 400, no change.
    r=await post({...record,tp2:1.12,tp3_price:1.125,tp2_floor_reached:true,
      tp2_floor_price:1.118,tp2_floor_time:'2026.12.17 01:02:03'});
    assert.equal(r.status,400); assert.deepEqual(r.body,{ok:false,error:'Invalid record.'});
    assert.equal(db.getSignal(signalId).tp2,1.116); assert.equal(db.getSignal(signalId).tp3_price,1.12);
    assert.equal(db.getTp3RecommendationForSignal(signalId).status,'held');
    r=await post({...record,tp2_floor_reached:true});
    assert.equal(r.status,400); assert.deepEqual(r.body,{ok:false,error:'Invalid record.'});

    const floor={...record,tp2_floor_reached:true,tp2_floor_price:1.116,tp2_floor_time:'2026.12.17 01:02:03'};
    r=await post(floor);
    assert.equal(r.status,200);
    assert.deepEqual(r.body,{ok:true,status:'published',site_status:'tp2_floor_email_pending'}); // no SMTP
    let rec=db.getTp3RecommendationForSignal(signalId);
    assert.equal(rec.status,'ready'); assert.equal(rec.release_reason,'tp2_floor');
    assert.equal(rec.tp2_floor_price,1.116); assert.equal(db.getSignal(signalId).status,'won'); // auto-marked at release
    assert.equal(db.listTp3RecommendationEmails(rec.id).length,1);
    assert.equal(db.listTp3RecommendationEmails(rec.id)[0].status,'pending');
    const attempts=db.listTp3RecommendationEmails(rec.id)[0].attempts;
    r=await post(floor); // Sender retry
    assert.equal(r.body.site_status,'tp2_floor_email_pending');
    rec=db.getTp3RecommendationForSignal(signalId);
    assert.equal(db.listTp3RecommendationEmails(rec.id).length,1);
    assert.equal(db.listTp3RecommendationEmails(rec.id)[0].attempts,attempts);
    r=await post({client_id:'discarded-1',pair:'AUDUSD',timeframe:'D1',direction:'BUY',rank:'',
      opening_price:0.65,opening_time:'2026.12.01 00:00:00',stop_loss:0.645,renko_dot:'MAIN',
      renko_dot_time:'2026.12.01 00:00:00',tp1:0.658,tp2:0.666,tp3_status:'flipped',
      tp3_price:0.67,tp3_time:'2026.12.16 00:00:00',tp2_floor_reached:true,
      tp2_floor_price:0.666,tp2_floor_time:'2026.12.17 01:02:03'});
    // 2026-12-17: discarded = deleted. Startup cleanup removed the row,
    // and this later floor event is acked without resurrecting anything.
    assert.equal(r.status,200); assert.equal(r.body.status,'discarded');
    assert.equal(r.body.site_status,'tp2_floor_received');
    assert.equal(db.getFiveNineDraftByClientId('discarded-1'),null);
    assert.equal(db.db.prepare('SELECT COUNT(*) n FROM signal_tp3_recommendations').get().n,1);
    assert.doesNotMatch(log,/1\.116|tp2_floor/);
  } finally { child.kill(); }
});
