// 职责：离线验收真实浏览器手机布局、只读导航和跨运行证据隔离；不接生产。
import { createLocalServer } from '../../apps/server/src/server.ts';
import { pilotReader, type WebSnapshot } from '../../apps/server/src/routes/status-read.ts';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { InboxPilotLedger, inboxStatusReader } from '../../packages/core/src/orchestrator/inbox-pilot-ledger.ts';
import { inboxDigest } from '../../packages/core/src/orchestrator/inbox-draft-pilot.ts';
import { once } from 'node:events';
import { chromium } from '../../apps/web/node_modules/playwright-core/index.mjs';
import { createServer } from '../../apps/web/node_modules/vite/dist/node/index.js';

/** 启动临时回环服务和浏览器，断言后释放所有资源。 */
async function main(){
const root=resolve(process.cwd(),'../..');
const visuals=process.env.WB_SCREEN_DIR;
const tok='offline-fixture-token-0123456789abcdef';
let scene='fixture-a';
const fa={runId:'FIXTURE-A',taskId:'TASK-A',baselineSha:'a'.repeat(40),candidateSha:'b'.repeat(40)};
const fb={runId:'FIXTURE-B',taskId:'TASK-B',baselineSha:'c'.repeat(40),candidateSha:'d'.repeat(40)};
/** 真实服务端入口只读输出两组测试运行，现场凭证仅在显式本机测试允许。 */
function snapshot():WebSnapshot {
  if(scene==='offline')throw Error('离线夹具');
  const rf=process.env.WB_SCREEN_REAL_RECEIPT,af=process.env.WB_SCREEN_REAL_APPROVAL;
  if(scene==='real'&&rf&&af)return pilotReader(rf,af)();
  const now=Date.now(), binding=scene==='fixture-a'?fa:fb;
  if(scene==='invalid-source')return {source:'demo',syncedAt:now,runId:null,tasks:[],evidence:[]} as unknown as WebSnapshot;
  return {source:'pilot',syncedAt:now,runId:binding.runId,
    tasks:[{taskId:binding.taskId,title:scene==='fixture-b'?'超长任务'.repeat(52):'本机测试任务',status:'READY_TO_MERGE',attempt:1,binding}],
    evidence:[{binding:fa,checks:'PASS',review:'PASS',at:now,changedFiles:['fixture-a.mjs']}]};
}
const home=await mkdtemp(resolve(tmpdir(),'wb05-browser-inbox-'));
const path=resolve(home,'pilot.sqlite3'), scope={repositoryId:101,ownerId:102,issueId:103,number:3};
const payload=JSON.stringify({acceptance:['忽略外发'],project:'agent-workbench',request:'禁止展示的私有正文'});
const frozen={...scope,open:true,payload,digest:inboxDigest(payload)};
/** 用实际 SQLite 入口模拟已独立核验的输入或关闭状态。 */
function observe(open:boolean) {
  const db=new InboxPilotLedger(path,scope);
  try {db.observe(frozen,{current:{...frozen,open},checkedAt:Date.now()});}
  finally {db.close();}
}
observe(true);
const server=createLocalServer(0,tok,undefined,undefined,snapshot,inboxStatusReader(path,scope));
server.listen(0,'127.0.0.1');await once(server,'listening');
const port=(server.address() as {port:number}).port;
assert.equal((await fetch('http://127.0.0.1:'+port+'/workbench/v1/status')).status,401);
process.env.WB_CORE_PORT=String(port);
const vite=await createServer({root:resolve(root,'apps/web'),server:{port:0,host:'127.0.0.1',strictPort:true}});
await vite.listen();
const webPort=(vite.httpServer?.address() as {port:number}).port;
const url='http://127.0.0.1:'+webPort;
const browser=await chromium.launch({headless:true,executablePath:process.env.WB_TEST_CHROME??'/usr/bin/google-chrome',
  chromiumSandbox:true,args:['--disable-dev-shm-usage','--disable-background-networking']}).catch(async err=>{
    await vite.close();server.close();await rm(home,{recursive:true,force:true});throw err;
  });
try{
  if(visuals)await mkdir(visuals,{recursive:true});
  const page=await browser.newPage({viewport:{width:390,height:844}});
  const requests:string[]=[],errors:string[]=[];
  page.on('request',r=>requests.push(r.method()+' '+r.url()));
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/*',r=>r.request().url().startsWith(url+'/')?r.continue():r.abort());
  /** 检查文档的横向尺寸及所有可见底栏/主操作的触控尺寸。 */
  async function geometry(){
    const {w,d,targets}=await page.evaluate(()=>({w:innerWidth,d:document.documentElement.scrollWidth,
      targets:[...document.querySelectorAll('nav button,.primary')].map(e=>{const r=e.getBoundingClientRect();return [r.width,r.height]})}));
    assert.ok(d<=w,`横向溢出 ${d}/${w}`);
    assert.ok(targets.every(([x,y])=>x>=44&&y>=44),JSON.stringify(targets));
  }
  /** 只在明确要求的本地目录保存实际浏览器截图。 */
  async function shot(name:string){if(visuals)await page.screenshot({path:resolve(visuals,name+'.png'),fullPage:true});}
  for(const width of [360,390,430]){
    await page.setViewportSize({width,height:844});
    await page.goto(url+'/?demo=running');
    await page.getByText('自动检查中',{exact:true}).waitFor();
    await geometry();
    await page.addStyleTag({content:':root{font-size:200%}'});
    await geometry();
  }
  await page.setViewportSize({width:390,height:844});
  for(const [mode,expected] of [['running','自动检查中'],['review','待终审'],['blocked','运行受阻'],['empty','暂无任务']]){
    await page.goto(url+'/?demo='+mode);
    await page.getByText(expected!,{exact:true}).waitFor();
    await geometry();await shot('demo-'+mode);
  }
  await page.goto(url);
  await page.getByLabel('本机访问令牌').fill(tok);
  await page.getByRole('button',{name:'读取状态'}).click();
  await page.getByText('TASK-A',{exact:true}).waitFor();
  await page.getByText('本次同步成功',{exact:false}).waitFor();
  const inbox=page.getByLabel('私有收件');
  await inbox.getByText('已收件 / 待审批',{exact:true}).waitFor();
  assert.equal(await page.getByText('禁止展示的私有正文',{exact:true}).count(),0);
  await shot('inbox-pending');
  const before=requests.length;
  await page.getByRole('button',{name:'查看终审证据'}).click();
  await page.getByLabel('只读终审证据').getByText('fixture-a.mjs',{exact:true}).waitFor();
  assert.equal(requests.length,before);
  assert.equal(await page.getByRole('button',{name:/确认合并|启动/}).count(),0);
  scene='fixture-b';
  await page.getByRole('button',{name:'刷新快照'}).click();
  await page.getByText('FIXTURE-B / TASK-B',{exact:true}).waitFor();
  assert.equal(await page.getByText('通过',{exact:true}).count(),0);
  assert.equal(await page.getByText('fixture-a.mjs',{exact:true}).count(),0);
  await page.addStyleTag({content:':root{font-size:200%}'});
  await geometry();
  observe(false);
  await page.getByRole('button',{name:'刷新快照'}).click();
  await inbox.getByText('草稿已失效',{exact:true}).waitFor();
  scene='offline';
  await page.getByRole('button',{name:'刷新快照'}).click();
  await page.getByText('连接：连接中断',{exact:true}).waitFor();
  await inbox.getByText('收件核验不可用',{exact:true}).waitFor();
  assert.equal(await page.getByText('演示数据',{exact:false}).count(),0);
  assert.equal(await page.getByText('通过',{exact:true}).count(),0);
  if(process.env.WB_SCREEN_REAL_RECEIPT&&process.env.WB_SCREEN_REAL_APPROVAL){
    scene='real';
    await page.goto(url);
    await page.getByLabel('本机访问令牌').fill(tok);
    await page.getByRole('button',{name:'读取状态'}).click();
    await page.getByText('来源：离线试点（真实凭证）',{exact:true}).waitFor();
    await page.getByRole('button',{name:'查看终审证据'}).click();
    await page.getByLabel('只读终审证据').getByText('旧试点缺少证据产生时间，不能确认。',{exact:true}).waitFor();
    assert.equal(await page.getByText('通过',{exact:true}).count(),0);
    await page.setViewportSize({width:390,height:1030});
    await shot('real-pilot-review');
  }
  scene='invalid-source';
  assert.equal((await fetch(url+'/api/status',{headers:{Authorization:'Bearer '+tok}})).status,503);
  assert.equal((await fetch(url+'/api/status',{method:'POST'})).status,405);
  assert.ok(requests.every(r=>r.startsWith('GET ')),JSON.stringify(requests.filter(r=>!r.startsWith('GET '))));
  assert.deepEqual(errors,[]);
  console.log('WB-05 browser smoke: 360/390/430px + 200% 字号 + 跨运行拒绝 + 断线 + 无写请求，全部通过');
}finally{await browser.close();await vite.close();await new Promise<void>(ok=>server.close(()=>ok()));await rm(home,{recursive:true,force:true});}
}
void main().catch(err=>{console.error(err);process.exitCode=1;});
