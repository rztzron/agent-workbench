// 职责：提供从标准输入读取上下文的常用非交互式 CLI 模板。
import type { CliTemplate } from './template-cli-driver.js';

export const cliPresets = {
  codex: Object.freeze({ executable: 'codex', args: Object.freeze(['exec', '-']), stdinContext: true }),
  claude: Object.freeze({ executable: 'claude', args: Object.freeze(['--print']), stdinContext: true }),
  gemini: Object.freeze({ executable: 'gemini', args: Object.freeze(['--prompt', 'Read the task from stdin.']), stdinContext: true }),
} satisfies Record<string, CliTemplate>;
