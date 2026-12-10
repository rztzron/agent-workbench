> 归档路径：docs/architecture/workbench/byo-agent-pipeline-v1.md

# BYO Agent Workbench 独立开源软件工程流水线架构契约（v1.0 · 1A + 2A + 3B）

> 决策编号：D-96～D-99 属于本项目。本文是独立开源仓的架构草案，不代表实现已交付。
> 隔离红线：本项目拥有独立 Git 历史，不导入其他项目的代码、配置、数据库、凭证或发布链路。目标仓库的目录规范、决策前缀及验收规则通过 .workbench.json 配置。

---

## 1. 增量架构决策（D-96 ～ D-99）

* **D-96（独立 MIT 开源定位与目标项目规则解耦）：**
  * 放弃“纯套壳编程看板向开发者收月费”的商业红海路线，将本地工作台定位于**自用提效武器 + MIT 开源本地软件工程流水线（BYO CLI / API / Skill）**：人只负责开头聊需求定规格、结尾看报告点合并，中间编码、隔离、门禁与审查全自动执行。
  * 新建独立 Git 仓库并保持干净提交历史，严禁直接从私有业务仓切分支推送；目标项目的目录规范、文档归档白名单、决策前缀、默认验收命令与代码注释规范统一通过目标仓库根目录的 `.workbench.json` 注入，实现一套工作台零改造纳管任意本地 Git 项目。

* **D-97（执行驱动双轨插拔：通用模板化 CLI Driver + 轻量多模型 API Driver · 1A）：**
  * 编码执行环节优先复用市面上成熟的本机编程 CLI，不重复造封闭 Coding Agent 轮子：实现统一 `IExecutorDriver` 端口与可配置 `TemplateCliDriver`，通过参数模板与安全子进程调用一键接入 **Codex CLI、Claude Code、Gemini CLI、Antigravity** 或任意自定义命令行 Agent。
  * 规划（Architect）与审查（Reviewer）环节内置轻量 `IModelProvider` 端口，默认提供 **`OpenAICompatibleProvider`**（`openai` SDK，Apache-2.0，通吃 OpenAI / DeepSeek / OpenRouter / 本地 Ollama）与 **`GeminiApiProvider`**（`@google/genai`，Apache-2.0），按环节自由混搭强推理模型与高性价比模型；所有模型名与端点均走配置/环境变量注入，严禁硬编码模型版本。

* **D-98（极简 Pipeline Profile 编排与标准 `SKILL.md` 自动挂载 · 2A）：**
  * 明确**不开发** n8n / Dify 式拖拽节点连线画布，以极简 **「Pipeline Profile（流水线方案）」** 管理各环节配置：用户可在 SQLite 中保存多套预设（如“省钱日常流”“硬核工程流”），在规划、编码、门禁、审查 4 个固定阶段分别通过下拉框选择对应 CLI/API Driver 并勾选挂载的本地 Skill。
  * 遵循开放 Agent Skills 标准（`agentskills.io`），内置 `SkillRegistry` 自动扫描配置的本地目录（如仓库内 `skills/` 及用户级 `~/.agents/skills/`）中的 `SKILL.md`（解析 YAML frontmatter 的 `name` / `description` 与正文指令），在派发各环节时按 Profile 勾选清单自动注入上下文。

