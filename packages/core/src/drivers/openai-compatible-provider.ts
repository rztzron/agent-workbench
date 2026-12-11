// 职责：适配 OpenAI 兼容 SDK，并实现两个 API 驱动共用的限时响应与结构化校验。
import { performance } from 'node:perf_hooks';
import type { ZodType } from 'zod';
import type { IModelProvider } from '../ports/index.js';

export type ModelRequest = Parameters<IModelProvider['complete']>[0];
type Usage = Awaited<ReturnType<IModelProvider['complete']>>['usage'];
export type TokenCounts = { inputTokens: number; outputTokens: number };
type Response = { text: string; counts?: TokenCounts };
type Invoke = (request: ModelRequest, signal: AbortSignal) => Promise<Response>;
export type CostCalculator = (counts: Readonly<TokenCounts>) => number | undefined;

export interface OpenAICompatibleConfig {
  readonly model: string;
  readonly apiKey: string;
  readonly baseURL?: string;
  readonly calculateCost?: CostCalculator;
}

export interface OpenAICompatibleClient {
  chat: { completions: { create(body: {
    model: string;
    messages: ModelRequest['messages'][number][];
    response_format?: { type: 'json_object' };
    max_tokens: number;
  }, options: { signal: AbortSignal }): Promise<{
    choices: readonly { message: { content: string | null } }[];
    usage?: { prompt_tokens: number; completion_tokens: number } | null;
  }> } };
}

const maxResponseBytes = 64 * 1024;
export const maxOutputTokens = 4096;

/** 保留可验证的 token 计数，可信成本缺失时使用冻结契约的 unknown。 */
function summarize(attempts: readonly Response[], calculateCost?: CostCalculator): Usage {
  let inputTokens = 0;
  let outputTokens = 0;
  let costUsd = 0;
  for (const { counts } of attempts) {
    if (!counts || ![counts.inputTokens, counts.outputTokens].every(
      n => Number.isSafeInteger(n) && n >= 0,
    )) return { kind: 'unknown' };
    let cost: number | undefined;
    try {
      cost = calculateCost?.(Object.freeze({ ...counts }));
    } catch {
      return { kind: 'unknown' };
    }
    if (cost === undefined || !Number.isFinite(cost) || cost < 0) return { kind: 'unknown' };
    inputTokens += counts.inputTokens;
    outputTokens += counts.outputTokens;
    costUsd += cost;
  }
  return Number.isSafeInteger(inputTokens) && Number.isSafeInteger(outputTokens) && Number.isFinite(costUsd)
    ? { kind: 'measured', inputTokens, outputTokens, costUsd } : { kind: 'unknown' };
}

/** 在同一个单调时钟期限内执行所有请求及校验，并屏蔽 SDK 私密错误。 */
async function withinDeadline<T>(ms: number, run: (signal: AbortSignal, check: () => void) => Promise<T>) {
  if (!Number.isInteger(ms) || ms <= 0 || ms > 2_147_483_647) throw new Error('模型超时设置无效');
  const controller = new AbortController();
  const deadline = performance.now() + ms;
  const timeoutError = new Error('模型请求超时');
  const check = () => {
    if (controller.signal.aborted || performance.now() >= deadline) throw timeoutError;
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(timeoutError);
        controller.abort();
      }, ms);
    });
    const result = await Promise.race([timeout, run(controller.signal, check)]);
    check();
    return result;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

/** 安全解析模型提供的 JSON 文本。 */
function parse(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

export class StructuredOutputError extends Error {
  /** 保留已消费的计量，错误信息不包含模型响应。 */
  constructor(readonly usage: Usage) {
    super('模型未返回符合要求的结构化结果');
    this.name = 'StructuredOutputError';
  }
}

export class ApiProvider implements IModelProvider {
  constructor(private readonly invoke: Invoke, private readonly calculateCost?: CostCalculator) {}

  /** 约束返回体大小，同时避免将请求或 SDK 错误暴露到日志。 */
  private async request(request: ModelRequest, signal: AbortSignal, check: () => void) {
    check();
    let response: Response;
    try {
      response = await this.invoke(request, signal);
    } catch {
      check();
      throw new Error('模型请求失败');
    }
    check();
    if (typeof response.text !== 'string' || Buffer.byteLength(response.text) > maxResponseBytes) {
      throw new Error('模型响应无效或超出大小限制');
    }
    return response;
  }

  /** 返回文本和可解析的 JSON，以及可信用量。 */
  complete(request: ModelRequest) {
    return withinDeadline(request.timeoutMs, async (signal, check) => {
      const response = await this.request(request, signal, check);
      const structured = request.output === 'json' ? parse(response.text) : undefined;
      return { text: response.text, ...(structured === undefined ? {} : { structured }),
        usage: summarize([response], this.calculateCost) };
    });
  }

  /** JSON 畸形或校验失败时只纠偏一次，并累计两次用量。 */
  generateStructured<T>(request: ModelRequest, schema: ZodType<T, import('zod').ZodTypeDef, unknown>) {
    return withinDeadline(request.timeoutMs, async (signal, check) => {
      const initial = { ...request, output: 'json' as const };
      const attempts = [await this.request(initial, signal, check)];
      const validate = async (text: string) => {
        const value = parse(text);
        if (value === undefined) return undefined;
        try {
          return await schema.safeParseAsync(value);
        } catch {
          throw new Error('结构化校验失败');
        }
      };
      let validated = await validate(attempts[0].text);
      if (!validated?.success) {
        const issueCodes = validated?.error.issues.slice(0, 8).map(issue => issue.code).join(', ');
        attempts.push(await this.request({ ...initial, messages: [...initial.messages, {
          role: 'user',
          content: '上次响应校验失败（' + (issueCodes || 'invalid JSON') + '）。请遵循原结构，仅返回合法 JSON。',
        }] }, signal, check));
        validated = await validate(attempts[1].text);
      }
      check();
      const usage = summarize(attempts, this.calculateCost);
      if (!validated?.success) throw new StructuredOutputError(usage);
      return { text: attempts.at(-1)!.text, structured: validated.data, usage };
    });
  }
}

export class OpenAICompatibleProvider extends ApiProvider {
  /** SDK 工厂只接收独立可信配置提供的连接信息。 */
  constructor(config: OpenAICompatibleConfig,
    createClient: (options: { apiKey: string; baseURL?: string }) => OpenAICompatibleClient) {
    const { model, apiKey, baseURL, calculateCost } = config;
    if (!apiKey.trim()) throw new Error('模型密钥配置为空');
    let client: OpenAICompatibleClient;
    try {
      client = createClient({ apiKey, baseURL });
    } catch {
      throw new Error('模型客户端初始化失败');
    }
    super(async (request, signal) => {
      const response = await client.chat.completions.create({
        model, messages: [...request.messages], max_tokens: maxOutputTokens,
        ...(request.output === 'json' ? { response_format: { type: 'json_object' as const } } : {}),
      }, { signal });
      return { text: response.choices[0]?.message.content ?? '', counts: response.usage ? {
        inputTokens: response.usage.prompt_tokens, outputTokens: response.usage.completion_tokens,
      } : undefined };
    }, calculateCost);
  }
}
