// 职责：用离线 SDK、隔离宿主替身和临时文件验证 WB-03。
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { z } from 'zod';
import { cliPresets } from '../src/drivers/cli-presets.js';
import { createProvider, createSdkFactories } from '../src/drivers/provider-factory.js';
import { OpenAICompatibleProvider } from '../src/drivers/openai-compatible-provider.js';
import { TemplateCliDriver, type CliInvocation } from '../src/drivers/template-cli-driver.js';
import { SkillRegistry } from '../src/skills/skill-registry.js';

test('CLI 仅在批准固定计划后交付执行，流式输出及超时结果由宿主提供', async () => {
  let approved: CliInvocation | undefined;
  let allow = false;
  let treeCleaned = false;
  const chunks: string[] = [];
  const driver = new TemplateCliDriver(cliPresets.codex, {
    async approve(plan) { approved = plan; return allow; },
  }, {
    async run(plan, output) {
      assert.equal(plan, approved);
      assert.ok(Object.isFrozen(plan) && Object.isFrozen(plan.args));
      assert.equal(plan.stdinContext, true);
      output('stdout', 'first');
      await Promise.resolve();
      output('stderr', 'second');
      treeCleaned = true;
      return { exitCode: null, timedOut: true };
    },
  });
  const request = { worktreePath: '/synthetic', context: '--untrusted',
    command: { executable: 'codex', args: ['exec', '-'], timeoutMs: 50 },
    onOutput: (stream: string, chunk: string) => chunks.push(stream + '/' + chunk) };
  await assert.rejects(driver.execute({ ...request, command: { ...request.command, args: ['exec', '--bad'] } }), /模板/);
  assert.equal(approved, undefined);
  await assert.rejects(driver.execute(request), /批准/);
  assert.deepEqual(chunks, []);
  allow = true;
  assert.deepEqual(await driver.execute(request), { exitCode: null, timedOut: true });
  assert.deepEqual(chunks, ['stdout/first', 'stderr/second']);
  assert.equal(treeCleaned, true);
});

const request = { messages: [{ role: 'user' as const, content: 'synthetic' }], timeoutMs: 1000 };
const schema = z.object({ ok: z.boolean() });

test('OpenAI 一次纠偏并累加两次可信用量', async () => {
  let calls = 0;
  let signal: AbortSignal | undefined;
  const provider = new OpenAICompatibleProvider({
    model: 'test', apiKey: 'fake', baseURL: 'https://example.invalid', calculateCost: () => 0.25,
  }, options => {
    assert.deepEqual(options, { apiKey: 'fake', baseURL: 'https://example.invalid' });
    return { chat: { completions: { async create(body, options) {
      assert.equal(body.response_format?.type, 'json_object');
      assert.equal(body.messages.length, calls + 1);
      if (signal) assert.equal(options.signal, signal);
      signal = options.signal;
      calls++;
      return { choices: [{ message: { content: calls === 1 ? 'bad JSON' : '{"ok":true}' } }],
        usage: { prompt_tokens: calls, completion_tokens: 3 } };
    } } } };
  });
  assert.deepEqual(await provider.generateStructured(request, schema), {
    text: '{"ok":true}', structured: { ok: true },
    usage: { kind: 'measured', inputTokens: 3, outputTokens: 6, costUsd: 0.5 },
  });
  assert.equal(calls, 2);
});

test('Gemini 映射消息和 JSON 配置，缺少可信成本返回 unknown，校验失败至多重试一次', async () => {
  let calls = 0;
  const provider = createProvider({ kind: 'gemini', model: 'test', apiKey: 'fake' }, {
    openaiCompatible: () => { throw new Error('unexpected factory'); },
    gemini: () => ({ models: { async generateContent(body) {
      assert.equal(body.config.systemInstruction?.parts[0]?.text, 'system');
      assert.equal(body.contents[0]?.role, 'model');
      assert.equal(body.config.responseMimeType, 'application/json');
      return { text: ++calls === 1 ? '{"ok":true}' : '{"ok":1}',
        usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 3 } };
    } } }),
  });
  const input = { ...request, output: 'json' as const, messages: [
    { role: 'system' as const, content: 'system' }, { role: 'assistant' as const, content: 'previous' },
    ...request.messages,
  ] };
  assert.deepEqual(await provider.complete(input), {
    text: '{"ok":true}', structured: { ok: true }, usage: { kind: 'unknown' },
  });
  await assert.rejects(provider.generateStructured(input, schema), /结构化/);
  assert.equal(calls, 3);
});

