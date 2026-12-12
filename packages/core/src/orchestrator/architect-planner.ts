// 职责：校验任务图、冻结执行范围，并隔离拆卡预览与人工确认入库。
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { z } from 'zod';
import { SqliteStateStore } from '../storage/sqlite-store.js';
import { decisionRecordSchema, taskCardSchema } from '../protocol/schemas.js';
import { validateTaskDag, type DecisionRecord, type TaskCard } from '../protocol/types.js';
export interface PlannedTask {
  readonly id: string;
  readonly dependsOn: readonly string[];
  readonly fileWhitelist: readonly string[];
  readonly argv: readonly string[];
}

/** 从可信配置生成依赖优先的任务快照。 */
export function planTasks(input: readonly PlannedTask[]): readonly PlannedTask[] {
  const remaining = new Map(input.map(task => [task.id, task]));
  if (remaining.size !== input.length) throw new Error('任务标识重复');
  const ordered: PlannedTask[] = [];
  const done = new Set<string>();
  while (remaining.size) {
    const count = remaining.size;
    for (const task of remaining.values()) {
      if (!task.dependsOn.every(id => done.has(id))) continue;
      if (!/^[a-zA-Z0-9_-]{1,64}$/.test(task.id) || !task.argv[0] ||
          task.argv.some(arg => typeof arg !== 'string' || arg.includes('\0')) ||
          !task.fileWhitelist.length || task.fileWhitelist.some(path =>
            !path || /[\\:\0]/.test(path) || path.split('/').some(segment => !segment || segment === '..' || segment === '.'))) {
        throw new Error('任务执行范围无效');
      }
      ordered.push(Object.freeze({
        id: task.id, dependsOn: Object.freeze([...task.dependsOn]),
        argv: Object.freeze([...task.argv]), fileWhitelist: Object.freeze([...task.fileWhitelist]),
      }));
      done.add(task.id);
      remaining.delete(task.id);
    }
    if (remaining.size === count) throw new Error('任务依赖缺失或存在环路');
  }
  return Object.freeze(ordered);
}


const draftSchema = z.object({
  decisions: z.array(decisionRecordSchema).max(32),
  tasks: z.array(taskCardSchema).min(1).max(64),
}).strict();
const messagesSchema = z.array(z.object({
  role: z.enum(['user', 'assistant']),
  content: z.string().trim().min(1).max(4096),
}).strict()).min(1).max(16);

type Draft = { decisions: DecisionRecord[]; tasks: TaskCard[] };
type Messages = z.infer<typeof messagesSchema>;
type SuggestDraft = (messages: Messages) => Promise<unknown>;
type WriteDraft = (draft: Draft) => void;

const ttlMs = 15 * 60 * 1000;
const maxPending = 16;

/** 核查候选任务定义、图与决策；不把模型产出的命令当作授权。 */
function validateDraft(value: unknown): Draft {
  const draft = draftSchema.parse(value);
  if (new Set(draft.decisions.map(d => d.id)).size !== draft.decisions.length ||
      Buffer.byteLength(JSON.stringify(draft), 'utf8') > 64 * 1024) {
    throw new Error('预览无效或超出大小限制');
  }
  validateTaskDag(draft.tasks);
  return draft;
}

/** 预览只存内存，确认通过一次性 ID 写入可信账本，无执行入口。 */
export class ArchitectPlanner {
  readonly #pending = new Map<string, { draft: Draft; expiresAt: number }>();
  #working = false;

  constructor(private readonly suggest: SuggestDraft, private readonly write: WriteDraft) {}

  /** 通过注入建议器获取结构化草稿；校验通过后才返回预览。 */
  async preview(input: unknown) {
    const messages = messagesSchema.parse(input);
    const now = Date.now();
    for (const [id, entry] of this.#pending) if (entry.expiresAt <= now) this.#pending.delete(id);
    if (this.#working || this.#pending.size >= maxPending) throw new Error('预览暂不可用');
    this.#working = true;
    try {
      const draft = validateDraft(await this.suggest(messages));
      const id = randomUUID();
      this.#pending.set(id, { draft: structuredClone(draft), expiresAt: Date.now() + ttlMs });
      return { previewId: id, draft };
    } finally {
      this.#working = false;
    }
  }

  /** 仅用服务器保存的预览入库，客户端不能替换已确认的任务内容。 */
  confirm(previewId: string) {
    const entry = this.#pending.get(previewId);
    if (!entry || entry.expiresAt <= Date.now()) {
      this.#pending.delete(previewId);
      throw new Error('预览不存在或已过期');
    }
    this.write(structuredClone(entry.draft));
    this.#pending.delete(previewId);
    return { decisions: entry.draft.decisions.length, tasks: entry.draft.tasks.length };
  }
}

/** 在独立本地 SQLite 账本中原子追加决策和任务，拒绝覆盖既有记录。 */
export function openDraftLedger(filename: string) {
  // 使用原账本的幂等建表，在同一写事务中完成两张表的追加。
  const setup = new SqliteStateStore(filename);
  setup.close();
  const db = new Database(filename, { fileMustExist: true });
  try {
    const existing = db.prepare<[], { payload: string }>('SELECT payload FROM tasks ORDER BY id');
    const addDecision = db.prepare<[string, string]>('INSERT INTO decisions (id,payload) VALUES (?,?)');
    const addTask = db.prepare<[string, string]>('INSERT INTO tasks (id,payload) VALUES (?,?)');
    const transaction = db.transaction((raw: Draft) => {
      const draft = validateDraft(raw);
      const current = existing.all().map(row => taskCardSchema.parse(JSON.parse(row.payload)));
      validateTaskDag([...current, ...draft.tasks]);
      for (const decision of draft.decisions) addDecision.run(decision.id, JSON.stringify(decision));
      for (const task of draft.tasks) addTask.run(task.id, JSON.stringify(task));
    });
    return { write: (draft: Draft): void => transaction.immediate(draft), close: () => db.close() };
  } catch (error) {
    db.close();
    throw error;
  }
}
