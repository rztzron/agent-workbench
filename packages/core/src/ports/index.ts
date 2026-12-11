// 职责：定义核心引擎与基础设施之间的纯 TypeScript 接口。
import type {
  Bug, Command, DecisionRecord, PipelineProfile, Run, RunStep, TaskCard, TokenLedgerEntry,
} from '../protocol/types.js';

export interface IModelProvider {
  /** 提交多轮消息，返回正文、可选结构化输出及可用的用量。 */
  complete(request: {
    messages: readonly { role: 'system' | 'user' | 'assistant'; content: string }[];
    output?: 'text' | 'json';
    timeoutMs: number;
  }): Promise<{ text: string; structured?: unknown; usage: TokenLedgerEntry['usage'] }>;
}

export interface IExecutorDriver {
  /** 在受控工作目录执行已批准命令，并流式交付输出。 */
  execute(request: {
    worktreePath: string;
    command: Command;
    context: string;
    onOutput: (stream: 'stdout' | 'stderr', chunk: string) => void;
  }): Promise<{ exitCode: number | null; timedOut: boolean }>;
}

export interface ISkillRegistry {
  /** 发现本地技能并返回其元数据。 */
  discover(directories: readonly string[]): Promise<readonly { id: string; name: string; description: string }[]>;
  /** 按选定技能装配经过大小校验的提示词片段。 */
  assemble(skillIds: readonly string[], maxBytes: number): Promise<readonly string[]>;
}

export interface IWorktreeManager {
  /** 从指定基线创建任务分支及隔离工作目录。 */
  create(request: { repositoryRoot: string; branch: string; path: string; baselineSha: string }): Promise<void>;
  /** 检查指定候选与当前目标是否可无冲突合并，不改动目标分支。 */
  checkMerge(request: { repositoryRoot: string; targetBranch: string; baselineSha: string; candidateSha: string }): Promise<{ clean: boolean }>;
  /** 合并同一个已由人审批准的候选，目标变化时拒绝。具体授权由编排器校验。 */
  mergeApproved(request: { repositoryRoot: string; targetBranch: string; baselineSha: string; candidateSha: string; approvalId: string }): Promise<{ mergedSha: string }>;
  /** 清理本次任务的干净工作目录及对应分支。 */
  remove(request: { repositoryRoot: string; branch: string; path: string }): Promise<void>;
  /** 检查工作目录是否干净。 */
  isClean(path: string): Promise<boolean>;
  /** 检查候选差异与工作区变更并返回白名单越界路径。 */
  inspect(request: {
    path: string; baselineSha: string; candidateSha: string; fileWhitelist: readonly string[];
  }): Promise<{ diff: string; violations: readonly string[] }>;
}

export interface StateRecords {
  decisions: DecisionRecord;
  tasks: TaskCard;
  pipeline_profiles: PipelineProfile;
  runs: Run;
  run_steps: RunStep;
  bugs: Bug;
  token_ledger: TokenLedgerEntry;
}

export interface IStateStore {
  /** 新建或更新指定账本记录。 */
  put<K extends keyof StateRecords>(table: K, record: StateRecords[K]): void;
  /** 原子写入一批任务并校验完整依赖图。 */
  putTasks(tasks: readonly TaskCard[]): void;
  /** 按标识读取指定记录。 */
  get<K extends keyof StateRecords>(table: K, id: string): StateRecords[K] | undefined;
  /** 按标识顺序读取指定账本。 */
  list<K extends keyof StateRecords>(table: K): StateRecords[K][];
  /** 删除指定记录并返回是否存在。 */
  delete(table: keyof StateRecords, id: string): boolean;
  /** 释放账本连接。 */
  close(): void;
}
