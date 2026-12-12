// 职责：验证单任务批准边界、预算凭证和中断恢复不会重复调用套餐。
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { test } from 'node:test';
import { runApproved } from '../src/orchestrator/local-single-run.js';

/** 生成仅包含授权范围及已结算凭证的临时测试账本。 */
function fixture() {
  const dir=mkdtempSync(join(tmpdir(),'wb-approval-test-'));
  const repo=join(dir,'target');
  mkdirSync(repo,{mode:0o700});
  const file=join(dir,'approved.json');
  const ledger=join(dir,'execution.json');
  const raw=JSON.stringify({ repo, id:'ONE', baseline:'a'.repeat(40), source:'value.mjs',
    test:'value-test.mjs', goal:'回归夹具', maxCalls:2 });
  writeFileSync(file,raw,{mode:0o600});
  const digest=createHash('sha256').update(raw).digest('hex');
  const id='44444444-4444-4444-4444-444444444444';
  return {dir,file,ledger,digest,id};
}

test('批准文件须仅归本机用户访问',async()=>{
  const f=fixture();
  chmodSync(f.file,0o644);
  await assert.rejects(runApproved(f.file,f.dir),/权限无效/);
});

test('不可替换批准范围后恢复同一运行',async()=>{
  const f=fixture();
  writeFileSync(f.ledger,JSON.stringify({digest:'other',id:f.id,calls:0,receipts:{}}),{mode:0o600});
  await assert.rejects(runApproved(f.file,f.dir),/批准快照已变更/);
});

test('结果未知的已消费调用停在人工卡点，不重复消费',async()=>{
  const f=fixture();
  writeFileSync(f.ledger,JSON.stringify({digest:f.digest,id:f.id,calls:1,receipts:{
    'execute-1':{status:'started'},
  }}),{mode:0o600});
  const expected={runId:f.id,taskId:'ONE',status:'BLOCKED_MANUAL',
    reason:'中断时在途操作结果未知，不自动重跑',calls:1};
  assert.deepEqual(await runApproved(f.file,f.dir),expected);
  assert.deepEqual(await runApproved(f.file,f.dir,true),expected);
});

test('已保存的终态直接重放，不启动 CLI 或依赖仓库',async()=>{
  const f=fixture();
  const result={runId:f.id,taskId:'ONE',status:'READY_TO_MERGE',calls:2,pausedForHuman:true};
  writeFileSync(f.ledger,JSON.stringify({digest:f.digest,id:f.id,calls:2,receipts:{},result}),{mode:0o600});
  assert.deepEqual(await runApproved(f.file,f.dir),result);
});

test('备选审核配置必须使用不同模型家族并绑定批准快照',async()=>{
  const f=fixture();
  const base={repo:join(f.dir,'target'),id:'ONE',baseline:'a'.repeat(40),source:'value.mjs',
    test:'value-test.mjs',goal:'回归夹具',maxCalls:2};
  writeFileSync(f.file,JSON.stringify({...base,models:{coding:'gemini-test',review:'gemini-test'}}));
  await assert.rejects(runApproved(f.file,f.dir),/批准范围无效/);
  const raw=JSON.stringify({...base,models:{coding:'gemini-test',review:'claude-test'}});
  writeFileSync(f.file,raw);
  const digest=createHash('sha256').update(raw).digest('hex');
  const result={runId:f.id,taskId:'ONE',status:'READY_TO_MERGE',calls:2,pausedForHuman:true};
  writeFileSync(f.ledger,JSON.stringify({digest,id:f.id,calls:2,receipts:{},result}),{mode:0o600});
  assert.deepEqual(await runApproved(f.file,f.dir),result);
});


test('遇到另一个执行连接时，在访问仓库或调用模型之前拒绝领取',async()=>{
  const f=fixture();
  const lockFile=join(f.dir,'worker.sqlite');
  writeFileSync(lockFile,'',{mode:0o600});
  const other=new Database(lockFile);
  try {
    other.exec('BEGIN IMMEDIATE');
    await assert.rejects(runApproved(f.file,f.dir),/已有执行中的 worker/);
  } finally { other.close(); }
  const result={runId:f.id,taskId:'ONE',status:'READY_TO_MERGE',calls:2,pausedForHuman:true};
  writeFileSync(f.ledger,JSON.stringify({digest:f.digest,id:f.id,calls:2,receipts:{},result}),{mode:0o600});
  assert.deepEqual(await runApproved(f.file,f.dir),result);
});

test('保留目录不能当作任务 worktree',async()=>{
  for (const id of ['target','Provider']) {
    const f=fixture();
    writeFileSync(f.file,JSON.stringify({repo:join(f.dir,'target'),id,baseline:'a'.repeat(40),
      source:'value.mjs',test:'value-test.mjs',goal:'回归夹具',maxCalls:2}));
    await assert.rejects(runApproved(f.file,f.dir),/批准范围无效/);
  }
});

test('非独立目标 Git 根在真正执行之前被拒绝',async()=>{
  const f=fixture();
  await assert.rejects(runApproved(f.file,f.dir),/独立 Git 仓库根目录/);
});

test('已用光套餐调用上限时，人工续审开关也不重跑',async()=>{
  const f=fixture();
  const result={runId:f.id,taskId:'ONE',status:'BLOCKED_MANUAL',calls:2,pausedForHuman:false};
  writeFileSync(f.ledger,JSON.stringify({digest:f.digest,id:f.id,calls:2,receipts:{
    'execute-1':{status:'done',value:'b'.repeat(40)},'gate-1':{status:'done',value:{ok:true}},
    'review-1':{status:'started',failure:'provider_timeout'},
  },result}),{mode:0o600});
  assert.deepEqual(await runApproved(f.file,f.dir,true),result);
});
