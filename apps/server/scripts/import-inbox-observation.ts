// 职责：允许可信本机操作员一次性导入独立核验观测；不联网、不启动任务。
import { InboxPilotLedger, type InboxScope } from '../../../packages/core/src/orchestrator/inbox-pilot-ledger.js';

/** 仅从标准输入读有限字节，防止 stdout/参数暴露需求正文。 */
async function input() {
  const chunks:Buffer[]=[];
  let size=0;
  for await(const chunk of process.stdin) {
    const buf:Buffer=Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk);
    if((size+=buf.length)>128*1024) throw Error('收件观测过大');
    chunks.push(buf);
  }
  return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks))) as {
    frozen:Parameters<InboxPilotLedger['observe']>[0]; observation:Parameters<InboxPilotLedger['observe']>[1]};
}

/** 私有状态目录由操作员预先创建；落盘仅对运行用户可读。 */
async function main(){
  process.umask(0o077);
  const packet=await input();
  const scope=JSON.parse(process.env.WB_INBOX_PILOT_SCOPE??'null') as InboxScope;
  const ledger=new InboxPilotLedger(process.env.WB_INBOX_PILOT_DB??'',scope);
  try{console.log(JSON.stringify(ledger.observe(packet.frozen,packet.observation)));}
  finally{ledger.close();}
}
void main().catch(()=>{
  console.error('收件观测未导入：请核对本机配置、身份、时间或回执，不要在日志中打印正文。');
  process.exitCode=1;
});
