// 职责：回归真实试点凭证绑定、Web 状态隔离与私有收件离线导入。
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { createLocalServer } from '../../../apps/server/src/server.js';
import type { WebSnapshot } from '../../../apps/server/src/routes/status-read.js';
import { liveSnapshot,pilotSnapshot } from '../../../apps/server/src/routes/status-read.js';
import { makeDemo,parseSnapshot,proof } from '../../../apps/web/src/status.js';
import { InboxDraftIndex,inboxDigest } from '../src/orchestrator/inbox-draft-pilot.js';

/** 构造相互独立的两组候选，不引用真实试点资产。 */
function fixture(name:string,c:string,now=Date.now()){
  const baselineSha='0'.repeat(40),candidateSha=c.repeat(40);
  const runId='run-'+name,taskId='task-'+name;
  const approval=JSON.stringify({id:taskId,baseline:baselineSha,source:name+'.mjs'});
  const binding={baselineSha,candidateSha};
  const journal={digest:createHash('sha256').update(approval).digest('hex'),id:runId,
    result:{runId,taskId,status:'READY_TO_MERGE',attempt:1,candidateSha},
    receipts:{'execute-1':{status:'done',value:candidateSha,completedAt:now-2000},
      'gate-1':{status:'done',value:{...binding,ok:true},completedAt:now-1000},
      'review-1':{status:'done',value:{...binding,verdict:'PASS'},completedAt:now}}};
  return {journal,approval};
}

test('只有同运行同任务同完整版本的已完成检查与审查才可显示通过',()=>{
  const now=1760000000000,a=fixture('alpha','a',now),b=fixture('bravo','b',now);
  const A=pilotSnapshot(a.journal,a.approval,now), B=pilotSnapshot(b.journal,b.approval,now);
  assert.equal(proof(A,A.tasks[0],'open',now)?.review,'PASS');
  assert.equal(proof({...B,evidence:A.evidence},B.tasks[0],'open',now),null);
  assert.equal(proof({...A,evidence:[...A.evidence,...A.evidence]},A.tasks[0],'open',now),null);
  const conflict={...A.evidence[0]!,binding:{...A.evidence[0]!.binding,candidateSha:'f'.repeat(40)}};
  assert.equal(proof({...A,evidence:[...A.evidence,conflict]},A.tasks[0],'open',now),null);
  assert.equal(proof(A,A.tasks[0],'error',now),null);
  assert.equal(proof({...A,syncedAt:now-121000},A.tasks[0],'open',now),null);
  assert.equal(proof({...A,evidence:A.evidence.map(e=>({...e,at:now-86400001}))},A.tasks[0],'open',now),null);
  const wrongGate={...b.journal,receipts:{...b.journal.receipts,'gate-1':a.journal.receipts['gate-1']}};
  assert.deepEqual(pilotSnapshot(wrongGate,b.approval,now).evidence,[]);
  const wrongReviewer={...b.journal,receipts:{...b.journal.receipts,'review-1':a.journal.receipts['review-1']}};
  assert.equal(pilotSnapshot(wrongReviewer,b.approval,now).evidence[0]?.review,'UNKNOWN');
  assert.deepEqual(pilotSnapshot(a.journal,b.approval,now).tasks,[]);
  assert.deepEqual(pilotSnapshot({...a.journal,result:{...a.journal.result,runId:'other'}},a.approval,now).tasks,[]);
});

test('旧凭证缺时间不能确认，重新请求也不会替旧凭证续期',()=>{
  const now=1760000000000,a=fixture('legacy','d',now);
  const j={...a.journal,receipts:{...a.journal.receipts,
    'review-1':{...a.journal.receipts['review-1'],completedAt:undefined}}};
  const legacy=pilotSnapshot(j,a.approval,now);
  assert.match(legacy.tasks[0]?.reason??'',/缺少证据产生时间/);
  assert.deepEqual(legacy.evidence,[]);
  const expired=pilotSnapshot(a.journal,a.approval,now+86400001);
  assert.equal(proof(expired,expired.tasks[0],'open',now+86400001),null);
  const mismatch={...a.journal,receipts:{...a.journal.receipts,
    'gate-1':{...a.journal.receipts['gate-1'],completedAt:now-2500}}};
  assert.deepEqual(pilotSnapshot(mismatch,a.approval,now).evidence,[]);
});

test('实时基础快照不会合成证据，服务器响应也不能自称演示',()=>{
  assert.deepEqual(liveSnapshot({runId:'some',tasks:[{taskId:'TASK',status:'READY_TO_MERGE'}]}).evidence,[]);
  const now=1760000000000,demo=makeDemo('review',now)!;
  assert.throws(()=>parseSnapshot(demo),/服务端演示或未知来源/);
  assert.throws(()=>parseSnapshot({...demo,source:'live'}),/没有已绑定证据/);
  assert.equal(proof(demo,demo.tasks[0],'open',now),null);
  assert.equal(proof(demo,demo.tasks[0],'sample',now)?.review,'PASS');
});

test('收件与待审批分开，重复收件不建第二张且不得查询正文或执行状态',()=>{
  const payload=JSON.stringify({project:'agent-workbench',request:'离线需求',acceptance:['验证一次']});
  const row={repositoryId:8,ownerId:4,issueId:7,number:1,payload,digest:inboxDigest(payload),open:true};
  const db=new InboxDraftIndex(8,4);
  assert.equal(db.status('8:7'),null);
  const accepted=db.accept(row,row);
  assert.deepEqual(accepted,db.accept(row,row));
  assert.deepEqual(db.status('8:7'),accepted);
  assert.equal(accepted?.state,'待审批');
  assert.equal(Object.hasOwn(accepted??{},'request'),false);
  assert.equal(db.accept(row,{...row,open:false}),null);
  assert.equal(db.accept(row,{...row,ownerId:99}),null);
  assert.equal(db.accept(row,{...row,issueId:8}),null);
  const revised=payload.replace('离线需求','变更');
  assert.equal(db.accept(row,{...row,payload:revised,digest:inboxDigest(revised)}),null);
  const bad={...row,payload:'{',digest:inboxDigest('{')};
  assert.equal(db.accept(bad,bad),null);
});


test('不用 Vite 代理，直接从真实状态端点拒绝 demo、带证据的 live 和带候选的 live',async()=>{
  const token='offline-http-test-token-8234567890';
  const at=1760000000000;
  const sample=makeDemo('review',at)!;
  let payload:unknown=sample;
  const server=createLocalServer(0,token,undefined,undefined,()=>payload as WebSnapshot);
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  try{
    const port=(server.address() as {port:number}).port;
    const url='http://127.0.0.1:'+port+'/workbench/v1/status';
    const headers={Authorization:'Bearer '+token};
    assert.equal((await fetch(url)).status,401);
    const demo=await fetch(url,{headers});
    assert.equal(demo.status,503);
    assert.deepEqual(await demo.json(),{error:'服务状态来源无效'});
    payload={...sample,source:'live',tasks:[]};
    const evidence=await fetch(url,{headers});
    assert.equal(evidence.status,503);
    assert.deepEqual(await evidence.json(),{error:'实时快照没有已绑定证据'});
    payload={...sample,source:'live',evidence:[]};
    const binding=await fetch(url,{headers});
    assert.equal(binding.status,503);
    assert.deepEqual(await binding.json(),{error:'实时快照没有已绑定证据'});
    payload=liveSnapshot({runId:'live-ok',tasks:[]},at);
    assert.equal((await fetch(url,{headers})).status,200);
  } finally{await new Promise<void>(done=>server.close(()=>done()));}
});
