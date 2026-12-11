// 职责：公开协议的纯 TypeScript 领域类型。
import type { z } from 'zod';
import type * as schemas from './schemas.js';

export type ProjectConfig = z.infer<typeof schemas.projectConfigSchema>;
export type Command = z.infer<typeof schemas.commandSchema>;
export type DecisionRecord = z.infer<typeof schemas.decisionRecordSchema>;
export type TaskCard = z.infer<typeof schemas.taskCardSchema>;
export type PipelineProfile = z.infer<typeof schemas.pipelineProfileSchema>;
export type ReviewVerdict = z.infer<typeof schemas.reviewVerdictSchema>;
export type Run = z.infer<typeof schemas.runSchema>;
export type RunStep = z.infer<typeof schemas.runStepSchema>;
export type Bug = z.infer<typeof schemas.bugSchema>;
export type TokenLedgerEntry = z.infer<typeof schemas.tokenLedgerSchema>;

/** 校验任务标识与依赖关系，按依赖优先顺序返回任务。 */
export function validateTaskDag(tasks: readonly TaskCard[]): TaskCard[] {
  const byId = new Map<string, TaskCard>();
  const remaining = new Map<string, number>();
  const dependents = new Map<string, TaskCard[]>();
  for (const task of tasks) {
    if (byId.has(task.id)) throw new Error(`重复任务：${task.id}`);
    byId.set(task.id, task);
  }
  const ordered: TaskCard[] = [];
  for (const task of tasks) {
    const dependencies = new Set(task.dependsOn);
    if (dependencies.size !== task.dependsOn.length) throw new Error(`重复依赖：${task.id}`);
    remaining.set(task.id, dependencies.size);
    if (dependencies.size === 0) ordered.push(task);
    for (const dependency of dependencies) {
      if (!byId.has(dependency)) throw new Error(`未知依赖：${dependency}`);
      const downstream = dependents.get(dependency) ?? [];
      downstream.push(task);
      dependents.set(dependency, downstream);
    }
  }
  for (const task of ordered) {
    for (const dependent of dependents.get(task.id) ?? []) {
      const count = remaining.get(dependent.id)! - 1;
      remaining.set(dependent.id, count);
      if (count === 0) ordered.push(dependent);
    }
  }
  if (ordered.length !== tasks.length) throw new Error('任务依赖存在环路');
  return ordered;
}
