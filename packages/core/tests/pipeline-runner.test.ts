// 职责：用内存服务验证审批、门禁、审查、依赖及预算。
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLocalServer } from '../../../apps/server/src/server.js';
import { ArchitectPlanner, openDraftLedger } from '../src/orchestrator/architect-planner.js';
import { SqliteStateStore } from '../src/storage/sqlite-store.js';
import { test } from 'node:test';
import { PipelineRunner, type TrustedPipelineServices } from '../src/orchestrator/pipeline-runner.js';

const baselineSha = 'a'.repeat(40);
const candidateSha = 'b'.repeat(40);
const task = { id: 'demo', dependsOn: [], argv: ['mock-test'], fileWhitelist: ['src/main.ts'] };

/** 创建无外部进程或网络调用的可信服务替身。 */
function mock(overrides: Partial<TrustedPipelineServices> = {}): TrustedPipelineServices {
  return {
    consumeApproval: async approval => approval.kind !== 'merge',
    baseline: async () => baselineSha,
    ceiling: () => 1,
    execute: async () => ({ value: candidateSha, used: 1 }),
    gate: async () => ({ value: { baselineSha, candidateSha, ok: true }, used: 1 }),
    review: async () => ({ value: { baselineSha, candidateSha, verdict: 'PASS' }, used: 1 }),
    checkMerge: async () => true,
    merge: async () => candidateSha,
    ...overrides,
  };
}

test('门禁失败只返修一次，跳过审查并记录 Bug', async () => {
  const runner = new PipelineRunner([task], 10, 1, mock({
    gate: async () => ({ value: { baselineSha, candidateSha, ok: false }, used: 1 }),
    review: async () => assert.fail('门禁失败后进入审查'),
  }));
  assert.equal(await runner.run(task.id), false);
  assert.deepEqual(runner.snapshot().tasks, [{ taskId: task.id, attempt: 2, status: 'FAILED' }]);
  assert.equal(runner.snapshot().bugs.length, 2);
});

test('独立审查拒绝保留脱敏 Bug', async () => {
  const runner = new PipelineRunner([task], 3, 0, mock({
    review: async () => ({ value: { baselineSha, candidateSha, verdict: 'REJECT', secret: 'raw-secret' }, used: 1 }),
  }));
  assert.equal(await runner.run(task.id), false);
  assert.equal(runner.snapshot().bugs.length, 1);
  assert.doesNotMatch(JSON.stringify(runner.snapshot()), /raw-secret/);
});

test('同一候选通过门禁和审查后仍需独立合并批准，下游等待合并', async () => {
  let approved = false;
  let merges = 0;
  const runner: PipelineRunner = new PipelineRunner([task, { ...task, id: 'next', dependsOn: [task.id] }], 6, 0, mock({
    consumeApproval: async approval => {
      if (approval.kind !== 'merge') return true;
      assert.equal(approval.scope.runId, runner.id);
      assert.equal(approval.scope.task.id, task.id);
      assert.equal(approval.scope.baselineSha, baselineSha);
      assert.equal(approval.candidateSha, candidateSha);
      return approved;
    },
    merge: async () => { merges++; return candidateSha; },
  }));
  assert.equal(await runner.run(task.id), true);
  assert.equal(await runner.run('next'), false);
  assert.equal(await runner.merge(task.id), false);
  assert.equal(merges, 0);
  approved = true;
  assert.equal(await runner.merge(task.id), true);
  assert.equal(await runner.run('next'), true);
});

test('未知上限和不足预算均在执行前阻断', async () => {
  for (const ceiling of [null, 2]) {
    const runner = new PipelineRunner([task], 1, 0, mock({
      ceiling: () => ceiling,
      execute: async () => assert.fail('预算预留失败后仍执行'),
    }));
    assert.equal(await runner.run(task.id), false);
    assert.equal(runner.snapshot().tasks[0]?.status, 'BLOCKED_MANUAL');
  }
});

test('审查 SHA 不匹配、未知用量及缺少人工批准均关闭后续操作', async () => {
  for (const overrides of [
    { review: async () => ({ value: { baselineSha, candidateSha: 'c'.repeat(40), verdict: 'PASS' }, used: 1 }) },
    { execute: async () => ({ value: candidateSha, used: null }),
      gate: async () => assert.fail('实际用量未知后仍运行门禁') },
    { consumeApproval: async () => false, execute: async () => assert.fail('未经批准仍执行') },
  ] satisfies Partial<TrustedPipelineServices>[]) {
    const runner = new PipelineRunner([task], 3, 0, mock(overrides));
    assert.equal(await runner.run(task.id), false);
    assert.equal(await runner.merge(task.id), false);
  }
});


