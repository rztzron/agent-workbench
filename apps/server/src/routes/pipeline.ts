// 职责：读取离线流水线状态并提供有界的 SSE 快照，同时校验并转发受控流水线操作请求。
import type { ServerResponse } from 'node:http';
import type { PipelineRunner } from '../../../../packages/core/src/orchestrator/pipeline-runner.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TASK_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export const pipelineWritePaths: ReadonlySet<string> = new Set([
  '/pipeline/start', '/pipeline/merge', '/pipeline/pause', '/pipeline/resume',
]);

type PipelineActionPath = '/pipeline/start' | '/pipeline/merge' | '/pipeline/pause' | '/pipeline/resume';

/** 判断请求路径是否为受支持的流水线控制路由。 */
function isPipelineActionPath(path: string): path is PipelineActionPath {
  return pipelineWritePaths.has(path);
}

/** 校验请求体为普通键值对象，且仅包含完全匹配的预期键。 */
function parseExactObject(body: unknown, expectedKeys: readonly string[]): Record<string, unknown> | null {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return null;
  }
  const record = body as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== expectedKeys.length) {
    return null;
  }
  for (const key of expectedKeys) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) {
      return null;
    }
  }
  return record;
}

/** 发布一次脱敏快照并关闭连接，客户端可重新连接获取状态。 */
export function pipelineEvents(response: ServerResponse, runner: PipelineRunner) {
  response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(`retry: 2000\nevent: state\ndata: ${JSON.stringify(runner.snapshot())}\n\n`);
}

/** 校验请求参数并将流水线控制动作转发给受信 PipelineRunner，不铸造任何审批。 */
export async function pipelineAction(
  runner: PipelineRunner | undefined,
  path: string,
  body: unknown,
): Promise<{ status: number; body: unknown }> {
  if (!isPipelineActionPath(path)) {
    return { status: 404, body: { error: '未知的流水线操作路径' } };
  }
  if (!runner) {
    return { status: 503, body: { error: '流水线服务不可用' } };
  }

  const requiresTaskId = path === '/pipeline/start' || path === '/pipeline/merge';
  const expectedKeys = requiresTaskId ? (['runId', 'taskId'] as const) : (['runId'] as const);
  const parsed = parseExactObject(body, expectedKeys);
  if (!parsed) {
    return { status: 400, body: { error: '请求体格式无效或包含非预期字段' } };
  }

  const { runId } = parsed;
  if (typeof runId !== 'string' || !UUID_PATTERN.test(runId)) {
    return { status: 400, body: { error: 'runId 必须为合法的 UUID 字符串' } };
  }

  let taskId: string | undefined;
  if (requiresTaskId) {
    const rawTaskId = parsed.taskId;
    if (typeof rawTaskId !== 'string' || !TASK_ID_PATTERN.test(rawTaskId)) {
      return { status: 400, body: { error: 'taskId 必须为 1-64 位字母、数字、下划线或连字符' } };
    }
    taskId = rawTaskId;
  }

  if (runId !== runner.id) {
    return { status: 409, body: { error: 'runId 与当前运行实例不匹配' } };
  }

  switch (path) {
    case '/pipeline/start': {
      const accepted = await runner.run(taskId!);
      if (!accepted) {
        return { status: 409, body: { error: '流水线拒绝启动该任务' } };
      }
      return { status: 200, body: runner.snapshot() };
    }
    case '/pipeline/merge': {
      const accepted = await runner.merge(taskId!);
      if (!accepted) {
        return { status: 409, body: { error: '流水线拒绝合并该任务' } };
      }
      return { status: 200, body: runner.snapshot() };
    }
    case '/pipeline/pause': {
      runner.setPaused(true);
      return { status: 200, body: runner.snapshot() };
    }
    case '/pipeline/resume': {
      runner.setPaused(false);
      return { status: 200, body: runner.snapshot() };
    }
  }
}
