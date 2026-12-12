// 职责：创建和验证任务 worktree，绑定候选提交并执行经授权的快进合并。
import { execFile } from 'node:child_process';
import { lstat, realpath } from 'node:fs/promises';
import { delimiter, basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { IWorktreeManager } from '../ports/index.js';
import { assertVisibleIndex, dirtyPaths, records, whitelistViolations } from './whitelist-guard.js';

type Create = Parameters<IWorktreeManager['create']>[0];
type Merge = Parameters<IWorktreeManager['checkMerge']>[0];
type Inspect = Parameters<IWorktreeManager['inspect']>[0];
type Remove = Parameters<IWorktreeManager['remove']>[0];
const gitEnv = {
  PATH: ['/usr/bin', '/bin'].join(delimiter), LANG: 'C', GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1',
  GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_ALLOW_PROTOCOL: '',
  GIT_ATTR_NOSYSTEM: '1',
};

/** 执行有界 Git 命令，并在超时或缓冲区超限时终止子进程。 */
function git(cwd: string, args: string[]): Promise<Buffer> {
  return new Promise((done, fail) => {
    execFile('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
      '-c', 'core.ignoreStat=false', '-c', 'core.untrackedCache=false',
      '-c', 'submodule.recurse=false', ...args], {
      cwd, env: gitEnv, encoding: 'buffer', timeout: 30_000, killSignal: 'SIGKILL',
      maxBuffer: 16 * 1024 * 1024,
    }, (error, stdout) => error ? fail(error) : done(stdout));
  });
}

/** 验证规范的绝对目录路径以及真实目录。 */
async function directory(path: string): Promise<string> {
  if (!isAbsolute(path) || resolve(path) !== path || await realpath(path) !== path ||
      !(await lstat(path)).isDirectory()) throw new Error('目录路径必须规范且不能经过符号链接');
  return path;
}

/** 验证完整对象 ID，拒绝 Git 表达式。 */
function sha(value: string): void {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(value)) throw new Error('需要完整提交 SHA');
}

/** 验证对象确为指定提交。 */
async function commit(path: string, value: string): Promise<void> {
  sha(value);
  if ((await git(path, ['rev-parse', '--verify', value + '^{commit}'])).toString().trim() !== value) {
    throw new Error('对象不是指定提交');
  }
}

/** 限制分支命名，随后让 Git 检查 ref 格式。 */
async function branchRef(path: string, branch: string): Promise<string> {
  if (!/^[A-Za-z0-9_][A-Za-z0-9_./-]*$/u.test(branch)) throw new Error('分支名无效');
  const ref = 'refs/heads/' + branch;
  await git(path, ['check-ref-format', ref]);
  return ref;
}

/** 校验仓库根并拒绝可引入外部程序或改变索引语义的本地配置。 */
async function repository(path: string): Promise<void> {
  await directory(path);
  await directory(join(path, '.git'));
  const config = records(await git(path, ['config', '--local', '--no-includes', '--null', '--name-only', '--list']));
  if (config.some(key => !/^(?:core\.(?:repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode)|extensions\.objectformat|user\.(?:name|email)|remote\.[^.]+\.(?:url|fetch)|branch\.[^.]+\.(?:remote|merge))$/iu.test(key))) {
    throw new Error('仓库含有未支持的 Git 配置');
  }
  if ((await git(path, ['rev-parse', '--show-toplevel'])).toString() !== path + '\n') {
    throw new Error('需要 Git 工作区根目录');
  }
}

/** 检查目标路径是否已经存在，传播其他文件系统错误。 */
async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

export class GitCliWorktreeManager implements IWorktreeManager {
  private readonly pendingCleanup = new Map<string, { task: Create; expected: string; removed: boolean }>();
  private readonly owned = new Map<string, Create>();

  /** 验证任务登记以及 Git 中的实际目录、分支和提交。 */
  private async ownership(path: string, candidate?: string): Promise<Create> {
    const task = this.owned.get(path);
    if (!task) throw new Error('任务 worktree 未登记');
    await repository(task.repositoryRoot);
    await directory(path);
    const entries = (await git(task.repositoryRoot, ['worktree', 'list', '--porcelain', '-z']))
      .toString().split('\0\0').map(entry => entry.split('\0'));
    if (!entries.some(entry => entry[0] === 'worktree ' + path &&
      entry.includes('branch refs/heads/' + task.branch) &&
      (candidate === undefined || entry.includes('HEAD ' + candidate)))) {
      throw new Error('任务 worktree 登记不匹配');
    }
    const common = ['rev-parse', '--path-format=absolute', '--git-common-dir'];
    if (!(await git(path, common)).equals(await git(task.repositoryRoot, common)) ||
        (await git(path, ['rev-parse', '--show-toplevel'])).toString() !== path + '\n') {
      throw new Error('任务 worktree 仓库不匹配');
    }
    return task;
  }

