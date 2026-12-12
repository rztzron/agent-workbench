// 职责：隔离演示和实际快照，核对候选绑定与时效后再显示终审结论。
export const statuses=['PENDING','RUNNING','GATE_CHECK','REVIEWING','FAILED','BLOCKED_MANUAL','READY_TO_MERGE','MERGED'] as const;
export type Stage=typeof statuses[number];
export type Binding={runId:string;taskId:string;baselineSha:string;candidateSha:string};
export type Task={taskId:string;title:string;status:Stage;attempt:number;binding?:Binding;reason?:string};
export type Evidence={binding:Binding;checks:'PASS'|'FAIL';review:'PASS'|'REJECT'|'UNKNOWN';at:number;changedFiles:string[]};
export type Inbox={state:'pending'|'invalidated'|'offline'|'empty';checkedAt:number|null};
export type Snapshot={source:'live'|'pilot'|'demo';syncedAt:number;runId:string|null;tasks:Task[];evidence:Evidence[];inbox?:Inbox};
export type Connection='loading'|'open'|'error'|'locked'|'sample';
const sha=/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const id=/^[A-Za-z0-9_-]{1,64}$/;
const freshness=120000;

/** 严格比较四个字段；短 SHA 不能成为审查证据。 */
export function same(a:Binding|undefined,b:Binding|undefined):boolean {
  return Boolean(a&&b&&id.test(a.runId)&&id.test(a.taskId)&&sha.test(a.baselineSha)&&sha.test(a.candidateSha)&&
    a.baselineSha!==a.candidateSha&&a.runId===b.runId&&a.taskId===b.taskId&&
    a.baselineSha===b.baselineSha&&a.candidateSha===b.candidateSha);
}

/** 只在连接与快照都正常时判定证据；不跨任务或复用重复候选凭证。 */
export function proof(s:Snapshot|null,t:Task|undefined,c:Connection,now:number){
  if(!s||!t||!t.binding||t.binding.runId!==s.runId||t.binding.taskId!==t.taskId||
    !(s.source==='pilot'&&c==='open'||s.source==='demo'&&c==='sample')||stale(s,now)||!same(t.binding,t.binding)) return null;
  const matched=s.evidence.filter(e=>e.binding.runId===s.runId&&e.binding.taskId===t.taskId);
  if(matched.length!==1||!same(t.binding,matched[0]?.binding)) return null;
  const e=matched[0]!;
  if(!Number.isFinite(e.at)||e.at<=0||e.at>now+30000||now-e.at>86400000) return null;
  return e;
}

/** 判断同步是否过时，与网络是否能连通独立。 */
export function stale(s:Snapshot,now:number){return !Number.isFinite(s.syncedAt)||s.syncedAt>now+30000||now-s.syncedAt>freshness;}

/** 校验服务器返回的有界只读数据；拒绝任何来自服务器的演示标志。 */
export function parseSnapshot(raw:unknown):Snapshot {
  const x=raw as Snapshot;
  if(!x||(x.source!=='live'&&x.source!=='pilot')) throw Error('不接受服务端演示或未知来源');
  if(!Number.isFinite(x.syncedAt)||
    (x.runId!==null&&(typeof x.runId!=='string'||!id.test(x.runId)))||
    !Array.isArray(x.tasks)||x.tasks.length>64||!Array.isArray(x.evidence)||x.evidence.length>64) throw Error('快照格式不完整');
  if(x.tasks.some(t=>!t||typeof t.taskId!=='string'||!id.test(t.taskId)||typeof t.title!=='string'||
    t.title.length>450||!statuses.includes(t.status)||!Number.isSafeInteger(t.attempt)||t.attempt<0||
    (t.reason!==undefined&&(typeof t.reason!=='string'||t.reason.length>300))||
    (t.binding!==undefined&&!same(t.binding,t.binding)))) throw Error('任务状态不完整');
  if(x.source==='live'&&(x.evidence.length>0||x.tasks.some(t=>t.binding!==undefined))) throw Error('实时快照没有已绑定证据');
  if(x.evidence.some(e=>!e||!same(e.binding,e.binding)||(e.checks!=='PASS'&&e.checks!=='FAIL')||
    !['PASS','REJECT','UNKNOWN'].includes(e.review)||!Number.isFinite(e.at)||!Array.isArray(e.changedFiles)||
    e.changedFiles.length>20||e.changedFiles.some(p=>typeof p!=='string'||p.length>160))) throw Error('证据格式不完整');
  const inbox=x.inbox;
  if(inbox!==undefined&&(!inbox||Object.keys(inbox).sort().join(',')!=='checkedAt,state'||
    !['pending','invalidated','offline','empty'].includes(inbox.state)||
    (inbox.checkedAt!==null&&(!Number.isSafeInteger(inbox.checkedAt)||inbox.checkedAt<=0||inbox.checkedAt>8.64e15))||
    ((inbox.state==='pending'||inbox.state==='invalidated')&&inbox.checkedAt===null)||
    (inbox.state==='empty'&&inbox.checkedAt!==null))) throw Error('收件状态格式无效');
  return x;
}

/** 示例使用专用运行和版本；没有后端时不会走到此处。 */
export function makeDemo(scene:string,now:number):Snapshot|undefined {
  const state:Record<string,Stage>={running:'GATE_CHECK',review:'READY_TO_MERGE',blocked:'BLOCKED_MANUAL',empty:'PENDING'};
  if(!(scene in state)||!Object.hasOwn(state,scene))return;
  const runId='DEMO-RUN-'+scene;
  const taskId='DEMO-'+scene.toUpperCase();
  const binding={runId,taskId,baselineSha:'a'.repeat(40),candidateSha:'b'.repeat(40)};
  return {source:'demo',syncedAt:now,runId,
    tasks:scene==='empty'?[]:[{taskId,title:'演示任务：核对移动工作台的状态与终审证据',status:state[scene]!,attempt:1,
      binding,reason:scene==='blocked'?'自动检查未完成，先查看原因，再到可信工作区处理。':undefined}],
    evidence:scene==='review'?[{binding,checks:'PASS',review:'PASS',at:now,changedFiles:['demo-example.mjs']}]:[]};
}

/** 连接断开或核验过期时不再展示待审批。 */
export function inboxLabel(inbox:Inbox,connection:Connection,now:number) {
  if(connection!=='open'||(inbox.checkedAt!==null&&inbox.checkedAt>now)) return '收件核验不可用';
  if(inbox.state==='invalidated') return '草稿已失效';
  if(inbox.state==='empty') return '尚未收件';
  if(inbox.state==='pending'&&inbox.checkedAt!==null&&now-inbox.checkedAt<=freshness) return '已收件 / 待审批';
  return '收件核验不可用';
}
