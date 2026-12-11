// 职责：以 NUL 分隔的 Git 输出核查候选树和工作目录。
import { TextDecoder } from 'node:util';

type Git = (args: string[]) => Promise<Buffer>;

/** 严格解码路径，拒绝损坏或不完整的 Git 记录。 */
export function records(data: Buffer): string[] {
  if (!data.length) return [];
  const value = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
  if (!value.endsWith('\0')) throw new Error('Git 输出缺少记录终止符');
  return value.slice(0, -1).split('\0');
}

/** 仅接受规范的仓库相对路径。 */
function safePath(path: string): boolean {
  return !/[:\\\x00-\x1f\x7f]/u.test(path) &&
    path.split('/').every(part => part !== '' && part !== '.' && part !== '..' && part.toLowerCase() !== '.git');
}

/** 编译精确路径或受控 glob，其中双星号只允许作为完整路径段。 */
function matcher(pattern: string): RegExp {
  if (!safePath(pattern)) throw new Error('白名单路径无效');
  const parts = pattern.split('/');
  let expression = '^';
  for (const [index, part] of parts.entries()) {
    if (part === '**') {
      expression += index === parts.length - 1 ? '.*' : '(?:[^/]+/)*';
    } else {
      if (part.includes('**')) throw new Error('白名单 glob 无效');
      expression += part.replace(/[.+^$(){}|\[\]]/gu, '\\$&').replace(/\*/gu, '[^/]*').replace(/\?/gu, '[^/]');
      if (index < parts.length - 1) expression += '/';
    }
  }
  return new RegExp(expression + '$', 'u');
}

/** 汇总工作目录的全部变动，包括忽略文件和改名两端。 */
export async function dirtyPaths(git: Git): Promise<string[]> {
  return records(await git(['status', '--porcelain=v1', '-z', '--untracked-files=all',
    '--ignored=traditional', '--no-renames', '--ignore-submodules=none']))
    .map(record => {
      if (!/^[ MADTCU?!]{2} /u.test(record)) throw new Error('Git 状态记录无效');
      return record.slice(3);
    });
}

/** 禁止索引标志掩盖工作目录中的变动。 */
export async function assertVisibleIndex(git: Git): Promise<void> {
  for (const entry of records(await git(['ls-files', '-v', '-z']))) {
    if (!entry.startsWith('H ')) throw new Error('索引含有不可验证的条目');
  }
}

/** 检查完整树的差异和不支持的文件类型，返回具体路径。 */
export async function whitelistViolations(
  git: Git, baseline: string, candidate: string, patterns: readonly string[],
): Promise<string[]> {
  const allowed = patterns.map(matcher);
  const changed = records(await git(['diff', '--name-only', '-z', '--no-renames',
    '--no-ext-diff', '--ignore-submodules=none', baseline, candidate, '--']));
  const violations = new Set(await dirtyPaths(git));
  for (const path of changed) {
    if (!safePath(path) || !allowed.some(rule => rule.test(path))) violations.add(path);
  }
  for (const sha of new Set([baseline, candidate])) {
    for (const entry of records(await git(['ls-tree', '-r', '-z', sha]))) {
      const separator = entry.indexOf('\t');
      if (separator < 0) throw new Error('Git 树记录无效');
      const path = entry.slice(separator + 1);
      if (!/^100(?:644|755) blob /u.test(entry) || !safePath(path)) violations.add(path);
    }
  }
  return [...violations].sort();
}