/** 拒绝把与审核候选不一致的合并回执当成成功。 */
test('合并回执提交不匹配时保留人工核查状态', async () => {
  const runner = new PipelineRunner([task], 3, 0, mock({
    consumeApproval: async () => true,
    merge: async () => 'c'.repeat(40),
  }));
  assert.equal(await runner.run(task.id), true);
  assert.equal(await runner.merge(task.id), false);
  assert.equal(runner.snapshot().tasks[0]?.status, 'BLOCKED_MANUAL');
});


/** 构造协议草稿，不生成或执行真实命令。 */
function intakeFixture(id: string, decisionId: string) {
  return {
    decisions: [{ id: decisionId, title: '合成决策', content: '合成数据', createdAt: '2026-12-11T00:00:00Z' }],
    tasks: [{ id, title: '合成任务', description: '合成数据', dependsOn: [] as string[],
      verifyCommands: [], fileWhitelist: ['src/example.ts'], maxTokenBudget: 0, maxCostUsd: 0 }],
  };
}

/** 走回环 HTTP 验证只读预览、一次性确认及 SQLite 原子回滚。 */
test('拆卡须明确确认，冲突整批回滚', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wb04-intake-'));
  const file = join(dir, 'fixture.sqlite');
  const ledger = openDraftLedger(file);
  const reader = new SqliteStateStore(file);
  let draft = intakeFixture('T-01', 'D-01');
  let calls = 0;
  const planner = new ArchitectPlanner(async messages => {
    assert.equal(messages[0].content, 'fixture');
    calls++;
    return draft;
  }, ledger.write);
  const token = 'test-fixture-token-just-for-local-tests';
  const server = createLocalServer(0, token, planner).listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    /** 提交回环 JSON 请求。 */
    const post = async (path: string, body: unknown, bearer = token) => {
      const response = await fetch(base + path, { method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + bearer },
        body: JSON.stringify(body),
      });
      return { status: response.status, body: await response.json() };
    };
    const messages = { messages: [{ role: 'user', content: 'fixture' }] };
    assert.equal((await post('/chat/preview', messages, 'wrong')).status, 401);
    assert.equal(calls, 0);
    const preview = await post('/chat/preview', messages);
    assert.equal(preview.status, 200);
    const previewId = preview.body.previewId;
    assert.ok(previewId);
    assert.equal(reader.list('tasks').length, 0);
    assert.equal(reader.list('decisions').length, 0);
    assert.equal((await post('/tasks/confirm', { previewId, confirmed: false })).status, 400);
    assert.equal((await post('/tasks/confirm', { previewId, confirmed: true, draft: {} })).status, 400);
    assert.equal((await post('/tasks/confirm', { previewId, confirmed: true })).status, 201);
    assert.equal(reader.get('tasks', 'T-01')?.title, '合成任务');
    assert.equal(reader.get('decisions', 'D-01')?.title, '合成决策');
    assert.equal((await post('/tasks/confirm', { previewId, confirmed: true })).status, 400);
    draft = intakeFixture('T-02', 'D-02');
    draft.decisions.push(intakeFixture('unused', 'D-01').decisions[0]);
    const conflicting = await post('/chat/preview', messages);
    assert.equal(conflicting.status, 200);
    assert.equal((await post('/tasks/confirm', { previewId: conflicting.body.previewId, confirmed: true })).status, 400);
    assert.equal(reader.get('tasks', 'T-02'), undefined);
    assert.equal(reader.get('decisions', 'D-02'), undefined);
    draft.tasks[0].dependsOn.push('T-02');
    assert.equal((await post('/chat/preview', messages)).status, 400);
  } finally {
    await new Promise<void>((done, fail) => server.close(error => error ? fail(error) : done()));
    reader.close();
    ledger.close();
    await rm(dir, { recursive: true, force: true });
  }
});