test('纠偏沿用单一期限，取消 SDK 且隐藏私密错误', async () => {
  let calls = 0;
  let active: AbortSignal | undefined;
  const provider = new OpenAICompatibleProvider({ model: 'test', apiKey: 'fake' }, () => ({
    chat: { completions: { async create(_body, { signal }) {
      active = signal;
      if (++calls === 1) return { choices: [{ message: { content: '{}' } }] };
      return new Promise(() => {});
    } } },
  }));
  await assert.rejects(provider.generateStructured({ ...request, timeoutMs: 40 }, schema), /超时/);
  assert.equal(calls, 2);
  assert.equal(active?.aborted, true);
  const failing = new OpenAICompatibleProvider({ model: 'test', apiKey: 'fake' }, () => ({
    chat: { completions: { async create() { throw new Error('secret'); } } },
  }));
  await assert.rejects(failing.complete(request), { message: '模型请求失败' });
});

test('技能递归扫描、字节预算、重复 ID、超长和符号链接', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wb03-skills-'));
  try {
    const nested = join(root, 'nested');
    await mkdir(nested);
    const body = '---\nname: sample\ndescription: "合成技能"\nlicense: MIT\nmetadata:\n  author: fixture\n---\n--untrusted\n';
    await writeFile(join(nested, 'SKILL.md'), body);
    const registry = new SkillRegistry();
    assert.deepEqual(await registry.discover([root]), [{ id: 'sample', name: 'sample', description: '合成技能' }]);
    assert.deepEqual(await registry.assemble(['sample'], Buffer.byteLength(body)), [body]);
    await assert.rejects(registry.assemble(['sample'], Buffer.byteLength(body) - 1), /预算/);
    await assert.rejects(registry.discover([root, nested]), /重复/);
    await writeFile(join(root, 'SKILL.md'), 'a'.repeat(65_537));
    await assert.rejects(registry.discover([root]), /大小/);
    await symlink(nested, join(root, 'alias'));
    await assert.rejects(registry.discover([join(root, 'alias')]));
    await assert.rejects(registry.discover([join(root, 'alias', '..', 'alias')]));
    assert.deepEqual(await registry.assemble(['sample'], Buffer.byteLength(body)), [body]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});


/** 让两套真实 SDK 请求离线传输替身，验证序列化及用量映射而不触网。 */
test('两套官方 SDK 使用假 HTTP 传输并禁止隐式重试与重定向', async () => {
  const calls: string[] = [];
  const transport: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    const host = new URL(req.url).hostname;
    calls.push(host);
    assert.equal(req.redirect, 'error');
    const body = await req.json();
    assert.equal(body.model ?? decodeURIComponent(new URL(req.url).pathname).includes('unit-model'), host === 'api.openai.com' ? 'unit-model' : true);
    if (host === 'api.openai.com') {
      assert.equal(body.max_completion_tokens, 4096);
      return Response.json({ choices: [{ message: { content: '{"ok":true}' } }],
        usage: { prompt_tokens: 2, completion_tokens: 3 } });
    }
    assert.equal(host, 'generativelanguage.googleapis.com');
    assert.equal(body.generationConfig.responseMimeType, 'application/json');
    return Response.json({ candidates: [{ content: { role: 'model', parts: [{ text: '{"ok":true}' }] } }],
      usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 3 } });
  };
  const factories = createSdkFactories(transport);
  for (const kind of ['openai-compatible', 'gemini'] as const) {
    const provider = createProvider({ kind, model: 'unit-model', apiKey: 'dummy-test-key',
      calculateCost: () => 0.1 }, factories);
    assert.deepEqual(await provider.generateStructured(request, schema), {
      text: '{"ok":true}', structured: { ok: true },
      usage: { kind: 'measured', inputTokens: 2, outputTokens: 3, costUsd: 0.1 },
    });
  }
  assert.deepEqual(calls, ['api.openai.com', 'generativelanguage.googleapis.com']);
  let requests = 0;
  const failure = createSdkFactories(async () => {
    requests++;
    return Response.json({ error: { message: 'fixture' } }, { status: 503 });
  });
  for (const kind of ['openai-compatible', 'gemini'] as const) {
    const provider = createProvider({ kind, model: 'unit-model', apiKey: 'dummy-test-key' }, failure);
    await assert.rejects(provider.complete(request), /模型请求失败/);
  }
  assert.equal(requests, 2);
});
