// 职责：读取流水线任务状态。
import type { PipelineRunner } from '../../../../packages/core/src/orchestrator/pipeline-runner.js';

/** 返回已经脱敏的任务列表。 */
export function tasks(runner: PipelineRunner) {
  return runner.snapshot().tasks;
}
