// 职责：持久化七类结构化账本记录，并在事务内保护任务依赖图。
import Database from 'better-sqlite3';
import type { IStateStore, StateRecords } from '../ports/index.js';
import {
  bugSchema, decisionRecordSchema, pipelineProfileSchema, runSchema, runStepSchema,
  taskCardSchema, tokenLedgerSchema,
} from '../protocol/schemas.js';
import { validateTaskDag, type TaskCard } from '../protocol/types.js';

const schemas = {
  decisions: decisionRecordSchema,
  tasks: taskCardSchema,
  pipeline_profiles: pipelineProfileSchema,
  runs: runSchema,
  run_steps: runStepSchema,
  bugs: bugSchema,
  token_ledger: tokenLedgerSchema,
};
type Table = keyof StateRecords;
type Row = { payload: string };

/** 只允许访问七张已声明的账本表。 */
function tableName(table: Table): string {
  if (!Object.hasOwn(schemas, table)) throw new Error('未知账本表');
  return table;
}

export class SqliteStateStore implements IStateStore {
  private readonly db: Database.Database;

  /** 打开账本并以事务幂等建表。 */
  constructor(filename: string) {
    this.db = new Database(filename);
    try {
      this.db.transaction(() => {
        for (const name of Object.keys(schemas)) {
          this.db.exec(`CREATE TABLE IF NOT EXISTS ${name} (
            id TEXT PRIMARY KEY NOT NULL,
            payload TEXT NOT NULL
          ) STRICT`);
        }
      }).immediate();
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  /** 写入严格校验的记录，任务写入统一经过依赖图校验。 */
  put<K extends Table>(table: K, record: StateRecords[K]): void {
    const parsed = schemas[tableName(table) as Table].parse(record);
    if (table === 'tasks') {
      this.putTasks([taskCardSchema.parse(parsed)]);
      return;
    }
    this.write(table, parsed);
  }

  /** 在取得写锁后合并现有任务与本批更新，再原子写入。 */
  putTasks(tasks: readonly TaskCard[]): void {
    this.db.transaction(() => {
      const merged = new Map(this.list('tasks').map(
        // 用任务标识构建当前快照。
        (task) => [task.id, task] as const,
      ));
      const batch = new Map<string, TaskCard>();
      for (const task of tasks) {
        const parsed = taskCardSchema.parse(task);
        if (batch.has(parsed.id)) throw new Error(`重复任务：${parsed.id}`);
        batch.set(parsed.id, parsed);
        merged.set(parsed.id, parsed);
      }
      validateTaskDag([...merged.values()]);
      for (const task of batch.values()) this.write('tasks', task);
    }).immediate();
  }

  /** 从指定表读取并校验单条记录。 */
  get<K extends Table>(table: K, id: string): StateRecords[K] | undefined {
    const row = this.db.prepare<[string], Row>(
      `SELECT payload FROM ${tableName(table)} WHERE id = ?`,
    ).get(id);
    return row && this.decode(table, row);
  }

  /** 读取指定表的全部记录并按标识排序。 */
  list<K extends Table>(table: K): StateRecords[K][] {
    return this.db.prepare<[], Row>(
      `SELECT payload FROM ${tableName(table)} ORDER BY id`,
    ).all().map(
      // 按指定表的协议还原记录。
      (row) => this.decode(table, row),
    );
  }

  /** 删除记录，并回滚会造成悬空任务依赖的删除。 */
  delete(table: Table, id: string): boolean {
    return this.db.transaction(() => {
      const result = this.db.prepare(`DELETE FROM ${tableName(table)} WHERE id = ?`).run(id);
      if (table === 'tasks' && result.changes > 0) validateTaskDag(this.list('tasks'));
      return result.changes > 0;
    }).immediate();
  }

  /** 关闭 SQLite 连接。 */
  close(): void {
    this.db.close();
  }

  /** 将协议已校验的记录通过参数绑定写入指定表。 */
  private write(table: Table, record: { id: string }): void {
    this.db.prepare(`INSERT INTO ${tableName(table)} (id, payload) VALUES (?, ?)
      ON CONFLICT(id) DO UPDATE SET payload = excluded.payload`).run(record.id, JSON.stringify(record));
  }

  /** 使用所选表的协议校验已存数据。 */
  private decode<K extends Table>(table: K, row: Row): StateRecords[K] {
    return schemas[table].parse(JSON.parse(row.payload)) as StateRecords[K];
  }
}
