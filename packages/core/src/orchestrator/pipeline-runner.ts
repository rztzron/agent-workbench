// 职责：串行编排已批准的离线任务，绑定候选并保留脱敏状态。
import { randomUUID } from 'node:crypto';
import { planTasks, type PlannedTask } from './architect-planner.js';
import { reviewPassed, type Revision } from './reviewer-agent.js';
import type { Bug } from '../protocol/types.js';

type Stage = 'execute' | 'gate' | 'review';
type Status = 'PENDING' | 'RUNNING' | 'GATE_CHECK' | 'REVIEWING' | 'FAILED' |
  'BLOCKED_MANUAL' | 'READY_TO_MERGE' | 'MERGED';
type Scope = { readonly runId: string; readonly task: PlannedTask; readonly baselineSha: string };
type Candidate = Scope & Revision;
type Approval = { readonly kind: 'run' | 'execute' | 'gate' | 'merge'; readonly scope: Scope; readonly candidateSha?: string; readonly attempt?: number };
type Metered<T> = { readonly value: T; readonly used: number | null };

export interface TrustedPipelineServices {
  /** 从独立人工授权账本原子消费批准，核对完整范围、参数与提交。 */
  consumeApproval(request: Approval): Promise<boolean>;
  /** 返回包含已合并依赖的当前目标提交，无法确认时拒绝。 */
  baseline(task: PlannedTask, merged: readonly string[]): Promise<string>;
  /** 在操作前给出可信硬上限，未知时返回 null。 */
  ceiling(stage: Stage, scope: Scope): number | null;
  /** 在受控隔离宿主中运行一次已授权操作，并强制执行预算上限。 */
  execute(scope: Scope, limit: number): Promise<Metered<string>>;
  /** 在固定候选上检查文件范围与测试，逐次预算和授权由可信宿主强制执行。 */
  gate(scope: Candidate, limit: number): Promise<Metered<Revision & { ok: boolean }>>;
  /** 独立审查固定候选并返回绑定结论。 */
  review(scope: Candidate, limit: number): Promise<Metered<unknown>>;
  /** 重新核查目标当前提交及合并冲突。 */
  checkMerge(scope: Candidate): Promise<boolean>;
  /** 原子核对目标仍等于基线并合入固定候选，返回目标新提交。 */
  merge(scope: Candidate): Promise<string>;
}

interface TaskState {
  taskId: string;
  status: Status;
  attempt: number;
  mergedSha?: string;
  candidate?: Candidate;
}

/** 区分预算熔断与可返修的普通失败。 */
class BudgetBlocked extends Error {}

const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

/** 保留已脱敏的内存状态，缺少可信服务时关闭执行和合并。 */
export class PipelineRunner {
  readonly id: string;
  readonly #tasks: readonly PlannedTask[];
  readonly #states = new Map<string, TaskState>();
  readonly #bugs: Bug[] = [];
  readonly #services?: TrustedPipelineServices;
  readonly #maxRepairs: number;
  #remaining: number;
  #busy = false;
  #paused = false;
  #meterFailed = false;

