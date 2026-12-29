// One demand-only review directory over the established archive tables.
// No new table, credentials, polling or publication authority.
import { canReviewMining, json, readSession } from '../../../lib/auth.js';
import { TEN16_SYSTEM, TEN16_ID64, DEPOSIT_DUPLICATE_METERS } from '../../../lib/mining-navigation.js';
import { onRequestGet as listLegacy } from './mining-reports.js';
import { onRequestGet as listMulti } from './mining-multi-reports.js';

export async function onRequestGet({request,env}){
  const session=await readSession(request,env);
  if(!session)return json({ok:false,error:'login_required'},{status:401});
  if(!canReviewMining(session))return json({ok:false,error:'site_admin_required'},{status:403});
  const headers={Cookie:request.headers.get('Cookie')||''};
  const origin=new URL(request.url).origin;
  const tasks=[
    {source:'legacy',run:()=>listLegacy({request:new Request(origin+'/api/admin/mining-reports?status=pending',{headers}),env})},
    {source:'multi',run:()=>listMulti({request:new Request(origin+'/api/admin/mining-multi-reports',{headers}),env})}
  ];
  const results=await Promise.all(tasks.map(async({source,run})=>{
    try{
      const response=await run(),body=await response.json();
      if(!response.ok||body.ok!==true||!Array.isArray(body.reports))throw new Error('unavailable');
      return {source,available:true,hasMore:body.hasMore===true,reports:body.reports.map(row=>({
        ...row,source,
        ...(source==='legacy'?{systemName:TEN16_SYSTEM,systemAddress:TEN16_ID64}:{}),
      }))};
    }catch{return {source,available:false,hasMore:false,reports:[]};}
  }));
  const reports=results.flatMap(x=>x.reports).sort((a,b)=>
    String(b.submittedAt||'').localeCompare(String(a.submittedAt||''))||String(a.systemName||'').localeCompare(String(b.systemName||''))||b.id-a.id);
  return json({ok:results.some(x=>x.available),complete:results.every(x=>x.available&&!x.hasMore),
    duplicateThresholdMeters:DEPOSIT_DUPLICATE_METERS,reports,
    coverage:results.map(({source,available,hasMore})=>({source,available,hasMore}))},
    {status:results.some(x=>x.available)?200:503,headers:{'Cache-Control':'private, no-store'}});
}
