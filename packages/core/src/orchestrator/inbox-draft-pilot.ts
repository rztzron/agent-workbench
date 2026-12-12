// 职责：离线验证私有收件快照到待审批提案的幂等衔接，不接线上服务和执行器。
import { createHash } from 'node:crypto';
type Row={repositoryId:number;issueId:number;number:number;ownerId:number;open:boolean;payload:string;digest:string};
type Draft={project:'agent-workbench';request:string;acceptance:string[]};
type Entry={proposalId:string;state:'待审批';received:true;project:'agent-workbench';draft:Draft};

/** 计算与收件端一致的草稿摘要；使用既有冻结载荷文字，而非重新格式化。 */
export function inboxDigest(payload:string){return createHash('sha256').update('RECEIVED\n'+payload).digest('hex');}

/** 限制脱敏接口的范围；不接受命令或额外字段。 */
function text(x:unknown,max:number):x is string{return typeof x==='string'&&Boolean(x.trim())&&x.length<=max;}

/** 仅接收本地已核验身份和新鲜 Issue 的可信适配输入。 */
export class InboxDraftIndex{
  readonly #items=new Map<string,Entry>();
  /** 固定仓库和所有者配置，在此层不获取令牌。 */
  constructor(private readonly repositoryId:number,private readonly ownerId:number){}
  /** 同一 Issue 的同一版本最多产生一张提案；任何变化须另行人工处理。 */
  accept(received:Row,current:Row){
    if(![received,current].every(r=>r.repositoryId===this.repositoryId&&r.ownerId===this.ownerId&&r.open===true&&
      Number.isSafeInteger(r.issueId)&&r.issueId>0&&Number.isSafeInteger(r.number)&&r.number>0&&
      text(r.payload,16000)&&r.digest===inboxDigest(r.payload))||
      current.issueId!==received.issueId||current.number!==received.number||
      current.digest!==received.digest||current.payload!==received.payload) return null;
    let p:Draft;
    try{p=JSON.parse(received.payload) as Draft;}catch{return null;}
    if(!p||Object.keys(p).sort().join(',')!=='acceptance,project,request'||p.project!=='agent-workbench'||
      !text(p.request,6000)||!Array.isArray(p.acceptance)||p.acceptance.length<1||p.acceptance.length>12||
      p.acceptance.some(a=>!text(a,500)))return null;
    const key=[received.repositoryId,received.issueId].join(':');
    const prev=this.#items.get(key);
    const proposalId=key+':'+received.digest;
    if(prev)return prev.proposalId===proposalId?this.status(key):null;
    this.#items.set(key,{proposalId,state:'待审批',received:true,project:p.project,draft:structuredClone(p)});
    return this.status(key);
  }
  /** 查询只输出收件与审批状态，不把需求文本、执行命令或授权传出去。 */
  status(key:string){
    const p=this.#items.get(key);
    return p?{proposalId:p.proposalId,received:p.received,project:p.project,state:p.state}:null;
  }
}