/** 从真实回环入口验证暂停、授权和候选合并都不会被请求体绕过。 */
test('流水线 HTTP 暂停和合并不产生执行授权', async () => {
  let approveRun = false;
  let approveMerge = false;
  let executed = 0;
  let merged = 0;
  const runner = new PipelineRunner([task], 8, 0, mock({
    consumeApproval: async ({ kind }) => kind === 'run' ? approveRun : kind === 'merge' ? approveMerge : true,
    execute: async () => { executed++; return { value: candidateSha, used: 1 }; },
    merge: async () => { merged++; return candidateSha; },
  }));
  const token = 'test-fixture-token-for-local-pipeline';
  const server = createLocalServer(0, token, undefined, runner).listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    /** 固定 Bearer，只允许在测试中选择来源及 JSON。 */
    async function post(path: string, body: unknown, origin = base) {
      const response = await fetch(base + '/pipeline/' + path, {
        method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', origin },
        body: JSON.stringify(body),
      });
      await response.text();
      return response.status;
    }
    const runId = runner.id;
    const taskRequest = { runId, taskId: task.id };
    assert.equal(await post('start', taskRequest, 'http://example.invalid'), 403);
    assert.equal(await post('start', { ...taskRequest, argv: ['not-accepted'] }), 400);
    assert.ok(await post('start', { ...taskRequest, runId: '00000000-0000-4000-8000-000000000000' }) >= 400);
    assert.ok(await post('start', taskRequest) >= 400);
    assert.equal(executed, 0);
    approveRun = true;
    assert.ok(await post('pause', { runId }) < 300);
    assert.ok(await post('start', taskRequest) >= 400);
    assert.equal(executed, 0);
    assert.ok(await post('resume', { runId }) < 300);
    assert.ok(await post('start', taskRequest) < 300);
    assert.equal(executed, 1);
    assert.equal(runner.snapshot().tasks[0]?.status, 'READY_TO_MERGE');
    assert.ok(await post('start', taskRequest) >= 400);
    assert.ok(await post('merge', taskRequest) >= 400);
    assert.equal(merged, 0);
    approveMerge = true;
    assert.ok(await post('merge', taskRequest) < 300);
    assert.equal(merged, 1);
  } finally {
    await new Promise<void>((done, fail) => server.close(error => error ? fail(error) : done()));
  }
});


/** 等待中的任务不会被停止，后续派发仍被暂停开关拦截。 */
test('暂停不伪装成取消已启动任务', async () => {
  let executions = 0;
  let entered!: () => void;
  let release!: () => void;
  const entering = new Promise<void>(resolve => { entered = resolve; });
  const continueFirst = new Promise<void>(resolve => { release = resolve; });
  const next = { ...task, id: 'other' };
  const runner = new PipelineRunner([task, next], 6, 0, mock({
    execute: async () => {
      executions++;
      if (executions === 1) {
        entered();
        await continueFirst;
      }
      return { value: candidateSha, used: 1 };
    },
  }));
  const first = runner.run(task.id);
  await entering;
  runner.setPaused(true);
  assert.equal(runner.snapshot().busy, true);
  assert.equal(await runner.run(next.id), false);
  release();
  assert.equal(await first, true);
  assert.equal(await runner.run(next.id), false);
  assert.equal(executions, 1);
  runner.setPaused(false);
  assert.equal(await runner.run(next.id), true);
});