* **D-99（本地网页内置需求拆卡与「两头人工、中间全自动」硬护栏闭环 · 3B）：**
  * 在本地 Web 工作台直接内置 **「需求对话 & 自动拆卡落盘」** 入口：用户与 Architect API 讨论需求后，一键产出经 `zod` 严格校验的结构化决策增量（`D-xx`）与带依赖关系（DAG）、文件白名单、必跑验收命令的任务卡，预览确认后直接写入本地 SQLite 看板，彻底消灭“网页复制 → 手工粘贴 → 人工逐条点派发”。
  * 用户点击 **「批准并启动流水线」** 后，状态机按 DAG 拓扑全自动推进：
    1. **Worktree 隔离：** 为每张就绪任务卡自动创建独立分支与 `git worktree` 目录（`wb/<task-id>`）；
    2. **受控执行：** 注入任务卡上下文与勾选的 `SKILL.md`，拉起配置的 CLI/API Driver；
    3. **确定性门禁（Gate · $0 Token）：** 强制执行 `git diff --name-only` 文件白名单硬校验（越界立即阻断）并运行任务卡声明的真实本地测试/构建命令；失败则截取精简 `stderr` 自动打回执行器原地重修（受最大重试次数与预算熔断器约束）；
    4. **独立审查（Review）：** 门禁全绿后，将精简 `git diff` + `D-xx` 不变量 + 任务卡约束喂给独立 Reviewer 模型/CLI，输出结构化 `PASS / REJECT`（不通过自动写入 SQLite Bug 账本并触发返修）；
    5. **人工终审合并：** 审查通过后状态置为 `READY_TO_MERGE`，停在合并卡点等待人类检视报告并一键合并回目标分支、自动清理 worktree。

---

## 2. 独立开源仓库目录结构与核心抽象端口

### 2.1 仓库骨架（pnpm Monorepo · MIT）
```text
<repo-name>/
├── LICENSE                            # MIT
├── README.md                          # 一句话定位、核心护栏演示与 3 分钟快速上手
├── .env.example                       # API Key 环境变量模板（严禁提交真实 Key）
├── .workbench.example.json            # 目标仓库规则配置示例
├── package.json / pnpm-workspace.yaml
├── docs/
│   ├── README.md
│   ├── architecture/workbench/byo-agent-pipeline-v1.md
│   └── ui/workbench/pipeline-workbench-spec.md
├── packages/
│   └── core/                          # 零 UI 依赖的核心引擎包
│       ├── src/protocol/              # 领域模型、.workbench.json Schema、zod 校验器
│       ├── src/ports/                 # IModelProvider / IExecutorDriver / ISkillRegistry / IWorktreeManager / IStateStore
│       ├── src/storage/               # SQLite 账本（decisions/tasks/profiles/runs/bugs/token_ledger）
│       ├── src/git/                   # git worktree 隔离、diff 提取与白名单硬校验
│       ├── src/drivers/               # TemplateCliDriver / OpenAICompatibleProvider / GeminiApiProvider
│       ├── src/skills/                # 标准 SKILL.md 扫描与上下文装配器
│       └── src/orchestrator/          # DAG 调度器、确定性门禁、重试熔断与审查闭环状态机
├── apps/
│   ├── server/                        # 本地轻量 HTTP + SSE 实时日志后端（默认仅绑定 127.0.0.1）
│   └── web/                           # React + Vite 本地极简暗色工作台前端
└── tests/                             # 端到端 Mock CLI + 临时 Git 仓集成验收

```

### 2.2 核心抽象端口（`packages/core/src/ports/`）
| 端口接口 | 核心职责契约 | V1 默认实现 | 许可证核查 |
|---|---|---|---|
| IStateStore | 持久化决策、任务卡 DAG、Pipeline Profile、执行流水、Bug 账本与 Token 用量 | SqliteStateStore（better-sqlite3） | MIT |
| IModelProvider | 统一多轮对话、结构化 JSON 输出（Architect 拆卡 / Reviewer 审查）与用量统计 | OpenAICompatibleProvider / GeminiApiProvider | Apache-2.0 |
| IExecutorDriver | 在指定 worktree 目录拉起外部编码 CLI 并流式回传 stdout/stderr 与退出码 | TemplateCliDriver（内置 Codex / Claude / Gemini 预设） | 原生 child_process |
| ISkillRegistry | 扫描本地目录发现合法 SKILL.md，校验大小并按 Profile 装配提示词片段 | LocalSkillRegistry | 零外部依赖 |
| IWorktreeManager | 原子创建/清理 git worktree、校验工作区干净、提取 diff 与白名单越界清单 | GitCliWorktreeManager（execFile('git', ...)） | Git GPLv2 独立进程调用（商用安全） |

