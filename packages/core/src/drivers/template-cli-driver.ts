// 职责：匹配可信 CLI 模板，在独立审批后委托隔离宿主执行。
import type { IExecutorDriver } from '../ports/index.js';

export interface CliTemplate {
  readonly executable: string;
  readonly args: readonly string[];
  readonly stdinContext?: boolean;
}

export interface CliInvocation {
  readonly executable: string;
  readonly args: readonly string[];
  readonly worktreePath: string;
  readonly timeoutMs: number;
  readonly context: string;
  readonly stdinContext: boolean;
}

type Output = Parameters<IExecutorDriver['execute']>[0]['onOutput'];
type Result = Awaited<ReturnType<IExecutorDriver['execute']>>;

export interface CliApproval {
  /** 独立审批完整执行计划，包含上下文及工作目录。 */
  approve(plan: CliInvocation): Promise<boolean>;
}

export interface IsolatedCliHost {
  /** 在隔离区准备 context.txt（必要时也接入 stdin），禁止 shell。
   * 超时或流回调抛错时终止整个进程树，清理隔离区后才结算。
   */
  run(plan: CliInvocation, onOutput: Output): Promise<Result>;
}

export class TemplateCliDriver implements IExecutorDriver {
  private readonly template: CliTemplate;

  constructor(template: CliTemplate, private readonly approval: CliApproval,
    private readonly host: IsolatedCliHost) {
    const args = template.args.map(arg => {
      if (arg.includes('\0') || (/[{}]/.test(arg) && arg !== '{{contextFile}}')) {
        throw new Error('CLI 模板参数无效');
      }
      // 相对路径固定在隔离区中，且不可能被解析为选项。
      return arg === '{{contextFile}}' ? './context.txt' : arg;
    });
    if (!template.executable || /[\s\0]/.test(template.executable)) {
      throw new Error('CLI 模板无效');
    }
    this.template = Object.freeze({ ...template, args: Object.freeze(args) });
  }

  /** 验证请求精确匹配可信模板，将同一份不可变计划交给审批方和宿主。 */
  async execute({ command, worktreePath, context, onOutput }: Parameters<IExecutorDriver['execute']>[0]) {
    const { executable, args, stdinContext } = this.template;
    const { timeoutMs } = command;
    if (command.executable !== executable || command.args.length !== args.length ||
      !args.every((arg, index) => arg === command.args[index]) ||
      !Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
      throw new Error('CLI 请求与可信模板不匹配');
    }
    const plan = Object.freeze({ executable, args, stdinContext: stdinContext ?? false,
      timeoutMs, worktreePath, context });
    if (await this.approval.approve(plan) !== true) throw new Error('CLI 执行未获批准');
    return this.host.run(plan, onOutput);
  }
}
