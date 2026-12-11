// 职责：定义工作台协议的严格运行时校验规则。
import { z } from 'zod';

const label = z.string().trim().min(1);
const count = z.number().int().nonnegative().safe();
const amount = z.number().finite().nonnegative();
const taskId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);
const timestamp = z.string().datetime({ offset: true });
const relativePath = z.string().min(1).refine(
  // 拒绝绝对路径、跨平台路径歧义及目录穿越。
  (value) => !/[\\:\x00-\x1f]/.test(value) && value.split('/').every(
    // 限制路径段并仅允许星号作为通配符。
    (part) => part !== '' && part !== '.' && part !== '..' && !/[?\[\]{}!]/.test(part),
  ),
  '必须是仓库相对路径或受控 glob',
);

export const commandSchema = z.object({
  executable: z.string().regex(/^[^\s\x00;&|<>`$]+$/),
  args: z.array(z.string().regex(/^[^\x00]*$/)),
  timeoutMs: z.number().int().positive().max(2_147_483_647),
}).strict();

export const projectConfigSchema = z.object({
  documentationWhitelist: z.array(relativePath),
  decisionPrefix: z.string().regex(/^[A-Za-z][A-Za-z0-9_-]*-$/),
  defaultVerifyCommands: z.array(commandSchema),
  commentConvention: z.object({
    language: label,
    fileHeader: z.boolean(),
    functionPurpose: z.boolean(),
  }).strict(),
}).strict();

export const decisionRecordSchema = z.object({
  id: label, title: label, content: label, createdAt: timestamp,
}).strict();

const budget = { maxRetries: count.default(3), maxTokenBudget: count, maxCostUsd: amount };
export const taskCardSchema = z.object({
  id: taskId, title: label, description: label, dependsOn: z.array(taskId),
  fileWhitelist: z.array(relativePath), verifyCommands: z.array(commandSchema),
  ...budget,
}).strict();

export const stageSchema = z.enum(['plan', 'execute', 'gate', 'review']);
const binding = z.object({ kind: z.enum(['cli', 'api', 'local']), driverId: label, skillIds: z.array(label) }).strict();
export const pipelineProfileSchema = z.object({
  id: label, name: label, stages: z.object({
    plan: binding, execute: binding, gate: binding.extend({ kind: z.literal('local') }), review: binding,
  }).strict(),
}).strict();

const issueSchema = z.object({ message: label, path: relativePath.optional(), line: count.positive().optional() }).strict();
export const reviewVerdictSchema = z.discriminatedUnion('verdict', [
  z.object({ verdict: z.literal('PASS'), issues: z.array(issueSchema).length(0) }).strict(),
  z.object({ verdict: z.literal('REJECT'), issues: z.array(issueSchema).min(1) }).strict(),
]);

const sha = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const status = z.enum(['PENDING', 'RUNNING', 'GATE_CHECK', 'REVIEWING', 'FAILED', 'PASSED', 'BLOCKED_MANUAL', 'READY_TO_MERGE', 'MERGED']);
export const runSchema = z.object({
  id: label, profileId: label, status, createdAt: timestamp, ...budget,
}).strict();
export const runStepSchema = z.object({
  id: label, runId: label, taskId, stage: stageSchema, status,
  attempt: count, baselineSha: sha, candidateSha: sha.optional(), verdict: reviewVerdictSchema.optional(),
}).strict();
export const bugSchema = z.object({
  id: label, runStepId: label, issue: issueSchema, status: z.enum(['OPEN', 'RESOLVED']),
}).strict();
export const tokenLedgerSchema = z.object({
  id: label, runStepId: label, createdAt: timestamp,
  usage: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('measured'), inputTokens: count, outputTokens: count, costUsd: amount }).strict(),
    z.object({ kind: z.literal('unknown') }).strict(),
  ]),
}).strict();