  /** 从明确基线创建任务分支，同一管理器内重复请求复用已登记目录。 */
  async create(request: Create): Promise<void> {
    const { repositoryRoot, branch, path, baselineSha } = request;
    await repository(repositoryRoot);
    await commit(repositoryRoot, baselineSha);
    if (!/^wb\/[A-Za-z0-9][A-Za-z0-9_-]*$/u.test(branch) || basename(path) !== branch.slice(3) ||
        !isAbsolute(path) || resolve(path) !== path || /[\x00-\x1f\x7f]/u.test(path)) {
      throw new Error('任务分支或目录无效');
    }
    await directory(dirname(path));
    const fromRoot = relative(repositoryRoot, path);
    const toRoot = relative(path, repositoryRoot);
    if (!fromRoot.startsWith('..' + sep) || !toRoot.startsWith('..' + sep)) {
      throw new Error('任务目录须与目标仓库分离');
    }
    if (this.owned.has(path)) {
      const task = await this.ownership(path);
      if (task.branch !== branch || task.baselineSha !== baselineSha || task.repositoryRoot !== repositoryRoot) {
        throw new Error('任务目录已被其他请求占用');
      }
      return;
    }
    if (await exists(path)) throw new Error('任务目录已存在');
    const tree = records(await git(repositoryRoot, ['ls-tree', '-r', '-z', baselineSha]));
    if (tree.some(entry => !/^100(?:644|755) blob /u.test(entry))) {
      throw new Error('基线含有不支持的文件');
    }
    await git(repositoryRoot, ['worktree', 'add', '-b', branch, '--', path, baselineSha]);
    this.owned.set(path, { ...request });
    await this.ownership(path, baselineSha);
  }

  /** 恢复已由宿主登记的工作树；实际 Git 登记、候选与清洁度不匹配时拒绝接管。 */
  async recover(request: Create, candidateSha: string): Promise<void> {
    if (this.owned.has(request.path) || !/^wb\/[A-Za-z0-9][A-Za-z0-9_-]*$/u.test(request.branch) ||
        basename(request.path) !== request.branch.slice(3)) throw new Error('无法恢复任务目录');
    this.owned.set(request.path, { ...request });
    try {
      await this.ownership(request.path, candidateSha);
      await commit(request.path, request.baselineSha);
      await git(request.path, ['merge-base', '--is-ancestor', request.baselineSha, candidateSha]);
      if (!(await this.isClean(request.path))) throw new Error('工作树含有未记录改动');
    } catch (error) {
      this.owned.delete(request.path);
      throw error;
    }
  }

  /** 检查暂存区和工作目录，包括被忽略的文件。 */
  async isClean(path: string): Promise<boolean> {
    await this.ownership(path);
    const run = (args: string[]) => git(path, args);
    await assertVisibleIndex(run);
    return (await dirtyPaths(run)).length === 0;
  }

