import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createSession } from '../lib/auth.js';
import { DEPOSIT_DUPLICATE_METERS, TEN16_ID64, TEN16_SYSTEM } from '../lib/mining-navigation.js';
import { onRequestPost as report } from '../functions/api/hud/mining-report.js';
import { onRequestGet as list } from '../functions/api/admin/mining-review.js';
import { onRequestPost as legacyReview } from '../functions/api/admin/mining-reports/[id]/duplicate.js';
import { onRequestPost as multiReview } from '../functions/api/admin/mining-multi-reports.js';
import { onRequestGet as deposits } from '../functions/api/mining.js';

function fixture(t){
  const db=new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE mining_sites(id INTEGER PRIMARY KEY AUTOINCREMENT, commodity TEXT NOT NULL, body TEXT NOT NULL,body_type TEXT NOT NULL,
      signal INTEGER NOT NULL, latitude REAL,longitude REAL, rigs INTEGER,preferred INTEGER,notes TEXT,source TEXT,created_at TEXT,updated_at TEXT);
    CREATE TABLE mining_reports(id INTEGER PRIMARY KEY AUTOINCREMENT,report_type TEXT,target_site_id INTEGER,commodity TEXT,body TEXT,
      body_type TEXT,signal INTEGER,latitude REAL,longitude REAL,rigs INTEGER,preferred INTEGER,notes TEXT,submitted_by TEXT,status TEXT,
      submitted_at TEXT DEFAULT CURRENT_TIMESTAMP,reviewed_at TEXT,review_notes TEXT);
  `);
  let failContext=false;
  const env={SESSION_SECRET:'synthetic-review-fixture',DB:{
    prepare(sql){return {args:[],bind(...args){this.args=args;return this},
      async run(){if(failContext&&sql.includes('INSERT INTO mining_site_context(site_id'))throw Error('synthetic context failure');
        const r=db.prepare(sql).run(...this.args);return {meta:{changes:r.changes,last_row_id:r.lastInsertRowid}};},
      async first(){return db.prepare(sql).get(...this.args)||null;},async all(){return {results:db.prepare(sql).all(...this.args)};}
    };},async batch(statements){db.exec('BEGIN');try{const out=[];for(const s of statements)out.push(await s.run());db.exec('COMMIT');return out;}
      catch(e){db.exec('ROLLBACK');throw e;}}}};
  t.after(()=>db.close());
  return {db,env,failContext(v){failContext=v;}};
}
const base={signal:10,latitude:0,longitude:0,planetRadius:1000000,commodity:'Gold',rigs:5,notes:'Synthetic location'};
const legacy={...base,system:TEN16_SYSTEM,systemAddress:TEN16_ID64,body:'7b',bodyType:'moon'};
const multi={...base,system:'Fixture Other',systemAddress:'12345678901234567',body:'Fixture Other 7 b',bodyType:'moon'};
const offset=meters=>meters/base.planetRadius*180/Math.PI;
const url='https://archive.test';
async function submit(env,body){const r=await report({env,request:new Request(url+'/api/hud/mining-report',{
  method:'POST',headers:{Authorization:'Bearer inert-fixture','Content-Type':'application/json'},body:JSON.stringify(body)})});return {code:r.status,...await r.json()};}
async function session(env,role='site_admin'){
  const token=await createSession(env,{id:'synthetic-admin',username:'Synthetic'}, {access:role,membershipVerified:true});
  return {Cookie:'ten16_session='+token,'Content-Type':'application/json'};
}
async function queue(env,headers){const r=await list({env,request:new Request(url+'/api/admin/mining-review',{headers})});return {code:r.status,...await r.json()};}
async function decide(env,headers,source,id,action){
  const legacyChoice=({'keep-existing':'existing','keep-new':'new','keep-both':'distinct'})[action];
  const request=new Request(url+'/api/admin/mining-review',{method:'POST',headers,body:JSON.stringify(source==='legacy'?{choice:legacyChoice}:{reportId:id,action})});
  const r=source==='legacy'?await legacyReview({env,request,params:{id}}):await multiReview({env,request});
  return {code:r.status,...await r.json()};
}
async function publicRows(env,systemAddress){return (await deposits({env,request:new Request(url+'/api/mining?systemAddress='+systemAddress)})).json();}

test('one archive rule: 300 m inclusive across both storage paths; dates, identities and old reports remain separate',async t=>{
  const {db,env}=fixture(t);
  t.mock.method(globalThis,'fetch',async()=>Response.json({ok:true,access:'site_admin',commander:'Synthetic reporter'}));
  assert.equal(DEPOSIT_DUPLICATE_METERS,300);
  for(const view of [legacy,multi]){
    assert.ok((await submit(env,view)).ok);
    const inside=await submit(env,{...view,latitude:offset(299)});
    assert.equal(inside.status,'duplicate_review',JSON.stringify(inside));
    const outside=await submit(env,{...view,latitude:offset(301)});
    assert.ok(['added','approved'].includes(outside.status),JSON.stringify(outside));
    const boundary=await submit(env,{...view,signal:11});
    assert.ok(boundary.ok);
    assert.equal((await submit(env,{...view,signal:11,latitude:offset(300)})).status,'duplicate_review');
    const diff=await submit(env,{...view,commodity:'Silver',latitude:offset(10)});
    assert.ok(['added','approved'].includes(diff.status));
  }
  // Longitude wrap and polar proximity must not be lost by the legacy SQL prefilter.
  for(const [name,point] of [['antimeridian',{latitude:0,longitude:179.999}],['pole',{latitude:89.999,longitude:0}]]){
    const original={...legacy,...point,commodity:name};
    assert.ok((await submit(env,original)).ok);
    const incoming={...original,longitude:name==='pole'?179.5:-179.999};
    assert.equal((await submit(env,incoming)).status,'duplicate_review');
  }
  const headers=await session(env);
  const results=await queue(env,headers);
  assert.equal(results.code,200);
  assert.equal(results.complete,true);
  assert.equal(results.duplicateThresholdMeters,300);
  assert.deepEqual(new Set(results.reports.map(r=>r.systemAddress)),new Set([TEN16_ID64,multi.systemAddress]));
  assert.ok(results.reports.filter(r=>r.source==='multi').every(r=>r.duplicateExisting&&r.duplicateDistanceMeters>0));
  assert.equal((await queue(env,{})).code,401);
  assert.equal((await queue(env,await session(env,'member'))).code,403);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM mining_sites').get().n,6);
});

test('keep both imports distinct legacy and multisystem deposits transactionally; no authentication bypass or repeat',async t=>{
  const {db,env,failContext}=fixture(t);
  t.mock.method(globalThis,'fetch',async()=>Response.json({ok:true,access:'site_admin',commander:'Synthetic reporter'}));
  const headers=await session(env);
  const member=await session(env,'member');
  const one=await submit(env,legacy),two=await submit(env,multi);
  const a=await submit(env,{...legacy,latitude:offset(100),rigs:3});
  const b=await submit(env,{...multi,latitude:offset(120),rigs:4});
  assert.equal(a.status,'duplicate_review');assert.equal(b.status,'duplicate_review');
  assert.equal((await publicRows(env,TEN16_ID64)).length,1);
  assert.equal((await publicRows(env,multi.systemAddress)).length,1);
  assert.equal((await decide(env,member,'legacy',a.reportId,'keep-both')).code,403);
  assert.equal((await decide(env,member,'multi',b.reportId,'keep-both')).code,403);
  // Simulated failure during the distinct transaction rolls back the new site.
  failContext(true);
  const failed=await decide(env,headers,'legacy',a.reportId,'keep-both');
  assert.equal(failed.code,500);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM mining_sites').get().n,1);
  assert.equal(db.prepare('SELECT status FROM mining_reports WHERE id=?').get(a.reportId).status,'pending');
  failContext(false);
  const approvedA=await decide(env,headers,'legacy',a.reportId,'keep-both');
  assert.equal(approvedA.code,200,JSON.stringify(approvedA));
  assert.notEqual(approvedA.newSiteId,one.site.id);
  const approvedB=await decide(env,headers,'multi',b.reportId,'keep-both');
  assert.equal(approvedB.code,200,JSON.stringify(approvedB));
  const originalA=db.prepare('SELECT * FROM mining_sites WHERE id=?').get(one.site.id);
  const originalB=db.prepare('SELECT * FROM mining_multi_sites WHERE id=?').get(two.site.id-2000000000);
  assert.equal(originalA.latitude,0);assert.equal(originalA.rigs,5);
  assert.equal(originalB.latitude,0);assert.equal(originalB.rigs,5);assert.equal(originalB.status,'approved');
  assert.equal(db.prepare('SELECT system_address FROM mining_site_context WHERE site_id=?').get(approvedA.newSiteId).system_address,TEN16_ID64);
  assert.equal((await publicRows(env,TEN16_ID64)).length,2);
  assert.equal((await publicRows(env,multi.systemAddress)).length,2);
  assert.equal((await decide(env,headers,'legacy',a.reportId,'keep-both')).code,409);
  assert.equal((await decide(env,headers,'multi',b.reportId,'keep-both')).code,409);
  assert.equal((await queue(env,headers)).reports.length,0);
  const exact=await submit(env,legacy);
  assert.equal(exact.status,'duplicate_review');
  assert.equal((await decide(env,headers,'legacy',exact.reportId,'keep-both')).code,409);
});
