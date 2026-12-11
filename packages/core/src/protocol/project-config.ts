// 职责：解析并读取目标仓库根目录的工作台配置。
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { projectConfigSchema } from './schemas.js';
import type { ProjectConfig } from './types.js';

/** 解析 JSON 并严格校验目标仓库配置。 */
export function parseProjectConfig(json: string): ProjectConfig {
  return projectConfigSchema.parse(JSON.parse(json));
}

/** 读取已选目标仓库根目录下的配置文件。 */
export async function loadProjectConfig(repositoryRoot: string): Promise<ProjectConfig> {
  return parseProjectConfig(await readFile(join(repositoryRoot, '.workbench.json'), 'utf8'));
}
