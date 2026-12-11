// 职责：先核查固定候选的文件白名单，再委托可信隔离运行器执行独立批准的命令。
import type { GitCliWorktreeManager } from '../git/worktree-manager.js';

export interface GateRequest {
  repositoryRoot: string;
  path: string;
  profileId: string;
  baselineSha: string;
  candidateSha: string;
  fileWhitelist: readonly string[];
  verifyCommands: readonly (readonly string[])[];
  timeoutMs: number;
}

export type GateResult =
  | { ok: true; baselineSha: string; candidateSha: string; tokens: 0 }
  | { ok: false; stage: 'whitelist' | 'approval' | 'verify'; violations?: readonly string[];
      commandIndex?: number; exitCode?: number | null; timedOut?: boolean; stderr: string };

/** 隔离及授权由宿主实现。运行器必须有界收集输出，并在返回前清理整个隔离进程树。 */
export interface TrustedGateHost {
  /** 从独立人工授权账本读取绑定仓库、目录、Profile、提交和命令的批准快照。 */
  approved(request: Readonly<GateRequest>): Promise<GateRequest | null>;
  /** 在绑定候选的隔离环境中执行 argv，并强制实施超时。 */
  run(request: {
    repositoryRoot: string; cwd: string; profileId: string; baselineSha: string; candidateSha: string;
    argv: readonly string[]; timeoutMs: number; stderrLimit: number;
  }): Promise<{ exitCode: number | null; timedOut: boolean; stderr: Buffer }>;
}

/** 比较有序命令及白名单，保留参数边界。 */
function same<T>(left: readonly T[], right: readonly T[], equal: (a: T, b: T) => boolean): boolean {
  return left.length === right.length && left.every((value, index) => equal(value, right[index]!));
}

/** 限制输出字节数并丢弃截断处的 UTF-8 半个字符。 */
function bounded(stderr: Buffer, limit: number): string {
  return stderr.subarray(0, limit).toString('utf8').replace(/\ufffd/gu, '');
}

export class DeterministicGate {
  /** 注入可信宿主，系统级隔离由宿主运行器负责。 */
  constructor(
    private readonly worktrees: GitCliWorktreeManager,
    private readonly host: TrustedGateHost,
    private readonly stderrLimit = 8192,
  ) {
    if (!host || !Number.isSafeInteger(stderrLimit) || stderrLimit < 0 || stderrLimit > 1024 * 1024) {
      throw new Error('门禁宿主或 stderr 上限无效');
    }
  }

  /** 有序执行门禁，失败即停止，并在执行后再次核查候选。 */
  async run(input: GateRequest): Promise<GateResult> {
    const request = Object.freeze({
      ...input, fileWhitelist: Object.freeze([...input.fileWhitelist]),
      verifyCommands: Object.freeze(input.verifyCommands.map(argv => Object.freeze([...argv]))),
    });
    const { repositoryRoot, path, profileId, baselineSha, candidateSha, timeoutMs } = request;
    let stage: 'whitelist' | 'approval' | 'verify' = 'whitelist';
    let commandIndex: number | undefined;
    try {
      const initial = await this.worktrees.inspect(request, 0, repositoryRoot);
      if (initial.violations.length) {
        return { ok: false, stage, violations: initial.violations, stderr: '' };
      }
      stage = 'approval';
      const approved = await this.host.approved(request);
      if (!approved || approved.repositoryRoot !== repositoryRoot || approved.path !== path ||
          approved.profileId !== profileId || !profileId || approved.baselineSha !== baselineSha ||
          approved.candidateSha !== candidateSha || approved.timeoutMs !== timeoutMs ||
          !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647 ||
          !same(request.fileWhitelist, approved.fileWhitelist, Object.is) ||
          !same(request.verifyCommands, approved.verifyCommands, (a, b) => same(a, b, Object.is)) ||
          request.verifyCommands.some(argv => !argv[0] || argv.some(arg => typeof arg !== 'string' || arg.includes('\0')))) {
        return { ok: false, stage, stderr: '' };
      }
      // 使用授权快照核对后的不可变参数，避免跨异步调用改变命令。
      stage = 'whitelist';
      for (let index = 0; index <= request.verifyCommands.length; index++) {
        const { violations } = await this.worktrees.inspect(request, 0, repositoryRoot);
        if (violations.length) return { ok: false, stage, violations, stderr: '' };
        const argv = request.verifyCommands[index];
        if (!argv) break;
        stage = 'verify';
        commandIndex = index;
        const result = await this.host.run({
          repositoryRoot, cwd: path, profileId, baselineSha, candidateSha, argv, timeoutMs,
          stderrLimit: this.stderrLimit,
        });
        if (result.exitCode !== 0 || result.timedOut !== false) {
          return { ok: false, stage, commandIndex, exitCode: result.exitCode,
            timedOut: result.timedOut, stderr: bounded(result.stderr, this.stderrLimit) };
        }
        stage = 'whitelist';
      }
      return { ok: true, baselineSha, candidateSha, tokens: 0 };
    } catch {
      return { ok: false, stage, ...(stage === 'verify' ? { commandIndex } : {}), stderr: '' };
    }
  }
}