  /** 核查固定基线和候选后返回有界审查差异。 */
  async inspect({ path, baselineSha, candidateSha, fileWhitelist }: Inspect, maxBytes = 32_768, repositoryRoot?: string) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes > 1024 * 1024) {
      throw new Error('diff 字节上限无效');
    }
    sha(candidateSha);
    const task = await this.ownership(path, candidateSha);
    if (task.baselineSha !== baselineSha ||
        (repositoryRoot !== undefined && task.repositoryRoot !== repositoryRoot)) {
      throw new Error('任务仓库或基线不匹配');
    }
    const run = (args: string[]) => git(path, args);
    await commit(path, candidateSha);
    await run(['merge-base', '--is-ancestor', baselineSha, candidateSha]);
    await assertVisibleIndex(run);
    const violations = await whitelistViolations(run, baselineSha, candidateSha, fileWhitelist);
    if (violations.length || !maxBytes) return { diff: '', violations };
    const diff = await run(['diff', '--no-renames', '--no-ext-diff', '--no-textconv',
      '--no-color', baselineSha, candidateSha, '--']).catch((error: unknown) => {
      if ((error as { code?: unknown }).code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
        throw new Error('审查 diff 超出字节上限', { cause: error });
      }
      throw error;
    });
    if (diff.length > maxBytes) throw new Error('审查 diff 超出字节上限');
    return { diff: diff.toString(), violations };
  }

  /** 核查目标引用、签出位置、工作区状态和快进条件。 */
  private async mergeMode({ repositoryRoot, targetBranch, baselineSha, candidateSha }: Merge) {
    await repository(repositoryRoot);
    const target = await branchRef(repositoryRoot, targetBranch);
    await commit(repositoryRoot, baselineSha);
    await commit(repositoryRoot, candidateSha);
    const run = (args: string[]) => git(repositoryRoot, args);
    if ((await run(['rev-parse', '--symbolic-full-name', target])).toString().trim() !== target ||
        (await run(['rev-parse', '--verify', target])).toString().trim() !== baselineSha) return;
    const entries = records(await run(['worktree', 'list', '--porcelain', '-z']))
      .join('\0').split('\0\0').map(entry => entry.split('\0'));
    const checkedOut = entries.filter(entry => entry.includes('branch ' + target));
    const [entry] = checkedOut;
    if (entry) {
      if (checkedOut.length !== 1 || entry[0] !== 'worktree ' + repositoryRoot ||
          !entry.includes('HEAD ' + baselineSha) ||
          (await run(['rev-parse', '--verify', 'HEAD'])).toString().trim() !== baselineSha ||
          (await run(['symbolic-ref', 'HEAD'])).toString().trim() !== target) return;
    }
    for (const marker of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'REBASE_HEAD',
      'MERGE_AUTOSTASH', 'rebase-apply', 'rebase-merge', 'sequencer', 'BISECT_START', 'index.lock']) {
      if (await exists(join(repositoryRoot, '.git', marker))) return;
    }
    if (entry) {
      await assertVisibleIndex(run);
      if ((await dirtyPaths(run)).length) return;
    }
    try {
      await run(['merge-base', '--is-ancestor', baselineSha, candidateSha]);
    } catch (error) {
      if ((error as { code?: unknown }).code === 1) return;
      throw error;
    }
    return { target, checkedOut: Boolean(entry) };
  }

  /** 判断目标是否满足执行快进的条件。 */
  async checkMerge(request: Merge) {
    return { clean: Boolean(await this.mergeMode(request)) };
  }

  /** 复核后更新目标并独立报告清理状态，调用方须保证工作区独占。 */
  async mergeApproved(request: Merge & { approvalId: string }) {
    if (!request.approvalId.trim()) throw new Error('缺少经编排器验证的人工批准');
    const { repositoryRoot, targetBranch, baselineSha, candidateSha } = request;
    const matching = [];
    for (const task of this.owned.values()) {
      if (task.repositoryRoot !== repositoryRoot || task.baselineSha !== baselineSha) continue;
      if ((await git(repositoryRoot, ['rev-parse', '--verify', 'refs/heads/' + task.branch]))
        .toString().trim() === candidateSha) matching.push(task);
    }
    const task = matching[0];
    if (matching.length !== 1 || !task || task.branch === targetBranch) throw new Error('候选任务归属不唯一');
    await this.ownership(task.path, candidateSha);
    if (!(await this.isClean(task.path))) throw new Error('候选工作目录已变更');
    const mode = await this.mergeMode(request);
    if (!mode) throw new Error('目标工作区或基线不满足快进条件');
    if (mode.checkedOut) {
      await git(repositoryRoot, ['merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore', candidateSha]);
    } else {
      await git(repositoryRoot, ['update-ref', '-m', 'Workbench approved merge',
        mode.target, candidateSha, baselineSha]);
    }
    this.pendingCleanup.set(task.path, { task, expected: candidateSha, removed: false });
    try {
      await this.retryCleanup(task.path);
      return { mergedSha: candidateSha, cleanup: { status: 'complete' as const } };
    } catch {
      return { mergedSha: candidateSha, cleanup: { status: 'pending' as const, path: task.path } };
    }
  }

  /** 重试合入后的清理，保留已移动的任务引用以及目录中的变更。 */
  async retryCleanup(path: string): Promise<void> {
    const pending = this.pendingCleanup.get(path);
    if (!pending) throw new Error('没有待清理的任务');
    const { task, expected } = pending;
    const ref = 'refs/heads/' + task.branch;
    await repository(task.repositoryRoot);
    if (!pending.removed) {
      await this.ownership(path, expected);
      if (!(await this.isClean(path))) throw new Error('拒绝清理不干净的任务目录');
      await git(task.repositoryRoot, ['worktree', 'remove', '--', path]);
      pending.removed = true;
    }
    const entries = records(await git(task.repositoryRoot, ['worktree', 'list', '--porcelain', '-z']));
    if (entries.includes('branch ' + ref)) throw new Error('任务分支仍被签出');
    await git(task.repositoryRoot, ['update-ref', '--no-deref', '-d', ref, expected]);
    this.owned.delete(path);
    this.pendingCleanup.delete(path);
  }

  /** 非强制移除已登记目录，并以预期 SHA 删除任务引用。 */
  private async cleanup(task: Create, ref: string, expected: string): Promise<void> {
    await git(task.repositoryRoot, ['worktree', 'remove', '--', task.path]);
    await git(task.repositoryRoot, ['update-ref', '-d', ref, expected]);
    this.owned.delete(task.path);
  }

  /** 清理调用方指定的干净任务目录。 */
  async remove({ repositoryRoot, branch, path }: Remove): Promise<void> {
    const pending = this.pendingCleanup.get(path);
    if (pending) {
      if (pending.task.repositoryRoot !== repositoryRoot || pending.task.branch !== branch) {
        throw new Error('拒绝清理非本任务目录');
      }
      return this.retryCleanup(path);
    }
    const task = await this.ownership(path);
    if (task.repositoryRoot !== repositoryRoot || task.branch !== branch || !(await this.isClean(path))) {
      throw new Error('拒绝清理非本任务或不干净的目录');
    }
    const ref = await branchRef(repositoryRoot, branch);
    const expected = (await git(repositoryRoot, ['rev-parse', '--verify', ref])).toString().trim();
    await this.ownership(path, expected);
    await this.cleanup(task, ref, expected);
  }
}
