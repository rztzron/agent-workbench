// 职责：仅用临时合成仓库验证工作区、授权门禁和进程树超时契约。
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { GitCliWorktreeManager } from '../src/git/worktree-manager.js';
import { DeterministicGate, type GateRequest, type TrustedGateHost } from '../src/orchestrator/deterministic-gate.js';

/** 在受信任的合成仓库中准备固定基线和候选。 */
async function fixture() {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'wb-02-'));
  const repositoryRoot = join(root, 'repo');
  const path = join(root, 'task');
  const branch = 'wb/task';
  await mkdir(repositoryRoot);
  /** 执行仅用于合成数据的 Git 命令。 */
  const git = (cwd: string, ...args: string[]) =>
    promisify(execFile)('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
      cwd, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    }).then(({ stdout }) => stdout.trim());
  try {
    await git(repositoryRoot, 'init', '-q', '-b', 'fixture');
    await git(repositoryRoot, 'config', 'user.name', 'Fixture');
    await git(repositoryRoot, 'config', 'user.email', 'fixture@example.invalid');
    await writeFile(join(repositoryRoot, 'old.txt'), 'baseline\n');
    await writeFile(join(repositoryRoot, '.gitignore'), '*.ignored\n');
    await git(repositoryRoot, 'add', '.');
    await git(repositoryRoot, 'commit', '-qm', 'baseline');
    await git(repositoryRoot, 'branch', 'target');
    const baselineSha = await git(repositoryRoot, 'rev-parse', 'HEAD');
    const worktrees = new GitCliWorktreeManager();
    const create = { repositoryRoot, path, branch, baselineSha };
    await worktrees.create(create);
    await worktrees.create(create);
    await rename(join(path, 'old.txt'), join(path, 'new.txt'));
    await git(path, 'add', '-A');
    await git(path, 'commit', '-qm', 'rename');
    const candidateSha = await git(path, 'rev-parse', 'HEAD');
    const request: GateRequest = { ...create, profileId: 'fixture', candidateSha,
      fileWhitelist: ['*.txt'], verifyCommands: [['fixture-check']], timeoutMs: 200 };
    return { root, create, git, worktrees, request };
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}

