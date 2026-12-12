// 职责：把单条经可信适配器核验的收件保存在独立 SQLite，仅读取脱敏待审批状态。
import { isAbsolute } from 'node:path';
import Database from 'better-sqlite3';
import { InboxDraftIndex, inboxDigest } from './inbox-draft-pilot.js';

export type InboxScope={repositoryId:number;ownerId:number;issueId:number;number:number};
type Receipt=Parameters<InboxDraftIndex['accept']>[0];
export type InboxObservation={checkedAt:number;current:Receipt|null};
export type InboxStatus={state:'pending'|'invalidated'|'offline'|'empty';checkedAt:number|null};
type LedgerRow=InboxScope & {digest:string;payload:string;checkedAt:number;state:'pending'|'invalidated'|'offline'};
const ttl=120_000;

/** 固定单条试点身份，避免仅凭项目名把私有材料导入。 */
function validScope(scope:InboxScope) {
  return !!scope&&[scope.repositoryId,scope.ownerId,scope.issueId,scope.number].every(v=>Number.isSafeInteger(v)&&v>0);
}

/** 比较固定的仓库、所有者及 Issue 双标识。 */
function sameScope(row:InboxScope, scope:InboxScope) {
  return row.repositoryId===scope.repositoryId&&row.ownerId===scope.ownerId&&row.issueId===scope.issueId&&row.number===scope.number;
}

/** 读状态和写试点分离：Web 入口只接收 readonly 模式。 */
export class InboxPilotLedger {
  private readonly db:Database.Database;
  /** 打开预先选择的独立绝对路径；从不读取收件器的私密配置。 */
  constructor(path:string, private readonly scope:InboxScope, readonly=false) {
    if(!isAbsolute(path)||!validScope(scope)) throw Error('收件试点配置无效');
    this.db=new Database(path,{readonly, fileMustExist:readonly, timeout:1000});
    if(!readonly) this.db.exec(`CREATE TABLE IF NOT EXISTS wb05_inbox_pilot(
      singleton INTEGER PRIMARY KEY CHECK(singleton=1),
      repositoryId INTEGER NOT NULL,ownerId INTEGER NOT NULL,issueId INTEGER NOT NULL,number INTEGER NOT NULL,
      digest TEXT NOT NULL,payload TEXT NOT NULL,checkedAt INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('pending','invalidated','offline')))`);
  }

  /** 在唯一事务中冻结草稿，后续只更新状态；已失效草稿不自行恢复。 */
  observe(frozen:Receipt, observation:InboxObservation, now=Date.now()):InboxStatus {
    if(!frozen||!sameScope(frozen,this.scope)||!new InboxDraftIndex(this.scope.repositoryId,this.scope.ownerId).accept(frozen,frozen)) {
      throw Error('冻结回执未通过校验');
    }
    const {checkedAt,current}=observation;
    if(!Number.isSafeInteger(checkedAt)||checkedAt<=0||checkedAt>now||now-checkedAt>ttl) throw Error('观测时间无效');
    return this.db.transaction(()=>{
      const old=this.row();
      // 系统时钟回拨时先拒绝，不提交可能令调用方误以为未写入的状态。
      if(old&&old.checkedAt>now) throw Error('收件时钟早于账本，请校准后重试');
      if(old&&(!sameScope(old,this.scope)||old.digest!==frozen.digest||old.payload!==frozen.payload)) throw Error('已冻结回执不一致');
      const state=old?.state==='invalidated'?'invalidated':
        (current===null||!sameScope(current,this.scope)||typeof current.payload!=='string'||current.digest!==inboxDigest(current.payload))?'offline':
        new InboxDraftIndex(this.scope.repositoryId,this.scope.ownerId).accept(frozen,current)?'pending':'invalidated';
      // 有效的作废证据即便晚到也不能丢；普通晚到观测不可覆盖较新状态。
      if(old&&old.checkedAt>checkedAt&&state!=='invalidated') return this.status(now);
      if(old?.checkedAt===checkedAt&&state==='pending') return this.status(now);
      this.db.prepare(`INSERT INTO wb05_inbox_pilot VALUES(1,@repositoryId,@ownerId,@issueId,@number,@digest,@payload,@checkedAt,@state)
        ON CONFLICT(singleton) DO UPDATE SET checkedAt=excluded.checkedAt,state=excluded.state`)
        .run({...this.scope,digest:frozen.digest,payload:frozen.payload,checkedAt:Math.max(checkedAt,old?.checkedAt??0),state});
      // 读取并验证同一事务的结果；异常时连同写入一起回滚。
      return this.status(now);
    }).immediate();
  }

  /** 只暴露状态及最后核验时间，永不回传正文、摘要、命令及身份。 */
  status(now=Date.now()):InboxStatus {
    const row=this.row();
    if(!row) return {state:'empty',checkedAt:null};
    if(!sameScope(row,this.scope)||row.digest!==inboxDigest(row.payload)||
        !Number.isSafeInteger(row.checkedAt)||row.checkedAt<=0||row.checkedAt>now||
        !['pending','invalidated','offline'].includes(row.state)) throw Error('收件试点账本无效');
    return {state:row.state==='pending'&&now-row.checkedAt>ttl?'offline':row.state,checkedAt:row.checkedAt};
  }

  /** 读取唯一行；调用方不跨作用域共享账本。 */
  private row(){return this.db.prepare('SELECT * FROM wb05_inbox_pilot WHERE singleton=1').get() as LedgerRow|undefined;}
  /** 释放短生命周期 SQLite 连接。 */
  close(){this.db.close();}
}

/** 仅从服务端明确配置读取试点；无配置时不显示该卡片。 */
export function inboxStatusReader(path:string, scope:InboxScope):()=>InboxStatus {
  return ()=>{
    const ledger=new InboxPilotLedger(path,scope,true);
    try{return ledger.status();}finally{ledger.close();}
  };
}