## 3. 硬性接口与状态不变量（Invariants）

 * 零 Shell 拼接防注入不变量： 所有 git 命令、本机 CLI Driver（Codex / Claude / Gemini）以及子进程拉起必须使用 child_process.execFile（参数数组传递，禁止 shell: true 拼接用户输入），并支持强制超时（timeoutMs）与进程树强杀。
 * 文件白名单硬拦截不变量： 每次 Executor 执行结束后，门禁必须立即运行 git status --porcelain 与 git diff --name-only 对比任务卡 fileWhitelist（支持精确路径与受控 glob）；只要存在任何白名单之外的修改、新增或删除，必须直接判定门禁失败并阻断进入审查与合并，同时校验路径防穿越（禁止 .. 与绝对路径）。
 * 测试门禁先于 AI 审查（$0 Token 前置过滤）不变量： 必须先跑通白名单校验与任务卡声明的全部确定性验收命令（退出码全为 0），才允许调用 Reviewer API/CLI；验收命令失败时仅将截断后的 stderr（上限可配，默认 8 KB）回传 Executor 自修，杜绝用昂贵审查模型看未通过编译/单测的半成品。
 * 重试上限与预算熔断不变量： 每张任务卡与每次 Pipeline Run 必须具备硬性 maxRetries（默认 3）及 maxTokenBudget / maxCostUsd 上限；任一阈值触顶立即将任务置为 BLOCKED_MANUAL 并暂停下游依赖节点，严禁无人值守死循环烧额度。
 * DAG 拓扑与合并安全不变量： 任务卡依赖图入库前必须通过环路检测（有环直接拒绝落盘）；合并回目标分支前必须校验无冲突且仅在人类显式点击「确认合并」后执行，合并成功后自动清理对应 git worktree 与临时分支。
 * 密钥隔离、仅回环监听与注释红线： 本地服务端默认硬绑定 127.0.0.1 防止局域网暴露；所有 API Key 仅从本机环境变量或未入库的 .env 读取，严禁写入 SQLite、导出日志或目标 Git 仓库；仓库内全部新增及修改源码必须包含中文文件头职责注释与中文函数作用注释；前端 UI 改版必须先落盘视觉确认稿再编码。

## 4. 录入审核附注（开发前门禁）

1. **执行授权不能来自模型或仓库内容。** 参数数组防 Shell 拼接，Git worktree 只是隔离变更，不是沙箱。架构师生成的验收命令只能提案；用户批准可执行程序、参数、工作目录、目标仓库和 Profile 后，才能跑。执行器和门禁测试在最小权限隔离中运行，默认不带宿主密钥、生产权限或任意网络访问；出站仅给批准的提供方。禁用未经批准的 Git hooks、部署、推送和访问其他仓库。配置、Skill、模型输出与日志均不得自行改变授权；本地 API 写操作须校验来源并防跨站请求，不能只依赖回环绑定。先在可信临时测试仓验证；不运行攻击性流程。
2. **白名单与终审绑定同一候选提交。** 比较固定基线与候选完整树，另检查暂存、未跟踪及改名两端，用 NUL 分隔路径；对 symlink、子模块等未支持类型默认阻断。门禁与互审通过要记录候选 SHA 和目标基线；任一变化重新核验。依赖任务以 MERGED 为可用基线（v1 不做叠分支）；终审前不改目标分支，合入只清理本次确认的隔离分支与干净目录。Reviewer 必须独立于编码步骤，日志/差异需先截断脱敏，不将凭证或未获准的私有内容发给模型。
3. **预算区分可计量 API 和不透明 CLI。** API 调用前保守预留请求上限，并计入纠偏、返修和审查；用量不可核实时不可宣称美元/Token 硬封顶。不报告用量的 CLI 用调用次数、超时及重试上限限制；若选定方案要求硬金额或 Token 上限，则遇到未知用量阻断而非按零算。
4. **先做最小真实闭环。** 先用临时 Git 仓和 Mock CLI/API 跑通一张卡「提交 → 验收 → 独立审查 → 人工合并」，再扩为 DAG 和多提供方。软件及依赖许可证、平台支持以锁定版本实查为准。当前工作台只负责登记，不等于新流水线已可运行。
