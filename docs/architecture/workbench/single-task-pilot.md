# WB-04 单任务真实试点

不启动服务、不触碰生产、不配置付费 API、不执行合并。本机手动批准一份
0600 的 `approved.json` 后，由 worker 自动领取。当前仅限 VPS 上私有临时
目录的 `target` Git 仓、main 固定基线、一个根目录 JavaScript 文件、既有
Node 单测；不得拿真实业务项目、秘密或来源不明的仓库做试点。

执行引擎：反重力的本机套餐以 sandbox/plan 模式提交一个结构化文件提案；
可信宿主核对文件名后落盘，创建的候选 commit 不写目标分支。之后在
Bubblewrap 无网络、只读目录内顺序运行 `node --check` 和 `node --test`。
门禁失败把脱敏错误分类传回下一次执行。通过门禁后才用独立 Codex
套餐审查同一提交。也可在批准清单的 `models: { coding, review }` 中指定反重力的 Gemini 编码与 Claude 审查模型 ID，两阶段各开独立会话。模型从批准配置读取，不在代码固定版本。任何未结算、超额或无法证明的步骤都不进入合并。

运行方式（在安装好依赖的 `packages/core` 目录）：

```sh
flock -n "$pilot/worker.lock" node --import tsx src/orchestrator/local-single-run.ts \
  "$pilot/approved.json" "$pilot"
```

`execution.json` 为该试点的脱敏流水凭证，记录授权摘要、运行 ID、候选、
阶段与预留调用次数。完成阶段可重放；结果未知的调用停在人工卡点。
本机操作员确认审查子进程未发出请求时，才可使用
`--resume-review-once` 保留原凭证、在原上限内补一次同 SHA 审查。
预算硬指标是套餐调用次数与单次超时，不声称能限制套餐实际 token 数或美元成本；
不会调用计费 API。模块在读写运行凭证前先通过本地 SQLite 锁拒绝并发，外层 flock 仅提供额外保护。

## AutoFactory 未来入口

建议固定到独立的内部版本命名空间：
- `POST /internal/v1/task-submissions`：接收外部请求 ID 与任务规格，只创建待人工批准的提案；相同 ID 同载荷幂等，不同载荷冲突。禁止外部指定任意 shell、套餐账号或工作路径。
- `GET /internal/v1/runs/:runId`：查询任务 ID、阶段、尝试次数、预算预留及是否需人工。
- `GET /internal/v1/runs/:runId/result`：返回基线、候选 SHA、门禁及审查凭证；不输出密钥、原始模型日志或可执行命令。

以上仅为接口预留，未暴露网络路由。现有 loopback HTTP 不自动铸造批准，
试点持久化未接入主 SQLite 账本。本次不联动 AutoFactory、不合并。

## VPS 实测记录（2026-12-12）

- 第一张独立临时卡：反重力生成候选 `3c5b4d0`，隔离语法和单测全过；
  Codex 审核未返回可用结论，预算卡点停在 `BLOCKED_MANUAL`。
- 第二张独立临时卡 `WB-RANGE-SMOKE`：Gemini 编码，Claude 另开会话复核，
  两次套餐调用。门禁与审核均绑定 `a04bdf83e25514f1a6cf19f40e5fe36f2b4790b6`，
  记录为 `READY_TO_MERGE`，只修改 `range.mjs`，未合并 `main`。
- 实测证明首轮通过的正向链与审核不通过/不确定时安全停住；
  自动返修的完整路径仍用 Mock 验证，未特意耗真实额度制造失败。
