# WB-05 单条私有收件试点

这是只读状态试点，不是 GitHub 监听器或任务调度器。默认不配置、不显示。不开公网，不安装 systemd 单元，不接现有 Workbench 数据库，不批准、运行或合并任务。

## 信任边界

1. 管理员从现有收件器的受限账户中仅只读获得一条落盘记录。用独立可信 GitHub 读取确认仓库仍为预期的个人私有仓，核对仓库、所有者、Issue 数字 ID 和编号、作者、打开状态、标题和非 PR 身份。两者缺一不可；GitHub 评论里的短摘要只是回执提示，不是证明，也不能用当前正文重建并冒充冻结记录。
2. 适配端传入冻结行的原始规范载荷（原版 v0.1 已按键排序并输出紧凑 UTF-8 JSON；不要再转义、重排或做 Unicode 正规化）以及全长摘要。当前 GitHub 正文使用相同的生产端规则解析为规范载荷；冻结摘要为 SHA-256(`RECEIVED\n` + 精确规范载荷)。当前记录的生命周期必须真正核对；确认关闭时可用同一身份及冻结载荷标记 `open:false`，连接失败或身份不能核实时传 `current:null`。核验时间是读到可信来源的毫秒时间，不是浏览器刷新时间。支持同一 Issue 的重复导入；此试点不会认领第二条任务。
3. 使用普通用户事先创建的 0700 私有目录，账本文件不得进 Git。配置 `WB_INBOX_PILOT_DB` 为该**新建独立账本**的绝对路径，`WB_INBOX_PILOT_SCOPE` 为包含 `repositoryId, ownerId, issueId, number` 的单条数字映射。受信任适配端可从 `apps/server` 将 `{ frozen, observation: { checkedAt, current } }` JSON 通过标准输入交给 `node --import tsx scripts/import-inbox-observation.ts`；不要把正文放入命令行或日志。两行回执对象均含四个身份字段和 `open, payload, digest`。这个入口不是 HTTP，也不读取 PAT。
4. 仅在试点的回环服务使用相同配置。鉴权后的工作台状态只返回 `state, checkedAt`，浏览器过期后撤下待审批；网络断开、来源未验证或文件不可读均不显示待审批。已发现的编辑或关闭永久作废本次试点版本。后续新鲜观测不能复活它；必须人工另开试点。如长期接线另行设计最低权限的数据交接，不放宽收件账号权限。

## 验证边界

应先通过临时数据库和回环浏览器回归，再以单条真实冻结行做只读验收。没有读取到受限账号的真实冻结行，就不能声称真实接线通过。没有真机时，手机宽度浏览器测试也不代表已经对手机开放。

可复现验证（在已安装锁定依赖的开发工作树，Chrome 仅访问本地临时服务）：

```sh
packages/core/node_modules/.bin/tsx --test packages/core/tests/*.test.ts
(cd apps/web && node --import tsx ../../tests/e2e/full-pipeline-smoke.test.ts)
```
