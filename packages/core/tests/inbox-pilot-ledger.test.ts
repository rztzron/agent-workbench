// 职责：验证隔离账本在重启、重复、编辑、关闭及失联时的只读状态。
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { InboxPilotLedger, inboxStatusReader } from '../src/orchestrator/inbox-pilot-ledger.js';
import { inboxDigest } from '../src/orchestrator/inbox-draft-pilot.js';

const scope={repositoryId:101,ownerId:102,issueId:103,number:3};
const at=Date.now();
/** 生成字节级可验证的假回执。 */
function receipt(request='私有标记，不可返回') {
  const payload=JSON.stringify({acceptance:['测试'],project:'agent-workbench',request});
  return {...scope,open:true,payload,digest:inboxDigest(payload)};
}

/** 每个测试使用独立数据库并释放目录。 */
function fixture(t:TestContext) {
  const home=mkdtempSync(join(tmpdir(),'wb-inbox-ledger-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  return join(home,'pilot.db');
}

test('收件复用同一行，重启后仅读取脱敏时间与阶段',t=>{
  const path=fixture(t); const row=receipt();
  let db=new InboxPilotLedger(path,scope);
  assert.deepEqual(db.observe(row,{checkedAt:at,current:row},at),{state:'pending',checkedAt:at});
  db.close();
  db=new InboxPilotLedger(path,scope);
  db.observe(row,{checkedAt:at+1,current:row},at+1);
  db.close();
  const audit=new Database(path,{readonly:true});
  assert.deepEqual(audit.prepare('SELECT count(*) AS n FROM wb05_inbox_pilot').get(),{n:1});
  audit.close();
  const reader=new InboxPilotLedger(path,scope,true);
  assert.deepEqual(reader.status(at+2),{state:'pending',checkedAt:at+1});
  assert.deepEqual(reader.status(at+121000),{state:'offline',checkedAt:at+1});
  assert.throws(()=>reader.observe(row,{checkedAt:at+2,current:row},at+2));
  reader.close();
});

test('编辑或关单永久作废；断线和乱序不会恢复',t=>{
  const path=fixture(t); const r=receipt();
  const db=new InboxPilotLedger(path,scope); t.after(()=>db.close());
  assert.equal(db.observe(r,{checkedAt:at,current:r},at).state,'pending');
  assert.equal(db.observe(r,{checkedAt:at+1,current:null},at+1).state,'offline');
  assert.equal(db.observe(r,{checkedAt:at,current:r},at+1).state,'offline');
  assert.equal(db.observe(r,{checkedAt:at+2,current:receipt('编辑')},at+2).state,'invalidated');
  assert.equal(db.observe(r,{checkedAt:at+3,current:r},at+3).state,'invalidated');
});

test('身份、摘要和未来时间不被信任；相同时间的关单比待审批优先',t=>{
  const path=fixture(t); const r=receipt();
  const db=new InboxPilotLedger(path,scope); t.after(()=>db.close());
  assert.throws(()=>db.observe({...r,digest:r.digest.slice(0,16)},{checkedAt:at,current:r},at));
  assert.throws(()=>db.observe({...r,number:9},{checkedAt:at,current:r},at));
  assert.throws(()=>db.observe(r,{checkedAt:at+1,current:r},at));
  assert.equal(db.observe(r,{checkedAt:at,current:{...r,ownerId:999}},at).state,'offline');
  assert.equal(db.observe(r,{checkedAt:at+1,current:r},at+1).state,'pending');
  assert.equal(db.observe(r,{checkedAt:at+1,current:{...r,open:false}},at+1).state,'invalidated');
  assert.equal(db.observe(r,{checkedAt:at+1,current:r},at+1).state,'invalidated');
  assert.throws(()=>inboxStatusReader(path,{...scope,number:4})());
});

test('晚收到的有效关单证据不能被最近一次打开覆盖',t=>{
  const path=fixture(t); const r=receipt();
  const db=new InboxPilotLedger(path,scope); t.after(()=>db.close());
  db.observe(r,{checkedAt:at+2,current:r},at+2);
  assert.deepEqual(db.observe(r,{checkedAt:at+1,current:{...r,open:false}},at+3),
    {state:'invalidated',checkedAt:at+2});
});

test('时钟回拨时拒绝写入；校准重试后保留有效的关单证据',t=>{
  const path=fixture(t); const r=receipt();
  const db=new InboxPilotLedger(path,scope); t.after(()=>db.close());
  const close={checkedAt:at+5,current:{...r,open:false}};
  db.observe(r,{checkedAt:at+10,current:r},at+10);
  assert.throws(()=>db.observe(r,close,at+5),/时钟早于账本/);
  assert.deepEqual(db.status(at+10),{state:'pending',checkedAt:at+10});
  assert.deepEqual(db.observe(r,close,at+10),{state:'invalidated',checkedAt:at+10});
  assert.deepEqual(db.observe(r,{checkedAt:at+11,current:r},at+11),
    {state:'invalidated',checkedAt:at+11});
});
