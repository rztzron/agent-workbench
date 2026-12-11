// 职责：在用户声明的目录内有界发现 SKILL.md，并装配纯文本技能数据。
import { constants } from 'node:fs';
import { lstat, open, opendir, type FileHandle } from 'node:fs/promises';
import { resolve } from 'node:path';
import { TextDecoder } from 'node:util';
import type { ISkillRegistry } from '../ports/index.js';

const maxFileBytes = 64 * 1024;
const maxScanBytes = 4 * 1024 * 1024;
const maxEntries = 4096;
const maxDepth = 32;
const decoder = new TextDecoder('utf-8', { fatal: true });
type Metadata = Awaited<ReturnType<ISkillRegistry['discover']>>[number];
type Skill = { metadata: Metadata; text: string; bytes: number };

// Linux 通过目录描述符锚定子路径，防止检查后替换父目录造成路径逃逸。
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const child = (directory: FileHandle, name: string) => `/proc/self/fd/${directory.fd}/${name}`;

/** 逐级打开根路径，拒绝任意一级符号链接。 */
async function openRoot(path: string) {
  if (path.split('/').includes('..')) throw new Error('技能根目录包含路径穿越');
  let handle = await open('/', directoryFlags);
  try {
    for (const segment of resolve(path).split('/').filter(Boolean)) {
      const next = await open(child(handle, segment), directoryFlags);
      await handle.close();
      handle = next;
    }
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/** V1 解析必需字段的单行 YAML 字符串，并忽略已知的可选元数据。 */
function metadata(text: string): Metadata {
  const lines = text.split(/\r?\n/);
  const end = lines.indexOf('---', 1);
  if (lines[0] !== '---' || end < 0) throw new Error('技能缺少标准 frontmatter');
  const fields = new Map<string, string>();
  const seen = new Set<string>();
  let optional = false;
  for (let i = 1; i < end; i++) {
    const line = lines[i];
    if (/^\s*(?:#.*)?$/.test(line)) continue;
    if (optional && /^ +\S/.test(line)) continue;
    const match = /^([a-z][a-z-]*):(?:[ \t]+(.*))?$/.exec(line);
    if (!match || seen.has(match[1])) throw new Error('技能 frontmatter 字段无效');
    const [, key, raw] = match;
    seen.add(key);
    optional = ['license', 'compatibility', 'metadata', 'allowed-tools'].includes(key);
    if (optional) continue;
    if (!['name', 'description'].includes(key) || !raw) throw new Error('技能 frontmatter 字段无效');
    const scalar = raw.trim();
    if (key === 'description' && /^[>|]-?$/.test(scalar)) {
      const body: string[] = [];
      while (i + 1 < end && /^ +\S/.test(lines[i + 1])) body.push(lines[++i].trim());
      fields.set(key, body.join(' '));
      continue;
    }
    if (scalar.startsWith('"')) {
      const quoted = /^("(?:[^"\\]|\\.)*")(?:[ \t]+#.*)?$/.exec(scalar);
      try {
        if (!quoted) throw new Error();
        fields.set(key, JSON.parse(quoted[1]) as string);
      } catch {
        throw new Error('技能字段不是受支持的双引号字符串');
      }
      continue;
    }
    const quoted = /^'((?:[^']|'')*)'(?:[ \t]+#.*)?$/.exec(scalar);
    const plain = scalar.replace(/[ \t]+#.*$/, '').trimEnd();
    if (!quoted && (!/^(?:[\p{L}_]|[0-9]+[\p{L}_])/u.test(plain) ||
      /:(?:\s|$)|[\x00-\x1f]/.test(plain) ||
      /^(?:null|true|false|yes|no|on|off|y|n)$/i.test(plain) ||
      /^0[xob][0-9a-f_]+$/i.test(plain))) throw new Error('技能字段须为受支持的 YAML 字符串');
    fields.set(key, quoted ? quoted[1].replace(/''/g, "'") : plain);
  }
  const name = fields.get('name');
  const description = fields.get('description');
  if (!name || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || name.length > 64 ||
    !description?.trim() || description.length > 1024 || /[\x00-\x1f]/.test(description)) {
    throw new Error('技能名称或描述无效');
  }
  return { id: name, name, description };
}

export class SkillRegistry implements ISkillRegistry {
  private skills = new Map<string, Skill>();

  /** 扫描成功后一次性发布快照，任何失败均保留此前的有效快照。 */
  async discover(directories: readonly string[]) {
    if (process.platform !== 'linux') throw new Error('技能扫描需要 Linux 目录描述符');
    const found = new Map<string, Skill>();
    let entries = 0;
    let totalBytes = 0;
    const count = () => {
      if (++entries > maxEntries) throw new Error('技能扫描条目超限');
    };
    const visit = async (directory: FileHandle, depth: number): Promise<void> => {
      if (depth > maxDepth) throw new Error('技能扫描深度超限');
      const listing = await opendir(child(directory, '.'));
      for await (const entry of listing) {
        count();
        const path = child(directory, entry.name);
        if (entry.isSymbolicLink()) throw new Error('技能扫描拒绝符号链接');
        if (entry.isDirectory()) {
          const next = await open(path, directoryFlags);
          try {
            await visit(next, depth + 1);
          } finally {
            await next.close();
          }
        } else if (entry.name === 'SKILL.md') {
          if (!entry.isFile()) throw new Error('技能必须是普通文件');
          const before = await lstat(path);
          const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
          try {
            const stat = await file.stat();
            if (!stat.isFile() || stat.nlink !== 1 || stat.ino !== before.ino || stat.dev !== before.dev ||
              stat.size > maxFileBytes || totalBytes + stat.size > maxScanBytes) {
              throw new Error('技能文件无效或超出大小限制');
            }
            const limit = Math.min(maxFileBytes, maxScanBytes - totalBytes);
            const buffer = Buffer.alloc(limit + 1);
            let bytes = 0;
            while (bytes < buffer.length) {
              const result = await file.read(buffer, bytes, buffer.length - bytes, bytes);
              if (!result.bytesRead) break;
              bytes += result.bytesRead;
            }
            if (bytes > limit) throw new Error('技能文件超出大小限制');
            totalBytes += bytes;
            const text = decoder.decode(buffer.subarray(0, bytes));
            const info = Object.freeze(metadata(text));
            if (found.has(info.id)) throw new Error('技能 ID 重复');
            found.set(info.id, { metadata: info, text, bytes });
          } finally {
            await file.close();
          }
        }
      }
    };
    for (const root of directories) {
      count();
      if (!root) throw new Error('技能根目录为空');
      const directory = await openRoot(root);
      try {
        await visit(directory, 0);
      } finally {
        await directory.close();
      }
    }
    this.skills = found;
    return [...found.keys()].sort().map(id => found.get(id)!.metadata);
  }

  /** 按调用者指定顺序返回扫描时校验过的文本，并执行累计字节限制。 */
  async assemble(skillIds: readonly string[], maxBytes: number) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new Error('技能预算无效');
    let remaining = maxBytes;
    const selected = new Set<string>();
    return skillIds.map(id => {
      const skill = this.skills.get(id);
      if (!skill || selected.has(id)) throw new Error('技能未知或重复选择');
      selected.add(id);
      remaining -= skill.bytes;
      if (remaining < 0) throw new Error('技能装配超出预算');
      return skill.text;
    });
  }
}
