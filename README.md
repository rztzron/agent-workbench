# BYO Agent Workbench

面向本地 Git 项目的开源开发流水线：用你自己的编程 CLI 或模型 API，串起任务拆分、隔离开发、测试门禁和独立审查，最后由人确认合并。

WB-01 提供目标仓库配置、核心 TypeScript 端口、任务依赖校验和本地 SQLite 账本。流水线执行、门禁和审查由后续里程碑实现。

使用 Node.js 22.18.0 和 pnpm 10.11.0。在工作台仓库根目录运行：

```sh
pnpm install
pnpm typecheck
pnpm test
```

将 `.workbench.example.json` 复制到目标仓库根目录并命名为 `.workbench.json`，按项目设置文档归档白名单、决策前缀、默认验收命令和注释规范。验收命令以程序名和参数数组声明，执行前须经用户批准。核心测试使用临时 SQLite 数据库，无需 API Key。

- [架构契约](docs/architecture/workbench/byo-agent-pipeline-v1.md)
- [文档索引](docs/README.md)
- [MIT 许可证](LICENSE)
