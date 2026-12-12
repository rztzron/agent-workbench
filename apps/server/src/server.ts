// 职责：启动仅监听回环地址的离线 HTTP 服务。
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import type { ArchitectPlanner } from '../../../packages/core/src/orchestrator/architect-planner.js';
import { PipelineRunner } from '../../../packages/core/src/orchestrator/pipeline-runner.js';
import { chat } from './routes/chat.js';
import { profiles } from './routes/profiles.js';
import { skills } from './routes/skills.js';
import { pipelineAction, pipelineEvents, pipelineWritePaths } from './routes/pipeline.js';
import { tasks } from './routes/tasks.js';
import { liveSnapshot, pilotReader, type WebSnapshot } from './routes/status-read.js';

import { inboxStatusReader, type InboxStatus, type InboxScope } from '../../../packages/core/src/orchestrator/inbox-pilot-ledger.js';

const limit = 16 * 1024;

/** 写入固定状态码及 JSON 响应。 */
function json(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(body));
}

/** 以字节计数限制请求体，超限时关闭连接。 */
function readJson(request: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    request.on('error', reject);
    request.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        request.pause();
        reject(413);
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => {
      try {
        resolve(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))));
      } catch {
        reject(400);
      }
    });
  });
}

/** 创建回环 HTTP 请求处理器，写入操作仅转交显式注入的服务。 */
export function createLocalServer(port: number, token: string, planner?: ArchitectPlanner, injectedRunner?: PipelineRunner, readStatus?: () => WebSnapshot, readInbox?: () => InboxStatus) {
  if (!Number.isInteger(port) || port < 0 || port > 65535 || !/^[A-Za-z0-9_-]{32,128}$/.test(token)) {
    throw new Error('端口或本地访问令牌无效');
  }
  const expected = Buffer.from(`Bearer ${token}`);
  const runner = injectedRunner ?? new PipelineRunner([], 0);
  const server = createServer({ requestTimeout: 5000, headersTimeout: 5000, connectionsCheckingInterval: 1000 },
    async (request, response) => {
      response.setHeader('Connection', 'close');
      const authority = '127.0.0.1:' + (server.address() as AddressInfo).port;
      const { host, origin, authorization } = request.headersDistinct;
      if (host?.length !== 1 || host[0] !== authority ||
          (origin && (origin.length !== 1 || origin[0] !== `http://${authority}`))) {
        return json(response, 403, { error: '来源无效' });
      }
      const actual = Buffer.from(authorization?.[0] ?? '');
      if (authorization?.length !== 1 || actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
        return json(response, 401, { error: '需要本地令牌' });
      }
      if (request.method === 'GET') {
        switch (request.url) {
          case '/workbench/v1/status':
            try {
              const view = readStatus ? readStatus() : liveSnapshot(runner.snapshot());
              if (!view || (view.source !== 'live' && view.source !== 'pilot')) {
                return json(response, 503, { error: '服务状态来源无效' });
              }
              if (view.source === 'live' && (view.evidence.length || view.tasks.some(t => t.binding))) {
                return json(response, 503, { error: '实时快照没有已绑定证据' });
              }
              if(!readInbox) return json(response, 200, view);
              let inbox:InboxStatus;
              try {
                const state=readInbox();
                inbox={state:state.state,checkedAt:state.checkedAt};
              } catch {
                inbox={state:'offline',checkedAt:null};
              }
              return json(response, 200, {...view,inbox});
            }
            catch { return json(response, 503, { error: '无法读取可信快照' }); }
          case '/profiles': return json(response, 200, profiles());
          case '/skills': return json(response, 200, skills());
          case '/tasks': return json(response, 200, tasks(runner));
          case '/pipeline': return json(response, 200, runner.snapshot());
          case '/pipeline/events': return pipelineEvents(response, runner);
        }
      }
      const pipelineWrite = pipelineWritePaths.has(request.url ?? '');
      if (request.method === 'POST' && (pipelineWrite || ['/chat', '/chat/preview', '/tasks/confirm'].includes(request.url ?? ''))) {
        if (request.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
          return json(response, 415, { error: '需要 JSON 请求体' });
        }
        if (Number(request.headers['content-length']) > limit) {
          return json(response, 413, { error: '请求体过大' });
        }
        try {
          const body = await readJson(request);
          if (pipelineWrite) {
            const result = await pipelineAction(injectedRunner, request.url!, body);
            return json(response, result.status, result.body);
          }
          if (request.url !== '/chat') {
            if (!planner) return json(response, 503, { error: '拆卡服务未配置' });
            if (!body || typeof body !== 'object' || Array.isArray(body)) {
              return json(response, 400, { error: '请求体无效' });
            }
            if (request.url === '/chat/preview' && 'messages' in body && Object.keys(body).length === 1) {
              return json(response, 200, await planner.preview(body.messages));
            }
            if (request.url === '/tasks/confirm' && 'confirmed' in body && body.confirmed === true &&
                'previewId' in body && typeof body.previewId === 'string' && Object.keys(body).length === 2) {
              return json(response, 201, planner.confirm(body.previewId));
            }
            return json(response, 400, { error: '缺少预览或明确确认' });
          }
          const reply = chat(body);
          return reply ? json(response, 200, reply) : json(response, 400, { error: '消息无效' });
        } catch (error) {
          return error === 413 ? json(response, 413, { error: '请求体过大' }) :
            json(response, 400, { error: '请求体无效' });
        }
      }
      return json(response, 404, { error: '路由不存在' });
    });
  server.maxConnections = 16;
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.WORKBENCH_PORT ?? 4310);
  const receipt = process.env.WB_READ_PILOT_RECEIPT, approval = process.env.WB_READ_PILOT_APPROVAL;
  const read = receipt || approval ? pilotReader(receipt ?? '', approval ?? '') : undefined;
  const inboxPath=process.env.WB_INBOX_PILOT_DB, rawScope=process.env.WB_INBOX_PILOT_SCOPE;
  /** 缺项或配置错误时只报告收件不可用，不影响任务快照。 */
  const inboxRead=inboxPath||rawScope?()=>{
    return inboxStatusReader(inboxPath??'',JSON.parse(rawScope??'null') as InboxScope)();
  }:undefined;
  createLocalServer(port, process.env.WORKBENCH_TOKEN ?? '', undefined, undefined, read, inboxRead).listen(port, '127.0.0.1');
}