// 回归测试 1：验证未注入 PipelineRunner 时，工作台 HTTP 写接口默认关闭（返回 503）且读接口在正常令牌授权下仍可用。
test('未注入 runner 时写接口返回 503，读接口仍正常响应', async () => {
  const token = 'wb04_local_token_0123456789abcdef';
  const server = createLocalServer(0, token);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  const authHeaders = { Authorization: `Bearer ${token}` };

  try {
    // 正常授权路径下，只读接口应全部可用并返回初始只读快照
    for (const readPath of ['/profiles', '/skills', '/tasks']) {
      const res = await fetch(`${baseUrl}${readPath}`, { headers: authHeaders });
      assert.equal(res.status, 200, `GET ${readPath} 应返回 200`);
    }

    const pipelineRes = await fetch(`${baseUrl}/pipeline`, { headers: authHeaders });
    assert.equal(pipelineRes.status, 200);
    const snapshot = (await pipelineRes.json()) as {
      runId: string;
      paused: boolean;
      busy: boolean;
      tasks: unknown[];
    };
    assert.equal(snapshot.paused, false);
    assert.equal(snapshot.busy, false);
    assert.deepEqual(snapshot.tasks, []);

    const eventsRes = await fetch(`${baseUrl}/pipeline/events`, { headers: authHeaders });
    assert.equal(eventsRes.status, 200);
    assert.match(eventsRes.headers.get('content-type') ?? '', /^text\/event-stream/i);
    const sseText = await eventsRes.text();
    assert.match(sseText, /event: state\ndata: /);
    assert.ok(sseText.includes(snapshot.runId));

    // 所有流水线写接口在未注入 runner 时必须返回 503，拒绝写入
    const writeCases: Array<{ path: string; body: Record<string, string> }> = [
      { path: '/pipeline/start', body: { runId: snapshot.runId, taskId: task.id } },
      { path: '/pipeline/merge', body: { runId: snapshot.runId, taskId: task.id } },
      { path: '/pipeline/pause', body: { runId: snapshot.runId } },
      { path: '/pipeline/resume', body: { runId: snapshot.runId } },
    ];
    for (const { path, body } of writeCases) {
      const res = await fetch(`${baseUrl}${path}`, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 503, `POST ${path} 未注入 runner 时应返回 503`);
    }

    // 确认失败的写请求未改变内部默认快照状态
    const afterRes = await fetch(`${baseUrl}/pipeline`, { headers: authHeaders });
    assert.equal(afterRes.status, 200);
    const afterSnapshot = (await afterRes.json()) as { paused: boolean };
    assert.equal(afterSnapshot.paused, false);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

// 回归测试 2：验证人工批准失败后立即阻塞且不触发门禁/审查/合并，后续重复启动与晚到 merge 请求均不产生副作用动作。
test('gate 阶段人工批准失败后进入阻塞，重复调用与晚到 merge 均不触发后续动作', async () => {
  const rootTask = { ...task, dependsOn: [] };
  const approvals: string[] = [];
  let executeCalls = 0;
  let gateCalls = 0;
  let reviewCalls = 0;
  let mergeCalls = 0;

  // 构造仅在 gate 阶段拒绝审批、对晚到 merge 审批返回 true 的受信服务替身
  const services = mock({
    ceiling: () => 10,
    consumeApproval: async (req: { kind: string }) => {
      approvals.push(req.kind);
      return req.kind !== 'gate';
    },
    execute: async () => {
      executeCalls += 1;
      return { value: candidateSha, used: 1 };
    },
    gate: async () => {
      gateCalls += 1;
      return { value: { ok: true, baselineSha, candidateSha }, used: 0 };
    },
    review: async () => {
      reviewCalls += 1;
      return { value: { ok: true }, used: 1 };
    },
    merge: async () => {
      mergeCalls += 1;
      return candidateSha;
    },
  });

  const runner = new PipelineRunner([rootTask], 100, 1, services);

  // 首次运行在 gate 人工批准失败处终止，进入 BLOCKED_MANUAL，不调用 gate/review/merge
  assert.equal(await runner.run(rootTask.id), false);
  assert.deepEqual(approvals, ['run', 'execute', 'gate']);
  assert.equal(executeCalls, 1);
  assert.equal(gateCalls, 0);
  assert.equal(reviewCalls, 0);
  assert.equal(mergeCalls, 0);
  assert.equal(runner.snapshot().tasks[0]?.status, 'BLOCKED_MANUAL');

  // 重复 run 与晚到 merge 直接被状态机拒绝，不再次消耗审批也不触发任何动作
  assert.equal(await runner.run(rootTask.id), false);
  assert.equal(await runner.merge(rootTask.id), false);

  // 通过注入 runner 的本地 HTTP 正常授权路径再次发起重复 start / 晚到 merge 应返回 409，pause/resume 仍正常可用
  const token = 'wb04_local_token_fedcba9876543210';
  const server = createLocalServer(0, token, undefined, runner);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  const jsonHeaders = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };

  try {
    const startRes = await fetch(`${baseUrl}/pipeline/start`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ runId: runner.id, taskId: rootTask.id }),
    });
    assert.equal(startRes.status, 409);

    const mergeRes = await fetch(`${baseUrl}/pipeline/merge`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ runId: runner.id, taskId: rootTask.id }),
    });
    assert.equal(mergeRes.status, 409);

    const pauseRes = await fetch(`${baseUrl}/pipeline/pause`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ runId: runner.id }),
    });
    assert.equal(pauseRes.status, 200);
    assert.equal(((await pauseRes.json()) as { paused: boolean }).paused, true);

    const resumeRes = await fetch(`${baseUrl}/pipeline/resume`, {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({ runId: runner.id }),
    });
    assert.equal(resumeRes.status, 200);
    assert.equal(((await resumeRes.json()) as { paused: boolean }).paused, false);

    // 确认整个过程中无任何额外审批或执行/门禁/审查/合并副作用
    assert.deepEqual(approvals, ['run', 'execute', 'gate']);
    assert.equal(executeCalls, 1);
    assert.equal(gateCalls, 0);
    assert.equal(reviewCalls, 0);
    assert.equal(mergeCalls, 0);
    assert.equal(runner.snapshot().tasks[0]?.status, 'BLOCKED_MANUAL');
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
