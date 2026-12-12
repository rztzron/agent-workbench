// 职责：为只读工作台提供脱敏快照，按运行、任务和完整版本绑定离线试点证据。
import { createHash } from 'node:crypto';
import { closeSync, fstatSync, openSync, readSync, constants } from 'node:fs';

const sha = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const id = /^[A-Za-z0-9_-]{1,64}$/;
const field = /^[-._A-Za-z0-9]{1,100}$/;
const stages = ['PENDING','RUNNING','GATE_CHECK','REVIEWING','FAILED','BLOCKED_MANUAL','READY_TO_MERGE','MERGED'] as const;
type Stage = typeof stages[number];
type Dict = Record<string, unknown>;
export type Binding = {runId:string;taskId:string;baselineSha:string;candidateSha:string};
export type WebEvidence = {binding:Binding;checks:'PASS'|'FAIL';review:'PASS'|'REJECT'|'UNKNOWN';at:number;changedFiles:string[]};
export type WebTask = {taskId:string;title:string;status:Stage;attempt:number;binding?:Binding;reason?:string};
export type WebSnapshot = {source:'live'|'pilot';syncedAt:number;runId:string|null;tasks:WebTask[];evidence:WebEvidence[]};

/** 只把 JSON 对象视为可读取的结构。 */
function obj(x:unknown):Dict | undefined {
  return x!==null&&typeof x==='object'&&!Array.isArray(x)?x as Dict:undefined;
}

/** 获取受限的规范标识；不回传原始模型输出。 */
function str(x:unknown, pattern:RegExp):string|undefined {
  return typeof x==='string'&&pattern.test(x)?x:undefined;
}

/** 普通运行状态不推导测试、审核结果或候选版本。 */
export function liveSnapshot(input:unknown, now=Date.now()):WebSnapshot {
  const s=obj(input);
  const runId=str(s?.runId,id)??null;
  const tasks:WebTask[]=[];
  if(runId&&Array.isArray(s?.tasks)) for(const raw of s.tasks.slice(0,64)){
    const t=obj(raw), taskId=str(t?.taskId,id);
    if(!taskId||typeof t?.status!=='string'||!stages.includes(t.status as Stage)) continue;
    tasks.push({taskId,title:taskId,status:t.status as Stage,
      attempt:typeof t.attempt==='number'&&Number.isSafeInteger(t.attempt)&&t.attempt>=0?t.attempt:0});
  }
  return {source:'live',syncedAt:now,runId,tasks,evidence:[]};
}

/** 将本机已批准的只读凭证投影为独立试点快照；绝不接受来自网络的文件路径。 */
export function pilotSnapshot(input:unknown, approvedRaw:string, now=Date.now()):WebSnapshot {
  const j=obj(input), approved=obj(JSON.parse(approvedRaw) as unknown);
  const out:WebSnapshot={source:'pilot',syncedAt:now,runId:null,tasks:[],evidence:[]};
  if(!j||!approved||j.digest!==createHash('sha256').update(approvedRaw).digest('hex')) return out;
  const runId=str(j.id,id), taskId=str(approved.id,id), baselineSha=str(approved.baseline,sha);
  const result=obj(j.result), receipts=obj(j.receipts);
  const attempt=result?.attempt;
  if(!runId||!taskId||!baselineSha||!result||!receipts||result.runId!==runId||result.taskId!==taskId||
      typeof attempt!=='number'||!Number.isSafeInteger(attempt)||attempt<0||attempt>10||
      typeof result.status!=='string'||!stages.includes(result.status as Stage)) return out;
  out.runId=runId;
  const task:WebTask={taskId,title:taskId,status:result.status as Stage,attempt};
  if(task.status==='BLOCKED_MANUAL') task.reason='试点执行受阻，需核对本机阶段记录。';
  out.tasks.push(task);
  const exe=obj(receipts['execute-'+attempt]);
  const gate=obj(receipts['gate-'+attempt]);
  // 只有第一次审查支持人工恢复；旧凭证保留，但不能代替重审结论。
  const review=obj(receipts['review-'+attempt+(attempt===1&&receipts['review-1-resume']?'-resume':'')]);
  const candidateSha=str(result.candidateSha,sha);
  if(!candidateSha||candidateSha===baselineSha||exe?.status!=='done'||exe.value!==candidateSha) return out;
  const binding={runId,taskId,baselineSha,candidateSha};
  task.binding=binding;
  const check=obj(gate?.value), verdict=obj(review?.value);
  /** 只接受对同一候选的持久化结论。 */
  const same=(v:Dict|undefined)=>v?.baselineSha===baselineSha&&v.candidateSha===candidateSha;
  if(gate?.status!=='done'||!same(check)||typeof check?.ok!=='boolean') return out;
  const passedReview=check.ok===true&&review?.status==='done'&&same(verdict)&&
    (verdict?.verdict==='PASS'||verdict?.verdict==='REJECT');
  // 以持久化阶段时间为准；mtime、HTTP 刷新或观察时刻均不能延长证据寿命。
  const times=[exe?.completedAt,gate.completedAt,...(passedReview?[review?.completedAt]:[])];
  if(!times.every(x=>typeof x==='number'&&Number.isFinite(x)&&x>0&&x<=now+30000)){
    task.reason='旧试点缺少证据产生时间，不能确认。';
    return out;
  }
  const validTimes=times as number[];
  if(validTimes.some((n,i)=>i>0&&n<validTimes[i-1]!)){
    task.reason='证据时间顺序冲突，不能确认。';
    return out;
  }
  const evidenceAt=Math.min(...validTimes);
  const src=str(approved.source,field);
  out.evidence.push({binding,checks:check.ok?'PASS':'FAIL',
    review:passedReview?verdict!.verdict as 'PASS'|'REJECT':'UNKNOWN',at:evidenceAt,changedFiles:src?[src]:[]});
  return out;
}

/** 从普通文件有界读取；拒绝链接、设备和超过大小上限的输入。 */
function normalText(path:string):string {
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const st=fstatSync(fd);
    if(!st.isFile()||st.size>128*1024) throw new Error('凭证文件无效');
    const buf=Buffer.alloc(st.size);
    let n=0;
    while(n<buf.length){const count=readSync(fd,buf,n,buf.length-n,null);if(!count) throw new Error('凭证文件变更'); n+=count;}
    const end=fstatSync(fd);
    if(end.size!==st.size||end.mtimeMs!==st.mtimeMs) throw new Error('凭证文件变更');
    return new TextDecoder('utf-8',{fatal:true}).decode(buf);
  } finally {closeSync(fd);}
}

/** 可选的固定本机配置；误配返回 HTTP 503，不产生演示数据。 */
export function pilotReader(receipt:string,approval:string) {
  return () => {
    if(!receipt.startsWith('/')||!approval.startsWith('/')) throw new Error('凭证路径必须为绝对路径');
    return pilotSnapshot(JSON.parse(normalText(receipt)),normalText(approval));
  };
}
