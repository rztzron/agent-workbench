// 职责：公开本地服务的可用配置。
/** 返回唯一的离线配置。 */
export function profiles() {
  return [{ id: 'local-mock', name: '本地离线', executionEnabled: false }];
}
