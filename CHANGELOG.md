# Changelog

本文件记录 Auriga 的重要变更。格式参考 Keep a Changelog；版本号遵循语义化版本。

## [Unreleased]

### Added

- v0.2 核心契约冻结：`src/core/contracts.ts` 与 `docs/architecture/contracts.md`，覆盖回合请求/结果、事件协议、工具结果、审批与 Provider 能力描述。
- ADR-0001：单轮内核边界与依赖注入；ADR 模板与索引。
- GitHub Actions CI：Windows + Linux，Node 22.18.0 与当前 LTS。
- `RunEventEmitter`：事件信封、`seq` / `ts`、终态唯一性，以及工具调用与审批事件配对校验。
- `runTurn`：无状态回合内核，支持依赖注入、工具循环、审批 fail-closed、模型/工具预算、结构化状态、取消与 usage 聚合。
- 新增离线测试：`events.test.ts` 与 `run-turn.test.ts`，覆盖事件不变量、成功/审批/拒绝/异常/触限/取消/失败路径。
- `src/core/errors.ts`：`ProviderError` 错误归一（`aborted` / `timeout` / `network` / `http` / `parse` 与 `retryable` 标记）。
- `OpenAiCompatClient` 实现 v0.2 `LlmClient` 契约：`capabilities`、取消信号组合、usage 解析；HTTP 错误保留 `HTTP <status>` 文案并携带 `code` / `status`。
- 新增 Provider 能力、错误分类、超时/取消与兼容包装测试，共 5 条。
- 工具流水线拆分：`validation.ts`（参数解析与 Schema 校验）、`approval/{types,broker}.ts`（审批事件与 fail-closed）、`pipeline.ts`（校验 → 审批 → 执行 → 结构化结果）、`tool-catalog.ts`（回合工具快照与未知工具错误）；`runTurn` 改为经 `ToolCatalog` 解析工具，多工具调用按模型返回顺序串行处理。
- 新增离线测试：`validation.test.ts`、`approval.test.ts`、`pipeline.test.ts`、`tool-catalog.test.ts`，测试总数增至 50。

### Changed

- PRD 与 WBS 更新到 v1.2：Q-4–Q-8 采用推荐默认值，Q-1–Q-8 全部定稿。
- README 路线图与 PRD 里程碑对齐，并链接需求、WBS 与架构文档。
- `AgentTurnRequest` 增加可选 `workspaceRoot`；v0.2 暂不强制 `deadlineMs`，限时执行后置 v0.3。
- `runAgent` 改为 `runTurn` 的薄兼容包装；`ToolDefinition` 迁至 `src/core/contracts.ts`，`src/types.ts` 仅保留消息与协议类型；内置工具改为返回 `ToolResult` 并标注 `risk`。

## [0.1.0] - 2026-12-30

### Added

- 最小可运行闭环：`runAgent` 主循环、OpenAI 兼容非流式客户端、JSON 配置与单次任务 CLI。
- 两个只读内置工具：`read_file`（带行号、分页）与 `list_dir`，带工作区 `realpath` 边界校验。
- 工具错误回填（未知工具、非法 JSON、文件不存在等）与 `maxSteps` 上限。
- 6 个离线测试：循环、工具执行、越界防护、错误恢复、步数上限与协议映射。
