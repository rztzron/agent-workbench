// 职责：在本机开发预览中只转发只读状态路径，不开放工作台写口。
import { defineConfig, type Plugin, type ViteDevServer, type PreviewServer } from 'vite';

/** 只允许合法的本机端口；拒绝外部转发地址和方法。 */
function readOnlyProxy(): Plugin {
  const add=(server:ViteDevServer|PreviewServer)=>{
    server.middlewares.use((req,res,next)=>{
      if(req.url?.startsWith('/api/')&&(req.method!=='GET'||req.url!=='/api/status')){
        res.statusCode=405;res.end('只提供状态读取');return;
      }
      next();
    });
  };
  return {name:'wb-read-only',configureServer:add,configurePreviewServer:add};
}
const port=Number(process.env.WB_CORE_PORT??4310);
if(!Number.isInteger(port)||port<1024||port>65535) throw new Error('只接受本机端口');
export default defineConfig({
  plugins:[readOnlyProxy()],
  server:{host:'127.0.0.1',proxy:{'/api/status':{target:'http://127.0.0.1:'+port,
    changeOrigin:true,rewrite:()=>'/workbench/v1/status'}}},
  preview:{host:'127.0.0.1'}
});
