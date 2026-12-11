// 职责：覆盖严格协议、依赖约束及七张 SQLite 账本的跨连接持久化。
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { StateRecords } from '../src/ports/index.js';
import { parseProjectConfig } from '../src/protocol/project-config.js';
import { reviewVerdictSchema, taskCardSchema } from '../src/protocol/schemas.js';
import { validateTaskDag } from '../src/protocol/types.js';
import { SqliteStateStore } from '../src/storage/sqlite-store.js';

const now = '2026-01-01T00:00:00Z';
const binding = { kind: 'local', driverId: 'local', skillIds: [] } as const;
const stage = { ...binding, skillIds: [] };
const fixtures: StateRecords = {
  decisions: { id: 'D-1', title: '决策', content: '内容', createdAt: now },
  tasks: {
    id: 'T-1', title: '任务', description: '内容', dependsOn: [], fileWhitelist: ['src/**'],
    verifyCommands: [{ executable: 'pnpm', args: ['test'], timeoutMs: 1000 }],
    maxRetries: 3, maxTokenBudget: 1000, maxCostUsd: 1,
  },
  pipeline_profiles: {
    id: 'profile', name: '本地方案', stages: { plan: stage, execute: stage, gate: stage, review: stage },
  },
  runs: {
    id: 'run', profileId: 'profile', status: 'PENDING', createdAt: now,
    maxRetries: 3, maxTokenBudget: 1000, maxCostUsd: 1,
  },
  run_steps: {
    id: 'step', runId: 'run', taskId: 'T-1', stage: 'review', status: 'FAILED',
    attempt: 0, baselineSha: 'a'.repeat(40), candidateSha: 'b'.repeat(40),
    verdict: { verdict: 'REJECT', issues: [{ message: '需要修正' }] },
  },
  bugs: { id: 'bug', runStepId: 'step', issue: { message: '需要修正' }, status: 'OPEN' },
  token_ledger: { id: 'usage', runStepId: 'step', createdAt: now, usage: { kind: 'unknown' } },
};

/** 验证示例配置、嵌套未知字段、命令与结论的约束。 */
function checkProtocols(): void {
  const config = parseProjectConfig(readFileSync(new URL('../../../.workbench.example.json', import.meta.url), 'utf8'));
  assert.equal(config.decisionPrefix, 'D-');
  assert.throws(() => parseProjectConfig(JSON.stringify({
    ...config, commentConvention: { ...config.commentConvention, extra: true },
  })));
  assert.equal(taskCardSchema.safeParse({ ...fixtures.tasks, fileWhitelist: ['src/../private'] }).success, false);
  assert.equal(taskCardSchema.safeParse({ ...fixtures.tasks, verifyCommands: ['pnpm test'] }).success, false);
  assert.equal(taskCardSchema.safeParse({ ...fixtures.tasks, id: '../other' }).success, false);
  assert.equal(reviewVerdictSchema.safeParse({ verdict: 'REJECT', issues: [] }).success, false);
}

const child = { ...fixtures.tasks, id: 'T-2', dependsOn: ['T-1'] };

/** 验证拓扑顺序、重复任务、重复依赖、未知依赖及自环。 */
function checkDag(): void {
  assert.deepEqual(validateTaskDag([child, fixtures.tasks]), [fixtures.tasks, child]);
  assert.throws(() => validateTaskDag([child]), /未知依赖/);
  assert.throws(() => validateTaskDag([child, child]), /重复任务/);
  assert.throws(() => validateTaskDag([fixtures.tasks, { ...child, dependsOn: ['T-1', 'T-1'] }]), /重复依赖/);
  assert.throws(() => validateTaskDag([{ ...child, dependsOn: ['T-2'] }]), /环路/);
}

/** 对真实临时数据库执行写入、异常回滚、重开、更新及删除。 */
function checkStore(): void {
  const directory = mkdtempSync(join(tmpdir(), 'workbench-test-'));
  const filename = join(directory, 'ledger.sqlite');
  const tables = Object.keys(fixtures) as (keyof StateRecords)[];
  let store: SqliteStateStore | undefined;
  try {
    const initial = store = new SqliteStateStore(filename);
    for (const table of tables) initial.put(table, fixtures[table]);
    initial.putTasks([child]);
    assert.throws(() => initial.putTasks([{ ...fixtures.tasks, dependsOn: ['T-2'] }]), /环路/);
    assert.throws(() => initial.delete('tasks', 'T-1'), /未知依赖/);
    const withCredential = { ...fixtures.pipeline_profiles, apiKey: 'test-placeholder' };
    assert.throws(() => initial.put('pipeline_profiles', withCredential));
    initial.close();
    store = undefined;

    const reopened = store = new SqliteStateStore(filename);
    for (const table of tables) {
      assert.deepEqual(reopened.get(table, fixtures[table].id), fixtures[table]);
    }
    assert.deepEqual(reopened.list('tasks'), [fixtures.tasks, child]);
    reopened.put('decisions', { ...fixtures.decisions, title: '更新' });
    assert.equal(reopened.get('decisions', 'D-1')?.title, '更新');
    assert.equal(reopened.delete('tasks', child.id), true);
    for (const table of [...tables].reverse()) {
      assert.equal(reopened.delete(table, fixtures[table].id), true);
      assert.equal(reopened.delete(table, fixtures[table].id), false);
      assert.deepEqual(reopened.list(table), []);
    }
  } finally {
    store?.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

/** 确认公开端口只引用领域类型，不直接依赖第三方 SDK。 */
function checkPortImports(): void {
  const path = new URL('../src/ports/index.ts', import.meta.url);
  const declarations = readFileSync(path, 'utf8');
  const modules = [...declarations.matchAll(/from\s+['"]([^'"]+)['"]/g)];
  assert.deepEqual(modules.map(
    // 提取并核对模块引用字符串。
    (entry) => entry[1],
  ), ['../protocol/types.js']);
}

test('严格协议', checkProtocols);
test('端口无第三方 SDK 引用', checkPortImports);
test('任务依赖图', checkDag);
test('SQLite 七表跨连接持久化及 CRUD', checkStore);
