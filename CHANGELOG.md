# Changelog

本文件记录 Auriga 的重要变更。格式参考 Keep a Changelog；版本号遵循语义化版本。

## [Unreleased]

### Added

- JSONL 会话持久化（WBS 2.4）：新增 `JsonlSessionStore`（`src/session/jsonl-store.ts`），每会话一个 `<sessionId>.jsonl`，首行 header 含 `schemaVersion` / 会话 id / 创建与更新时间 / system prompt / model，随后追加 message、关键 event（`permission_decision`、`compaction`）与 usage 记录；读取时校验版本、结构与会话 id，尾部半行或尾行损坏会被裁剪并通过 `repairFor(sessionId)` 报告（`droppedBytes`），中间行损坏抛出 `SessionStoreError` 且不改动文件；历史为前缀扩展时只追加，非前缀快照（如压缩）经临时文件 + rename 原子重写。
- `AgentSession` 接入 JSONL 记录：新增只读 `events` 快照，每轮从事件流配对收集 `permission_decision`（工具、调用 id、风险、摘要与决定）并随快照落盘，`resume` 时回填到新实例；`usage` 与历史一起往返。
- 新增离线测试 `test/jsonl-store.test.ts`（12 条）：header / 追加写入、跨实例 `resume` 续聊、usage 与权限决策往返、压缩事件往返、尾部半行与尾行损坏修复、合法尾行补换行、中间损坏拒绝、版本 / 结构 / sessionId 校验、非前缀原子重写、写失败不污染内存态；测试总数增至 140。
- 会话级授权表（WBS 2.3）：`src/session/grants.ts` 提供 `approvalScope(tool, args, workspaceRoot)`（路径工具取归一化绝对路径、`run_command` 取 program + args + shell、其余取规范 JSON）与 `SessionGrantTable`；`AgentSession` 收到 `allow_session` 后记录“工具 + 目标范围”授权，同会话同范围后续调用直接放行且不再询问宿主，不同工具 / 不同路径仍重新询问，取消后迟到的 `allow_session` 不记录授权；`AgentSession.grants` 返回授权快照、`revokeGrant(tool, scope)` 撤销后下次重新询问；授权仅驻留会话内存，不随 `SessionStore` 持久化，新会话或 `resume` 的会话不复用；内核 `runTurn` 仍把 `allow_session` 当作单次放行，CLI 卡片保持两项。
- 新增离线测试 `test/grants.test.ts`（10 条）：`approvalScope` 路径 / 命令 / 规范 JSON 归一，`SessionGrantTable` 增删查与快照不可变，`AgentSession` 记住 / 复用 / 撤销授权、不同工具与路径重新询问、授权不持久化且不跨会话复用、取消后迟到批准不记录；测试总数增至 128。
- 运行生命周期与取消不复活（WBS 2.2）：`src/core/abort.ts` 提供 `awaitWithSignal(promise, signal)`，取消时立即以 `AbortError` 结束并忽略上游后续结算；`AgentTurnRequest` 新增可选 `runId`，`AgentSession` 在发起前预留 run id（`activeRunId` 可查）并只转发当前活动 run 且 `runId` 匹配的事件，被取消 run 的迟到事件与模型 / 工具结果不写入会话；模型调用、审批回调与工具执行三处均与取消信号竞速，忽略 `signal` 的客户端、审批回调或工具会被立即中止且其迟到返回值被丢弃；`runTurn` 校验 `runId` 为非空字符串。
- 新增离线竞态测试 6 条：`run-turn.test.ts` 覆盖预留 `runId` 与校验、忽略信号的模型调用、取消后才批准的审批；`approval.test.ts` 覆盖忽略信号的审批回调；`pipeline.test.ts` 覆盖忽略信号的工具；`session.test.ts` 覆盖活动 run 预留 id 与取消后迟到响应被忽略；测试总数增至 118。
- 会话层 `AgentSession`（WBS 2.1）：`src/session/session.ts` 持有消息历史、system prompt、串行回合队列、运行状态与累计 usage，提供 `create / resume / send / cancel`，历史经请求传入无状态 `runTurn`；并发 `send` 按提交顺序排队，`cancel` 中止当前活动 run 且队列中消息继续执行；`src/session/store.ts` 定义 `SessionStore` 接口（`load` / `save`、`StoredSession` 快照、`SESSION_SCHEMA_VERSION = 1`）与 `InMemorySessionStore`；`src/index.ts` 导出会话模块。
- 新增离线测试 `test/session.test.ts`（12 条）：system prompt 与历史分离、输入校验、空消息拒绝、usage 跨轮累计、存储快照与 `resume` 回填、缺失 / 不兼容 / 损坏会话报错、并发发送串行化、取消后队列续跑、无活动 run 取消为 no-op、存储失败不污染历史、消息快照不可变；测试总数增至 112。

