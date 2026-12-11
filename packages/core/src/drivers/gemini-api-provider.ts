// 职责：将冻结端口的消息、取消信号和用量映射到 Gemini SDK。
import { ApiProvider, maxOutputTokens, type CostCalculator } from './openai-compatible-provider.js';

export interface GeminiApiConfig {
  readonly model: string;
  readonly apiKey: string;
  readonly baseURL?: string;
  readonly calculateCost?: CostCalculator;
}

export interface GeminiApiClient {
  models: { generateContent(request: {
    model: string;
    contents: { role: 'user' | 'model'; parts: { text: string }[] }[];
    config: {
      systemInstruction?: { parts: { text: string }[] };
      responseMimeType?: string;
      maxOutputTokens: number;
      abortSignal: AbortSignal;
    };
  }): Promise<{
    text?: string;
    usageMetadata?: {
      promptTokenCount?: number;
      candidatesTokenCount?: number;
      thoughtsTokenCount?: number;
      toolUsePromptTokenCount?: number;
    };
  }> };
}

export class GeminiApiProvider extends ApiProvider {
  /** 使用 Gemini 原生系统指令、角色和 JSON 响应配置。 */
  constructor(config: GeminiApiConfig,
    createClient: (options: { apiKey: string; httpOptions?: { baseUrl: string } }) => GeminiApiClient) {
    const { model, apiKey, baseURL, calculateCost } = config;
    if (!apiKey.trim()) throw new Error('模型密钥配置为空');
    let client: GeminiApiClient;
    try {
      client = createClient({ apiKey, ...(baseURL === undefined ? {} : { httpOptions: { baseUrl: baseURL } }) });
    } catch {
      throw new Error('模型客户端初始化失败');
    }
    super(async (request, abortSignal) => {
      const systemParts = request.messages.filter(message => message.role === 'system')
        .map(({ content }) => ({ text: content }));
      const response = await client.models.generateContent({
        model,
        contents: request.messages.filter(message => message.role !== 'system').map(({ role, content }) => ({
          role: role === 'assistant' ? 'model' : 'user', parts: [{ text: content }],
        })),
        config: {
          abortSignal, maxOutputTokens,
          ...(systemParts.length ? { systemInstruction: { parts: systemParts } } : {}),
          ...(request.output === 'json' ? { responseMimeType: 'application/json' } : {}),
        },
      });
      const usage = response.usageMetadata;
      const counts = usage?.promptTokenCount !== undefined && usage.candidatesTokenCount !== undefined ? {
        inputTokens: usage.promptTokenCount + (usage.toolUsePromptTokenCount ?? 0),
        outputTokens: usage.candidatesTokenCount + (usage.thoughtsTokenCount ?? 0),
      } : undefined;
      return { text: response.text ?? '', counts };
    }, calculateCost);
  }
}