/** 验证改名两端、工作目录污染、批准绑定和引用更新。 */
test('固定候选的白名单、独立批准和合并清理', async () => {
  const { root, request, create, git, worktrees } = await fixture();
  try {
    assert.deepEqual((await worktrees.inspect({ ...request, fileWhitelist: ['new.txt'] })).violations, ['old.txt']);
    await assert.rejects(worktrees.inspect({ ...request, fileWhitelist: ['../*.txt'] }));
    await assert.rejects(worktrees.inspect(request, 12), /审查 diff 超出字节上限/u);
    assert.deepEqual(await worktrees.inspect(request, 0), { diff: '', violations: [] });
    let calls = 0;
    const gate = new DeterministicGate(worktrees, {
      approved: async () => request,
      run: async () => {
        calls++;
        return { exitCode: 0, timedOut: false, stderr: Buffer.alloc(0) };
      },
    });
    await writeFile(join(request.path, 'artifact.ignored'), '');
    await writeFile(join(request.path, 'new.txt'), 'staged');
    await git(request.path, 'add', 'new.txt');
    assert.deepEqual(await gate.run(request), {
      ok: false, stage: 'whitelist', violations: ['artifact.ignored', 'new.txt'], stderr: '',
    });
    await git(request.path, 'restore', '--staged', '--worktree', 'new.txt');
    await rm(join(request.path, 'artifact.ignored'));
    assert.equal((await gate.run({ ...request, verifyCommands: [['different']] })).ok, false);
    assert.equal(calls, 0);
    assert.deepEqual(await gate.run(request), {
      ok: true, baselineSha: request.baselineSha, candidateSha: request.candidateSha, tokens: 0,
    });
    const merge = { ...request, targetBranch: 'target', approvalId: 'fixture-approval' };
    assert.equal((await worktrees.checkMerge(merge)).clean, true);
    await assert.rejects(worktrees.mergeApproved({ ...merge, approvalId: '' }));
    assert.deepEqual(await worktrees.mergeApproved(merge), { mergedSha: request.candidateSha,
      cleanup: { status: 'complete' } });
    assert.equal(await git(request.repositoryRoot, 'rev-parse', 'target'), request.candidateSha);
    assert.equal(await git(request.repositoryRoot, 'branch', '--list', create.branch), '');
    await assert.rejects(worktrees.isClean(request.path));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/** 用可信 Python 夹具测试超时后终止同一 POSIX 进程组。 */
const runFixture: TrustedGateHost['run'] = ({ cwd, timeoutMs }) =>
  new Promise((done, fail) => {
    const child = execFile('/usr/bin/setsid', ['/usr/bin/python3', '-c', `
import os
import time
if os.fork() == 0:
    time.sleep(1.8)
    with open('late.txt', 'w'):
        pass
    os._exit(0)
os.write(2, b'fixture timeout')
time.sleep(10)
    `], { cwd, env: {}, encoding: 'buffer' }, (error, _stdout, stderr) => {
      clearTimeout(timer);
      if (!timedOut) return fail(error ?? new Error('夹具提前结束'));
      done({ exitCode: null, timedOut, stderr });
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
    }, timeoutMs);
  });

/** 验证超时摘要、输出字节上限和顺序短路。 */
test('运行器超时后门禁截断摘要并停止', async () => {
  const { root, request, worktrees } = await fixture();
  try {
    const proposed = { ...request, timeoutMs: 1000, verifyCommands: [['fixture-timeout'], ['must-not-run']] };
    let count = 0;
    const gate = new DeterministicGate(worktrees, {
      approved: async () => proposed,
      run: async invocation => {
        count++;
        return runFixture(invocation);
      },
    }, 7);
    assert.deepEqual(await gate.run(proposed), {
      ok: false, stage: 'verify', commandIndex: 0, exitCode: null, timedOut: true, stderr: 'fixture',
    });
    assert.equal(count, 1);
    await delay(2000);
    assert.equal(await worktrees.isClean(request.path), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/** 在仓库根签出目标后，复核脏文件和操作状态，再同步更新引用、索引和文件。 */
test('仓库根签出的目标仅在干净且空闲时快进', async () => {
  const { root, request, git, worktrees } = await fixture();
  const { repositoryRoot, baselineSha, candidateSha } = request;
  const merge = { ...request, targetBranch: 'target', approvalId: 'fixture-approval' };
  try {
    const other = join(root, 'other');
    await git(repositoryRoot, 'worktree', 'add', other, 'target');
    assert.deepEqual(await worktrees.checkMerge(merge), { clean: false });
    await git(repositoryRoot, 'worktree', 'remove', other);
    await git(repositoryRoot, 'switch', 'target');
    assert.deepEqual(await worktrees.checkMerge(merge), { clean: true });
    const dirty = join(repositoryRoot, 'local.ignored');
    await writeFile(dirty, 'local\n');
    assert.deepEqual(await worktrees.checkMerge(merge), { clean: false });
    await assert.rejects(worktrees.mergeApproved(merge), /目标工作区/u);
    assert.equal(await git(repositoryRoot, 'rev-parse', 'HEAD'), baselineSha);
    assert.equal(await readFile(dirty, 'utf8'), 'local\n');
    await rm(dirty);
    const marker = join(repositoryRoot, '.git', 'MERGE_HEAD');
    await writeFile(marker, candidateSha + '\n');
    assert.deepEqual(await worktrees.checkMerge(merge), { clean: false });
    await rm(marker);
    assert.deepEqual(await worktrees.mergeApproved(merge), {
      mergedSha: candidateSha, cleanup: { status: 'complete' },
    });
    assert.equal(await git(repositoryRoot, 'symbolic-ref', 'HEAD'), 'refs/heads/target');
    assert.equal(await git(repositoryRoot, 'rev-parse', 'HEAD'), candidateSha);
    assert.equal(await git(repositoryRoot, 'status', '--porcelain'), '');
    assert.equal(await readFile(join(repositoryRoot, 'new.txt'), 'utf8'), 'baseline\n');
    await assert.rejects(readFile(join(repositoryRoot, 'old.txt')), { code: 'ENOENT' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/** 用引用锁制造目录已移除但分支清理失败的状态，并验证可以补清理。 */
test('合入后的引用清理失败可重试', async () => {
  const { root, create, request, git, worktrees } = await fixture();
  const { repositoryRoot, path, candidateSha, baselineSha } = request;
  const { branch } = create;
  const ref = 'refs/heads/' + branch;
  const lock = join(repositoryRoot, '.git', ref + '.lock');
  try {
    await writeFile(lock, '');
    assert.deepEqual(await worktrees.mergeApproved({
      ...request, targetBranch: 'target', approvalId: 'fixture-approval',
    }), { mergedSha: candidateSha, cleanup: { status: 'pending', path } });
    assert.equal(await git(repositoryRoot, 'rev-parse', 'target'), candidateSha);
    assert.equal(await git(repositoryRoot, 'rev-parse', ref), candidateSha);
    await assert.rejects(readFile(join(path, 'new.txt')), { code: 'ENOENT' });
    await rm(lock);
    await git(repositoryRoot, 'update-ref', ref, baselineSha, candidateSha);
    await assert.rejects(worktrees.retryCleanup(path));
    assert.equal(await git(repositoryRoot, 'rev-parse', ref), baselineSha);
    await git(repositoryRoot, 'update-ref', ref, candidateSha, baselineSha);
    await worktrees.retryCleanup(path);
    assert.equal(await git(repositoryRoot, 'branch', '--list', branch), '');
    assert.equal(await git(repositoryRoot, 'rev-parse', 'target'), candidateSha);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
