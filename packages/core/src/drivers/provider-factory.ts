// 职责：从独立可信配置与明确注入的 SDK 工厂创建 API 驱动。
import OpenAI from 'openai';
import { GoogleGenAI } from '@google/genai';
import { GeminiApiProvider, type GeminiApiConfig } from './gemini-api-provider.js';
import { OpenAICompatibleProvider, type OpenAICompatibleConfig } from './openai-compatible-provider.js';

export type ProviderConfig =
  | ({ kind: 'openai-compatible' } & OpenAICompatibleConfig)
  | ({ kind: 'gemini' } & GeminiApiConfig);

export interface ProviderFactories {
  openaiCompatible: ConstructorParameters<typeof OpenAICompatibleProvider>[1];
  gemini: ConstructorParameters<typeof GeminiApiProvider>[1];
}

/** 只接受可信配置显式给出的 HTTPS 地址，或本机兼容服务。 */
function endpoint(supplied: string | undefined, fallback: string) {
  const url = new URL(supplied ?? fallback);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))) {
    throw new Error('模型 API 地址无效');
  }
  return url.toString().replace(/\/$/u, '');
}

/** 组装官方 SDK，禁用隐式重试和重定向；测试可注入无网络传输。 */
export function createSdkFactories(transport: typeof fetch = fetch): ProviderFactories {
  const direct: typeof fetch = (input, init) => transport(input, { ...init, redirect: 'error' });
  return {
    openaiCompatible: ({ apiKey, baseURL }) => {
      if (!apiKey.trim()) throw new Error('模型 API 密钥未配置');
      const base = endpoint(baseURL, 'https://api.openai.com/v1');
      const client = new OpenAI({ apiKey, baseURL: base, maxRetries: 0, logLevel: 'off', fetch: direct });
      return { chat: { completions: { create: ({ max_tokens, ...body }, options) =>
        client.chat.completions.create(new URL(base).hostname === 'api.openai.com'
          ? { ...body, max_completion_tokens: max_tokens }
          : { ...body, max_tokens }, options) } } };
    },
    gemini: ({ apiKey, httpOptions }) => {
      if (!apiKey.trim()) throw new Error('模型 API 密钥未配置');
      return new GoogleGenAI({ apiKey, enterprise: false, httpOptions: {
        baseUrl: endpoint(httpOptions?.baseUrl, 'https://generativelanguage.googleapis.com'),
        retryOptions: { attempts: 1 }, fetch: direct,
      } });
    },
  };
}

/** 根据可信连接类型选择适配器，保留结构化调用能力。 */
export function createProvider(config: ProviderConfig, factories: ProviderFactories = createSdkFactories()) {
  switch (config.kind) {
    case 'openai-compatible': return new OpenAICompatibleProvider(config, factories.openaiCompatible);
    case 'gemini': return new GeminiApiProvider(config, factories.gemini);
    default: throw new Error('未知模型驱动类型');
  }
}