## [0.2.0] - 2026-12-31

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
- 动手工具：`write_file`（工作区内创建 / 覆盖，1 MiB 上限，父目录 `realpath` 边界，拒写符号链接与非普通文件，返回写入字节数）、`edit_file`（默认唯一匹配，0 次 / 多次报错，显式 `replace_all: true` 全替换）、`run_command`（默认 `spawn(program, args)` 不经 shell，`shell: true` 显式开启，超时默认 60 000 ms，stdout / stderr 各截断至 20 000 字符，取消 / 超时终止进程树，结构化返回退出码与双流）；三者分别标注 `risk: "write"` / `"write"` / `"exec"`，经流水线审批；`allBuiltinTools()` 导出五个内置工具。
- 新增离线测试 `tools.test.ts`（12 条），覆盖写入 / 越界 / 符号链接 / 超限 / 非普通文件 / 唯一与多匹配替换 / 退出码与 cwd / 元字符字面量 / `shell: true` / 超时 / 截断 / 取消杀进程 / 拒审批不落盘 / 审批放行；测试总数增至 62。
- ADR-0002：命令执行策略与审批默认值（`run_command` 默认不经 shell、超时 60 秒、输出截断上限、审批三选项与非 TTY 默认拒绝、`edit_file` 多匹配 `replace_all`）。
- CLI 事件驱动与审批交互：`src/cli.ts` 只订阅 `AgentEvent` 渲染工具进度、审批卡与工具结果到 stderr；TTY 下以 `允许本次执行？[y/N]` 询问（仅 `y` / `yes` 放行 `allow_once`），非 TTY 默认拒绝并打印提示；保留 `-c/--config`、`-m/--model`、`-h/--help`、`-v/--version`；退出码 0 / 1 / 2 / 3 / 130 区分成功、运行失败、用法错误、配置错误与取消（SIGINT）。
- 配置扩展：`agent.maxToolCalls`、`tools.commandTimeoutMs`、`tools.commandOutputChars`、`approval.nonInteractive`（仅允许 `"deny"`，拒绝自动放行或 bypass）；`createRunCommandTool({ defaultTimeoutMs, maxOutputChars })` 让装配层传入命令默认值，`runCommandTool` 与 `allBuiltinTools()` 保持原常量兼容。
- 新增离线测试：`cli.test.ts`（8 条）与 `config.test.ts`（8 条），覆盖参数解析、渲染、TTY / 非 TTY 审批、配置默认值与校验、示例配置与命令工厂；测试总数增至 78。
- 内核场景测试 `test/scenarios.test.ts`（11 条）：成功完成、多步工具循环、未知工具、坏参数、审批拒绝 / 允许、取消、模型触限、工具触限、工具异常与多工具串行。
- 事件 golden 夹具 `test/fixtures/golden/`（completed、tool-loop、approval-allowed、approval-denied、max-tool-calls、aborted）与 `test/golden.test.ts`（7 条）：固定 clock / idGenerator 断言完整事件序列、seq 单调、唯一 run_finish、终止后无事件及 toolCallId / requestId 配对。
- CLI 端到端测试 `test/cli-e2e.test.ts`（4 条）：本地 mock OpenAI 兼容服务覆盖成功任务、非 TTY 审批拒绝、TTY 审批允许与 SIGINT 取消（退出码 130）；`test/helpers/cli-preload.mjs` 为测试子进程提供可控的 TTY / SIGINT 行为。
- 测试总数增至 100。

### Changed

- PRD 与 WBS 更新到 v1.2：Q-4–Q-8 采用推荐默认值，Q-1–Q-8 全部定稿。
- README 路线图与 PRD 里程碑对齐，并链接需求、WBS 与架构文档。
- `AgentTurnRequest` 增加可选 `workspaceRoot`；v0.2 暂不强制 `deadlineMs`，限时执行后置 v0.3。
- `runAgent` 改为 `runTurn` 的薄兼容包装；`ToolDefinition` 迁至 `src/core/contracts.ts`，`src/types.ts` 仅保留消息与协议类型；内置工具改为返回 `ToolResult` 并标注 `risk`。
- 版本号升至 `0.2.0`；`auriga.config.example.json` 与 README 配置参考同步新增字段。
- CLI 收到 SIGINT 时暂停 stdin，避免管道句柄阻止进程退出。

## [0.1.0] - 2026-12-30

### Added

- 最小可运行闭环：`runAgent` 主循环、OpenAI 兼容非流式客户端、JSON 配置与单次任务 CLI。
- 两个只读内置工具：`read_file`（带行号、分页）与 `list_dir`，带工作区 `realpath` 边界校验。
- 工具错误回填（未知工具、非法 JSON、文件不存在等）与 `maxSteps` 上限。
- 6 个离线测试：循环、工具执行、越界防护、错误恢复、步数上限与协议映射。
