// 职责：提供固定的离线对话响应。
/** 验证消息形状并返回固定响应，避免回显输入。 */
export function chat(body: unknown) {
  if (!body || typeof body !== 'object' || !('message' in body) ||
      typeof body.message !== 'string' || !body.message.trim()) return null;
  return { mode: 'mock', message: '本地离线模式，仅提供任务状态查询。' };
}
