// 职责：呈现手机优先的只读工作台，只读取快照或显式演示数据。
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { makeDemo, inboxLabel, parseSnapshot, proof, stale, type Connection, type Snapshot, type Stage } from './status';
import './style.css';

const phrase:Record<Stage,[string,string,string]>={
  PENDING:['等审批','现在无需操作','先在可信工作台审批。'], RUNNING:['编码中','现在无需操作','稍后刷新查看进度。'],
  GATE_CHECK:['自动检查中','现在无需操作','检查还没出结论，稍后刷新。'],
  REVIEWING:['独立审查中','现在无需操作','等待该候选的审查凭证。'],
  FAILED:['检查或审查失败','需要你查看','先看失败原因，不进入终审。'],
  BLOCKED_MANUAL:['运行受阻','需要你查看','先核对阻塞原因，再到可信工作区处理。'],
  READY_TO_MERGE:['待终审','需要你查看','查看同一候选的证据；本页不合并。'],
  MERGED:['已合入记录','现在无需操作','这里仅展示历史记录。'],
};
const labels={demo:'演示数据',pilot:'离线试点（真实凭证）',live:'实时快照'};
const dateFmt=new Intl.DateTimeFormat('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',timeZoneName:'short'});

/** 读取有鉴权的本地状态；令牌只留在 React 内存，终审导航不发请求。 */
function App(){
  const [demo]=useState(()=>makeDemo(new URLSearchParams(location.search).get('demo')??'',Date.now())??null);
  const [snap,setSnap]=useState<Snapshot|null>(demo);
  const [conn,setConn]=useState<Connection>(demo?'sample':'loading');
  const [token,setToken]=useState('');
  const [entered,setEntered]=useState('');
  const [tab,setTab]=useState<'task'|'review'>('task');
  const [now,setNow]=useState(Date.now);
  const inflight=useRef<AbortController|null>(null);

  /** 单次 HTTP 响应完成即已同步，失败才断线；移除旧并发响应。 */
  async function refresh(auth=token){
    if(demo)return;
    inflight.current?.abort();
    const controller=new AbortController(); inflight.current=controller;
    const deadline=window.setTimeout(()=>controller.abort(),4750);
    try{
      const res=await fetch('/api/status',{method:'GET',cache:'no-store',signal:controller.signal,
        credentials:'omit',headers:auth?{Authorization:'Bearer '+auth}:{}});
      if(inflight.current!==controller)return;
      if(res.status===401){setConn('locked');return;}
      if(!res.ok)throw Error('状态暂不可读');
      const data=parseSnapshot(await res.json());
      if(inflight.current!==controller)return;
      setSnap(data);setNow(Date.now());setConn('open');
    }catch{if(inflight.current===controller)setConn('error');}
    finally{window.clearTimeout(deadline);}
  }
  useEffect(()=>{
    void refresh();
    const clock=setInterval(()=>setNow(Date.now()),1000);
    return ()=>{clearInterval(clock);const pending=inflight.current;inflight.current=null;pending?.abort();};
    // 初次拉取由用户进入页面触发；后续只有明确刷新，不后台轮询网络。
  },[]);
  /** 用户显式提交本机只读令牌，不记录表单历史。 */
  function unlock(e:FormEvent){
    e.preventDefault();const value=entered.trim();if(!value)return;
    setToken(value);setEntered('');void refresh(value);
  }

  const task=snap?.tasks[0], expired=snap&&!demo&&stale(snap,now);
  const e=proof(snap,task,conn,now);
  const meets=task?.status==='READY_TO_MERGE'&&e?.checks==='PASS'&&e.review==='PASS';
  const isReviewable=Boolean(task);
  const copy=task?phrase[task.status]:null;
  const health=demo?'本地演示，不连接服务':conn==='loading'?'正在读取':conn==='locked'?'需要本地令牌':
    conn==='error'?'连接中断':expired?'快照已过期':'本次同步成功';
  const last=snap&&!demo?dateFmt.format(new Date(snap.syncedAt)):'未同步';
  const action=conn==='error'?'恢复连接后点刷新；当前不能确认。':expired?'请刷新后再核对当前版本。':
    conn==='locked'?'验证本地令牌后再核对。':
    conn==='loading'?'正在等待后端快照。':
    task?.status==='READY_TO_MERGE'&&!meets?'服务标记待终审，但同版本证据不足，不能确认。':copy?.[2]??'暂无任务。可手动刷新查看。';
  const steps=[['编码',task?.status==='RUNNING'?'进行中':task?.binding?'候选已登记':'未验证'],
    ['自动检查',e?.checks==='PASS'?'通过':e?.checks==='FAIL'?'未通过':task?.status==='GATE_CHECK'?'进行中':'未验证'],
    ['独立审查',e?.review==='PASS'?'通过':e?.review==='REJECT'?'未通过':task?.status==='REVIEWING'?'进行中':'未验证'],
    ['人工决定',meets?'待查看证据':'未确认']] as const;
  return <div className="shell">
    <header><p className="brand">BYO AGENT WORKBENCH</p><h1>任务工作台</h1>
      <div className="meta" role="status"><span>来源：{snap?labels[snap.source]:'未取得'}</span><span>连接：{health}</span>
      {!demo&&<span>最近同步：{last}</span>}</div>
    </header>
    <main>
    {conn==='locked'&&!demo&&<form className="card login" onSubmit={unlock}>
      <label htmlFor="token">本机访问令牌</label><input id="token" type="password" autoComplete="off" value={entered}
        onChange={ev=>setEntered(ev.target.value)} /><button type="submit">读取状态</button>
    </form>}
    {tab==='review'&&task?<section className="card" aria-label="只读终审证据">
      <p className="eyebrow">终审证据 · 只读</p><h2>{task.title}</h2><p className="hint">{action}</p>
      <dl className="versions"><dt>运行 / 任务</dt><dd>{snap?.runId??'未知'} / {task.taskId}</dd>
        <dt>基线版本</dt><dd>{task.binding?.baselineSha??'未提供'}</dd>
        <dt>候选版本</dt><dd>{task.binding?.candidateSha??'未提供'}</dd>
        <dt>变更范围</dt><dd>{e?.changedFiles.join('、')||'未提供可核对的范围'}</dd>
        <dt>自动检查</dt><dd>{steps[1][1]}</dd><dt>独立审查</dt><dd>{steps[2][1]}</dd>
        {task.reason&&<><dt>核对说明</dt><dd>{task.reason}</dd></>}
      </dl>
      <p className="muted">本页没有合并或启动入口。</p>
    </section>:<section className="card" aria-label="当前任务">
      <div className="cap"><p className="eyebrow">{task?.taskId??'当前任务'}</p>{copy&&<span className="need">{(conn==='error'||conn==='locked'||expired)?'先刷新再确认':copy[1]}</span>}</div>
      <h2>{task?.title??(conn==='open'||demo?'暂无任务':'还没有可信快照')}</h2>
      {copy&&<p className="current">当前阶段：<strong>{copy[0]}</strong></p>}
      <p className="hint">{action}</p>
      {task&&<><ol className="steps" aria-label="四步进度">{steps.map(([label,value],i)=><li key={label}>
        <span>{i+1}. {label}</span><strong>{value}</strong></li>)}</ol>
      <button className="primary" type="button" onClick={()=>setTab('review')}>查看终审证据</button></>}
    </section>}
    {!demo&&conn!=='locked'&&snap?.inbox&&<section className="card" aria-label="私有收件">
      <p className="eyebrow">私有收件 · 只读</p><h2>{inboxLabel(snap.inbox,conn,now)}</h2>
      {snap.inbox.checkedAt!==null&&<p className="hint">最近核验：{dateFmt.format(new Date(snap.inbox.checkedAt))}</p>}
      <p className="muted">此卡片不会启动任务。</p>
    </section>}
    {!demo&&conn!=='locked'&&<button className="refresh" type="button" onClick={()=>void refresh()}>刷新快照</button>}
    </main>
    {isReviewable&&<nav aria-label="底部导航"><button type="button" aria-current={tab==='task'?'page':undefined}
      onClick={()=>setTab('task')}>当前任务</button><button type="button" aria-current={tab==='review'?'page':undefined}
      onClick={()=>setTab('review')}>终审证据</button></nav>}
  </div>;
}
createRoot(document.getElementById('root')!).render(<App/>);