  /** 校验预算及返修限制，并冻结任务配置。 */
  constructor(tasks: readonly PlannedTask[], budget: number, maxRepairs = 1, services?: TrustedPipelineServices, runId: string = randomUUID()) {
    if (!Number.isSafeInteger(budget) || budget < 0 ||
        !Number.isSafeInteger(maxRepairs) || maxRepairs < 0 || maxRepairs > 10) {
      throw new Error('预算或返修限制无效');
    }
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(runId)) throw new Error('运行编号无效');
    this.id = runId;
    this.#tasks = planTasks(tasks);
    this.#services = services;
    this.#remaining = budget;
    this.#maxRepairs = maxRepairs;
    for (const task of this.#tasks) {
      this.#states.set(task.id, { taskId: task.id, status: 'PENDING', attempt: 0 });
    }
  }

  /** 返回可通过本地 HTTP 发布的状态副本。 */
  snapshot() {
    return {
      runId: this.id,
      paused: this.#paused,
      busy: this.#busy,
      tasks: [...this.#states.values()].map(({ taskId, status, attempt }) => ({ taskId, status, attempt })),
      bugs: structuredClone(this.#bugs),
    };
  }

  /** 控制后续任务派发；当前任务和独立合并审批不受影响。 */
  setPaused(paused: boolean): void {
    this.#paused = paused;
  }

  /** 预留预算，核对回报用量，未知或超额时锁定后续操作。 */
  async #meter<T>(stage: Stage, scope: Scope, operation: (limit: number) => Promise<Metered<T>>): Promise<T> {
    if (this.#meterFailed) throw new BudgetBlocked('已有操作无法结算');
    const limit = this.#services!.ceiling(stage, scope);
    if ( limit === null || !Number.isSafeInteger(limit) ||
        limit < 0 || (limit === 0 && stage !== 'gate') || limit > this.#remaining) throw new BudgetBlocked('预算不足或未知');
    this.#remaining -= limit;
    this.#meterFailed = true;
    const { value, used } = await operation(limit);
    if (used === null || !Number.isSafeInteger(used) || used < 0 || used > limit) {
      throw new BudgetBlocked('用量未知或超过预留');
    }
    this.#remaining += limit - used;
    this.#meterFailed = false;
    return value;
  }

  /** 只记录固定长度的分类，不保留服务异常、命令输出或审查原文。 */
  #bug(state: TaskState, stage: string, message: string) {
    this.#bugs.push({
      id: randomUUID(), runStepId: `${this.id}/${state.taskId}/${state.attempt}/${stage}`,
      issue: { message }, status: 'OPEN',
    });
  }

  /** 只运行依赖均已合并的任务，每次执行或返修须取得独立授权。 */
  async run(taskId: string): Promise<boolean> {
    const services = this.#services;
    const task = this.#tasks.find(item => item.id === taskId);
    const state = this.#states.get(taskId);
    if (!services || this.#paused || this.#busy || !task || !state || state.status !== 'PENDING') return false;
    const dependencies = task.dependsOn.map(id => this.#states.get(id)?.mergedSha);
    if (!dependencies.every((value): value is string => value !== undefined)) return false;

    this.#busy = true;
    try {
      const baselineSha = await services.baseline(task, Object.freeze(dependencies));
      if (!sha.test(baselineSha)) throw new Error('基线无效');
      const scope = Object.freeze({ runId: this.id, task, baselineSha });
      if (await services.consumeApproval(Object.freeze({ kind: 'run', scope })) !== true) return false;

      for (let attempt = 1; attempt <= this.#maxRepairs + 1; attempt++) {
        if (await services.consumeApproval(Object.freeze({ kind: 'execute', scope, attempt })) !== true) {
          state.status = 'BLOCKED_MANUAL';
          return false;
        }
        state.attempt = attempt;
        state.status = 'RUNNING';
        const candidateSha = await this.#meter('execute', scope, limit => services.execute(scope, limit));
        if (!sha.test(candidateSha) || candidateSha === baselineSha) throw new Error('候选无效');
        const candidate = Object.freeze({ ...scope, candidateSha });
        state.status = 'GATE_CHECK';
        if (await services.consumeApproval(Object.freeze({ kind: 'gate', scope: candidate, candidateSha, attempt })) !== true) {
          state.status = 'BLOCKED_MANUAL';
          return false;
        }
        const gate = await this.#meter('gate', candidate, limit => services.gate(candidate, limit));
        if (gate.ok !== true || gate.baselineSha !== baselineSha || gate.candidateSha !== candidateSha) {
          this.#bug(state, 'gate', '门禁失败或提交绑定不一致');
          continue;
        }
        state.status = 'REVIEWING';
        const review = await this.#meter('review', candidate, limit => services.review(candidate, limit));
        if (!reviewPassed(candidate, review)) {
          this.#bug(state, 'review', '独立审查拒绝或提交绑定不一致');
          continue;
        }
        state.candidate = candidate;
        state.status = 'READY_TO_MERGE';
        return true;
      }
      state.status = 'FAILED';
      return false;
    } catch (error) {
      this.#bug(state, state.status, '操作中止');
      state.status = error instanceof BudgetBlocked || this.#meterFailed ? 'BLOCKED_MANUAL' : 'FAILED';
      return false;
    } finally {
      this.#busy = false;
    }
  }

  /** 通过独立人工批准合并一次，提交前重新检查目标和冲突。 */
  async merge(taskId: string): Promise<boolean> {
    const services = this.#services;
    const state = this.#states.get(taskId);
    const candidate = state?.candidate;
    if (!services || this.#busy || state?.status !== 'READY_TO_MERGE' || !candidate) return false;
    this.#busy = true;
    try {
      const approval = Object.freeze({ kind: 'merge' as const, scope: candidate, candidateSha: candidate.candidateSha });
      if (await services.consumeApproval(approval) !== true || await services.checkMerge(candidate) !== true) return false;
      const mergedSha = await services.merge(candidate);
      if (mergedSha !== candidate.candidateSha) throw new Error('合并提交与候选不一致');
      state.mergedSha = mergedSha;
      state.status = 'MERGED';
      return true;
    } catch {
      this.#bug(state, 'merge', '合并状态需人工核对');
      state.status = 'BLOCKED_MANUAL';
      return false;
    } finally {
      this.#busy = false;
    }
  }
}
