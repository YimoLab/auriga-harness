# Auriga 工作分解结构（WBS）与实施计划

| 项目 | 内容 |
|---|---|
| 文档版本 | v1.2.10（Q-1–Q-8 已定稿） |
| 编写日期 | 2026-12-30 |
| 需求基线 | [PRD.md](./PRD.md) v1.2 |
| 代码基线 | v0.1.0，提交 `1b300e9`（`origin/main`） |
| 规划范围 | v0.2.0 内核边界 → v0.3.0 会话与可恢复 → v0.4.0 扩展与多代理，以及贯穿的工程质量工作 |
| 执行状态 | 2027-01-01：0.1–0.3、1.1.1、1.1.2、1.2.1–1.2.5、1.3、1.4.1–1.4.5、1.5.1–1.5.4、1.6.1、1.6.2、1.7.1–1.7.4、2.1、2.2、2.3、2.4、5.1 已完成；M1（v0.2.0）发布门禁通过，下一步从 2.5 `--resume` 与 CLI 会话开始 |

---

## 0. 一页概览

**53 个工作包，估算 35.0 人日，预留 15% 缓冲（5.25 人日），计划总量 40.25 人日。** 按 1 名熟悉 TypeScript / Node.js 的开发者全职（5 人日 / 周）约 8–9 周；具体情景见第 5 节。

| 阶段 | 编码 | 主题 | 人日 | 结束门禁 |
|---|---|---|---:|---|
| M0 | `0.x` | 基线同步与需求评审 | 0.75 | G0：PRD / WBS 定稿，代码基线同步 |
| M1 | `1.x` | v0.2.0 内核边界与动手能力 | 12.25 | G1：v0.2.0 发布 |
| M2 | `2.x` | v0.3.0-a 会话、取消与持久化 | 7.25 | C1：v0.3.0 内部检查点 |
| M3 | `3.x` | v0.3.0-b 流式、重试、压缩与可靠性 | 7.00 | G2：v0.3.0 发布 |
| M4 | `4.x` | v0.4.0 扩展与多代理 | 6.50 | G3：v0.4.0 发布 |
| M5 | `5.x` | 持续工程质量 | 1.25 | 每版 Gate 检查 |
|  |  | **任务小计** | **35.00** |  |
|  |  | 风险缓冲 15% | 5.25 | 用于吸收估算偏差，按门禁释放 |
|  |  | **计划总量** | **40.25** |  |

> 范围与优先级以 [PRD.md](./PRD.md) 第 6 节为准。本 WBS 中标注“测试”的工作包虽列在实现之后，实际应随实现同步编写，不完全串行。

---

## 1. 编码与估算约定

1. **编码**：`阶段.子项.任务`；工作包 ID 在本文档内唯一，用于依赖、追踪与进度勾选。
2. **人日定义**：1 人日 = 1 个完整工作日（约 6 小时有效编码 / 测试时间，不含会议与等待）。
3. **估算前提**：1 名熟悉 TypeScript / Node.js、读过 v0.1 源码的开发者；需求不中途大改；不包含评审等待、账号操作（GitHub / npm 发布）与付费 API 费用。
4. **精度**：初次规划，整体不确定性约 ±30%；v0.2.0 完成门禁后根据实测速度重新估算 v0.3 / v0.4，不追溯修改已完成项。
5. **缓冲**：5.25 人日不分配给具体工作包，仅在阶段门禁评估是否释放；任务估算本身不预扣缓冲。
6. **完成定义**：工作包“完成”= 交付物存在 + 对应测试通过 + 相关文档 / ADR 更新；里程碑“完成”= 第 4 节 Gate 清单全部满足。
7. **优先级**：P0 为所属里程碑必须；P1 可顺延；P2 仅调研 / 后置。P1 顺延清单见第 7 节。

---

## 2. 工作包总表

### 2.1 M0 基线同步与需求评审（0.75 人日）

| WBS | 工作包 | 交付物 / 完成标准 | 前置依赖 | 人日 |
|---|---|---|---|---:|
| 0.1 | 基线同步与 v0.1.0 核对 | 本地 `E:\Yimo\Auriga\auriga-harness` 快进到 `origin/main`（`1b300e9`）；确认 Node ≥ 22.18；记录 `npm run typecheck`、`npm run build`、`npm test` 实际结果（旧 6 测试通过）；`docs/` 两种文档保留 | — | 0.25 |
| 0.2 | PRD 与 WBS 评审定稿并提交 | 作者审阅 PRD、WBS；**Q-1–Q-8 已于 2026-12-31 全部定稿**（Q-4–Q-8 采用推荐默认值）；两文档与评审结论提交到仓库 | 0.1、本文件 | 0.25 |
| 0.3 | 工程治理基建 | `docs/adr/0000-template.md`（决定 / 备选 / 代价模板）；`CHANGELOG.md`（首条 v0.1.0）；README 路线图或 `docs/roadmap.md` 与 PRD 里程碑一致 | 0.2 | 0.25 |
|  | **小计** |  |  | **0.75** |

**G0 退出标准**：远端同步完成且旧测试通过；PRD / WBS 经作者确认；ADR 模板与 CHANGELOG 就绪；Q-1–Q-8 均已定稿。

### 2.2 M1 v0.2.0 内核边界与动手能力（12.25 人日）

| WBS | 工作包 | 交付物 / 完成标准 | 前置依赖 | 人日 |
|---|---|---|---|---:|
| 1.1.1 | 核心契约定稿 | `contracts` 类型与 `docs/architecture/contracts.md`：`AgentTurnRequest`、`AgentRunResult`、`RunStatus`、`EventEnvelope`、`AgentEvent`、`ToolResult`、`ApprovalRequest`、`ApprovalDecision`、`LlmClient` 能力描述；**已于 2026-12-31 冻结为 v0.2 契约**（`src/core/contracts.ts` 与 `docs/architecture/contracts.md`） | 0.2 | 0.50 |
| 1.1.2 | ADR-0001 内核边界 | 记录：`runTurn` 无状态、宿主全注入、会话 / 存储分离、旧 `runAgent` 保留为薄包装、Event 不直接驱动 UI；**已于 2026-12-31 落盘**（`docs/adr/0001-turn-kernel-boundary.md`） | 1.1.1 | 0.25 |
| 1.2.1 | 事件信封与发射器 | `events.ts`：`runId` / `seq` / `ts` 生成，`seq` 从 1 单调递增；`run_finish` 后拒绝发任何事件；`clock` / `idGenerator` 可注入；单测。**已于 2026-12-31 完成**：`src/core/events.ts` + `test/events.test.ts`，同时校验工具/审批配对 | 1.1.1 | 0.50 |
| 1.2.2 | `runTurn` 主体与依赖注入 | `turn.ts`：按 `messages + tools` 驱动模型 / 工具循环；client、tools、emit、clock、idGenerator、approval、signal、limits 全部经请求注入；不 import 会话 / 存储；脚本化 fake client 可完成完整回合。**已于 2026-12-31 完成**：`src/core/turn.ts` + `test/run-turn.test.ts`；新增可选 `workspaceRoot` 供工具上下文注入 | 1.1.1、1.2.1 | 1.00 |
| 1.2.3 | 结构化结果与状态映射 | `AgentRunResult` 五类 `status`（completed / max_model_calls / max_tool_calls / aborted / failed）、`finalText`、`messages`、`usage?`；触限优先级确定并写入代码 / 文档；旧 `MaxStepsExceededError` 兼容；单测。**已于 2026-12-31 完成**：状态映射与触限测试入 `test/run-turn.test.ts`，旧 `runAgent` 路径保持兼容 | 1.2.2 | 0.50 |
| 1.2.4 | 取消语义 | `AbortSignal` 贯通模型请求与工具执行；取消后不再发起新模型 / 工具调用，不再发非终止事件；重复取消幂等；结果 `status = aborted`；覆盖“模型调用中取消”“工具执行中取消”单测。**已于 2026-12-31 完成**：AbortSignal 注入 `client.chat` 与工具上下文；已完成的工具调用补发 aborted 结果以保持 `tool_call_start/result` 配对 | 1.2.2 | 0.50 |
| 1.2.5 | `runAgent` 兼容包装 | 旧入口改为基于 `runTurn` 的薄包装；旧 6 测试全部通过；README 标注其为便捷包装而非内核。**已于 2026-12-31 完成**：`src/loop.ts` 只组装消息、适配旧 `LlmClient` / `ToolRegistry`、映射旧事件并把触限转为 `MaxStepsExceededError` | 1.2.2–1.2.4 | 0.25 |
| 1.3 | Provider 能力描述与错误归一 | `LlmClient` 能力声明（supportsTools / streaming / usage）；错误归一为超时 / 网络 / HTTP / 解析类别；旧 OpenAI 兼容客户端迁移到新契约；核心与 CLI 中无 provider 名特判；单测。**已于 2026-12-31 完成**：`OpenAiCompatClient implements` 新契约并声明 `capabilities`；`src/core/errors.ts` 提供 `ProviderError`（kind / code / retryable），429、5xx、超时、网络可重试；支持取消组合信号与 usage 解析 | 1.1.1 | 0.50 |
| 1.4.1 | 工具契约升级 | `ToolDefinition` 增加类别（read / write / exec）与副作用元数据；`execute(args, ctx)` 的 ctx 含 `workspaceRoot`、`signal`、进度回调；返回 `ToolResult`；内置只读工具迁移，旧接口经适配器保留。**已于 2026-12-31 完成**：`read_file` / `list_dir` 使用 `risk: "read"` 并返回 `ToolResult`；`ToolRegistry.definitions()` 提供 turn 快照，`execute()` 保留字符串门面 | 1.1.1 | 0.50 |
| 1.4.2 | Schema 校验模块 | `validation.ts`：JSON 可解析、对象、必填、字段类型、`additionalProperties: false`；未知工具与非法参数返回结构化错误且不进入审批 / 执行；单测覆盖缺必填、类型错、多余字段、坏 JSON、未知工具。**已于 2026-12-31 完成**：`src/core/validation.ts` + `test/validation.test.ts` | 1.4.1 | 0.50 |
| 1.4.3 | 审批类型、回调与 fail-closed | `approval/types.ts` + `broker.ts`：`deny` / `allow_once` / `allow_session` 请求与决策；无审批回调时需审批工具直接拒绝并给出明确错误；不提供任何静默默认放行；单测。**已于 2026-12-31 完成**：`src/core/approval/types.ts`、`src/core/approval/broker.ts` + `test/approval.test.ts` | 1.1.1 | 0.50 |
| 1.4.4 | 工具执行流水线 | `pipeline.ts`：校验 → 策略 / 审批 → 执行（带 signal / 进度）→ 结构化结果 → 事件；每阶段可单测；拒审批时执行函数不被调用；执行异常捕获为 `isError`。**已于 2026-12-31 完成**：`src/core/pipeline.ts` + `test/pipeline.test.ts` | 1.4.1–1.4.3 | 0.75 |
| 1.4.5 | 工具目录快照与 `toolCallId` 关联 | turn 开始时固定工具目录快照；每次工具调用唯一 `toolCallId`；`tool_call_start` 与 `tool_result` 成对；同一助手回复的多个 tool calls 按文档化策略处理并逐个给出结果 / 错误；单测。**已于 2026-12-31 完成**：`src/core/tool-catalog.ts` + `test/tool-catalog.test.ts`；`runTurn` 改为经 `ToolCatalog` 快照解析工具，多调用按模型顺序串行处理 | 1.4.4 | 0.50 |
| 1.5.1 | `write_file` 工具 | 工作区内创建 / 覆盖（`realpath` 边界，防符号链接越界）；大小上限；返回字节数或结构化错误；测试正常、越界、符号链接、超限、拒审批不落盘。**已于 2026-12-31 完成**：`src/tools.ts` 新增 `writeFileTool`（`risk: "write"`、1 MiB 上限、父目录 realpath 边界、拒写符号链接与非普通文件、返回字节数）；`test/tools.test.ts` 覆盖正常写入 / 越界 / 缺父目录 / 超限 / 非普通文件 / 符号链接 / 拒审批不落盘 / 审批放行写入 | 1.4.4 | 0.50 |
| 1.5.2 | `edit_file` 工具 | 工作区内字符串替换；**默认唯一匹配，0 次 / 多次均返回明确错误；提供显式 `replace_all: true` 选项（默认 `false`）替换全部匹配**（Q-3 已定稿）；测试唯一匹配成功、0 匹配失败、多匹配未置位失败、多匹配置位全部替换、越界、拒审批不改文件。**已于 2026-12-31 完成**：`editFileTool`（`risk: "write"`、`old_string` 非空、0 次 / 多次报错、显式 `replace_all` 全替换、编辑后超限报错）；`test/tools.test.ts` 覆盖唯一 / 0 次 / 多次未置位 / 多次置位 / 越界 / 缺文件 / 非法参数 / 拒审批不改 | 1.4.4 | 0.50 |
| 1.5.3 | `run_command` 工具 | **给模型调用的执行工具**（非 `auriga` CLI 入口）：模型在 agent 循环中调用，在 workspace cwd 运行 `npm test` 等命令；**默认不经 shell（`spawn(program, args)`），需要管道 / 重定向时参数显式开启；超时默认 60 秒、可配置**（Q-1 已定稿）；输出截断、退出码、stdout / stderr 结构化返回；取消时终止子进程（Windows 下进程树）；测试正常退出、非零退出、超时（默认 60s）、截断、取消、拒审批不启动进程、元字符不被解释。**已于 2026-12-31 完成**：`runCommandTool`（`risk: "exec"`、默认 `spawn(program, args)` 无 shell、`shell: true` 显式开启、`timeout_ms` 默认 60 000、`MAX_COMMAND_OUTPUT_CHARS = 20 000` 截断、Windows `taskkill /T /F` 与 POSIX 进程组杀树、结构化 `details`）；`test/tools.test.ts` 覆盖退出码 / cwd / 元字符字面量 / shell:true / 超时 / 截断 / 取消杀进程 / 拒审批不启动 | 1.4.4 | 1.00 |
| 1.5.4 | ADR-0002 命令执行策略与审批默认值 | 写入已确认决定：`run_command` 默认不经 shell、超时默认 60s、截断上限；审批三选项（拒绝 / 本次允许 / 会话内允许）且非 TTY 默认拒绝；`edit_file` 多匹配报错并提供显式 `replace_all`；更新示例配置。**已于 2026-12-31 完成**：`docs/adr/0002-command-execution-and-approval-defaults.md` 已接受并登记到 ADR 索引；`allBuiltinTools()` 导出五个内置工具 | 1.5.3 | 0.25 |
| 1.6.1 | CLI 事件驱动与审批交互 | CLI 只订阅 `AgentEvent` 渲染，不读内核内部状态；TTY 审批卡显示工具名 / 参数摘要 / 风险，v0.2 提供“拒绝 / 本次允许”两个选项（`allow_session` 类型已在契约中保留，会话级授权由 2.3 在 v0.3 落地）；非 TTY 默认拒绝并提示；保留 `-c`、`-m`、`-h`、`-v`；进度 stderr、最终回答 stdout；退出码区分用法 / 配置 / 运行失败 / 取消。**已于 2026-12-31 完成**：`src/cli.ts` 重写为 `runTurn` + `renderEvent` + `createApprovalCallback`，退出码 0/1/2/3/130，SIGINT 取消；`test/cli.test.ts` 8 条用例；`npm test` 70/70 通过 | 1.2.1–1.2.4、1.4.4、1.5.1–1.5.3 | 0.75 |
| 1.6.2 | 配置、示例与版本 0.2.0 | `loadConfig` 支持新增配置（审批默认、超时、上限）；`auriga.config.example.json`、README、CHANGELOG、`package.json` 版本同步到 0.2.0。**已于 2026-12-31 完成**：`AurigaConfig` 新增 `agent.maxToolCalls`、`tools.{commandTimeoutMs, commandOutputChars}`、`approval.nonInteractive`（仅允许 `"deny"`）；`createRunCommandTool` 工厂与 `allBuiltinTools(options)`；`test/config.test.ts` 8 条用例；版本号、示例配置、README、CHANGELOG 同步；`npm test` 78/78 通过 | 1.6.1 | 0.25 |
| 1.7.1 | 内核单测扩展 | 脚本化 fake LLM 场景：成功完成、多步工具循环、未知工具、坏参数、审批拒绝、审批允许、取消、模型触限、工具触限、工具异常、多工具调用；全部离线、无 API key。**已于 2026-12-31 完成**：`test/scenarios.test.ts` 11 条场景用例；`npm test` 100/100 通过 | 1.2.1–1.2.4、1.4.1–1.4.5、1.5.1–1.5.3 | 1.00 |
| 1.7.2 | 事件 golden 夹具 | 固定 clock / idGenerator / fake client 的期望事件序列；断言 `seq` 单调、唯一 `run_finish`、`run_finish` 之后无事件、toolCallId 配对。**已于 2026-12-31 完成**：`test/fixtures/golden/` 六个夹具（completed / tool-loop / approval-allowed / approval-denied / max-tool-calls / aborted）+ `test/golden.test.ts` 7 条用例 | 1.2.1、1.7.1 | 0.50 |
| 1.7.3 | CLI 端到端测试 | 本地 mock OpenAI 兼容服务：成功任务、审批拒绝、审批允许、取消；断言退出码、stdout / stderr 内容与顺序；不联网。**已于 2026-12-31 完成**：`test/cli-e2e.test.ts` 4 条用例 + `test/helpers/cli-preload.mjs`（可控 TTY / SIGINT） | 1.6.1 | 0.50 |
| 1.7.4 | 发布 v0.2.0 门禁检查 | typecheck / build / test 全绿；旧 6 测试通过；README、CHANGELOG、ADR-0001 / 0002 齐全；打 tag `v0.2.0`（推送与 npm 发布按 Q-6）。**已于 2026-12-31 完成**：`npm run typecheck`、`npm run build`、`npm test` 100/100 通过；README、CHANGELOG、WBS 同步；`package.json` / `package-lock.json` 版本 0.2.0；tag `v0.2.0` 已打并推送 | 阶段 1 全部 | 0.25 |
|  | **小计** |  |  | **12.25** |

### 2.3 M2 v0.3.0-a 会话、取消与持久化（7.25 人日）

| WBS | 工作包 | 交付物 / 完成标准 | 前置依赖 | 人日 |
|---|---|---|---|---:|
| 2.1 | `AgentSession` 会话层 | `session/session.ts`：`create / resume / send / cancel`；持有消息历史、system prompt、队列与运行状态；组合 `runTurn`，历史经请求传入；连续两轮 `send` 的第二轮请求含第一轮历史；存储实现可替换。**已于 2026-12-31 完成**：`src/session/session.ts`、`src/session/store.ts`（`SessionStore` + `InMemorySessionStore`）；`test/session.test.ts` 12 条用例；`npm test` 112/112 通过 | 1.7.4（G1） | 1.25 |
| 2.2 | 运行生命周期与取消不复活 | 单会话同时只有一个活动 run；发送前建立 run 并绑定取消令牌；Stop 后旧 run 的延迟事件 / 回调被忽略，不写入会话、不再发射；`runId` 归属正确；竞态单测。**已于 2026-12-31 完成**：`src/core/abort.ts`（`awaitWithSignal` 与原语竞速），`AgentTurnRequest.runId` 可选预留、`runTurn` 消费预留 id，模型调用 / 审批回调 / 工具执行三处均与 `signal` 竞速，取消后迟到的返回值被丢弃；`AgentSession` 在 `runTurn` 前预留 `runId`（`activeRunId` 可查），事件发射器只放行当前活动 run 且 `runId` 匹配的事件；`test/run-turn.test.ts`、`test/approval.test.ts`、`test/pipeline.test.ts`、`test/session.test.ts` 新增 6 条竞态 / 预留用例；`npm test` 118/118 通过 | 2.1 | 0.75 |
| 2.3 | 会话级授权表 | `allow_session` 在当前会话生效；授权键为“工具 + 目标范围”；可查询 / 撤销；新会话不复用；同会话同范围不再询问；不同工具 / 不同路径重新询问；单测。**已于 2027-01-01 完成**：`src/session/grants.ts`（`approvalScope` + `SessionGrantTable`），`AgentSession.grants` 查询、`revokeGrant` 撤销、`allow_session` 记录授权、同范围命中自动放行、授权仅驻留内存且不随 `SessionStore` 持久化 / 不跨会话复用；`test/grants.test.ts` 10 条用例；`npm test` 128/128 通过 | 2.1、1.4.3 | 0.50 |
| 2.4 | JSONL SessionStore | `session/store.ts` 接口 + `jsonl-store.ts`：首行 header 含 `schemaVersion` 与会话 id；追加消息记录与关键事件记录（权限决策、压缩）；读取时校验版本与结构；尾部半行 / 损坏有明确处理；写入失败不污染内存态；写→读→消息一致及损坏用例测试。**已于 2027-01-01 完成**：`src/session/store.ts` 扩展 `SessionEventRecord`、`StoredSession.events` / `usage` 与共享校验；新增 `src/session/jsonl-store.ts`（`JsonlSessionStore`：header + message / event / usage 记录，前缀扩展追加、非前缀快照临时文件原子重写，尾部半行 / 尾行损坏裁剪并经 `repairFor` 报告，中间损坏、版本 / 结构 / sessionId 不符报 `SessionStoreError`，写失败不污染内存态）；`AgentSession.events` 记录权限决策并随快照落盘、`resume` 回填；`test/jsonl-store.test.ts` 12 条用例；`npm test` 140/140 通过 | 1.1.1、2.1 | 1.50 |
| 2.5 | `--resume` 与 CLI 会话 | `auriga --resume <sessionId>` 与可选 `--session <id>`；新建 Session 实例加载 JSONL 后可续聊且第二轮请求含历史；未知 id 报错清楚；CLI 端到端测试 | 2.1、2.4 | 0.75 |
| 2.6 | 队列 / steering / follow-up | 运行中用户可排队消息；安全点插入 steering；当前 run 自然结束后续跑；本里程碑至少完成排队 + 取消，steering / follow-up 为 P1；单测 | 2.1、2.2 | 1.00 |
| 2.7 | 会话层测试集 | 跨实例恢复（模拟进程重启）、损坏尾部、取消竞态、授权作用域、队列；全部离线、无 API key；`npm test` 脚本纳入新测试文件 | 2.1–2.6 | 1.25 |
| 2.8 | ADR-0003 会话与 JSONL 格式 | 记录记录粒度（header + 消息 + 关键记录）、`schemaVersion`、损坏 / 恢复语义、单进程单会话边界、快照 / 分叉后置（PRD Q-4、Q-8） | 2.4 | 0.25 |
|  | **小计** |  |  | **7.25** |

**C1 内部检查点**：会话可多轮、可持久化、可恢复、可取消且旧 run 不复活；全部会话测试通过。此时 v0.3.0 尚未发布，继续进入 M3。

### 2.4 M3 v0.3.0-b 流式、重试、压缩与可靠性（7.00 人日）

| WBS | 工作包 | 交付物 / 完成标准 | 前置依赖 | 人日 |
|---|---|---|---|---:|
| 3.1 | OpenAI 兼容 SSE 流式 | provider 支持 `/chat/completions` SSE 解析；文本增量转 `text_delta`；解析 usage；非流式作为回退；mock SSE 测试：增量拼接等于最终文本、断流 / 非法 chunk 归为可分类错误、usage 正确进入结果 / 事件 | 1.7.4（G1） | 1.25 |
| 3.2 | 重试策略 | 超时 / 网络 / 429 / 5xx 可重试，其余 4xx 与解析错误不可重试；指数退避、次数上限、可被 signal 取消；只发 `retry` / attempt 事件，一次 run 仍只有 1 个 `run_finish`；重试耗尽 `status = failed`；分类与取消单测 | 3.1、1.3 | 1.00 |
| 3.3 | Token 预算估算 | `context/tokens.ts`：估算请求 token、为输出预留、阈值可配置；预算触发条件被触发时在事件 / 结果中体现；估算函数单测；provider 提供 usage 时做校准 | 1.1.1、3.1 | 0.50 |
| 3.4 | 第一层微压缩 | `context/microcompact.ts` 纯函数、零 LLM 调用：每次模型调用前截短 / 清空旧工具结果与命令输出，保留最近 N 条，不修改本回合已发送前缀（保护 prompt cache）；单测：旧长输出被截短、最近内容保留、已发送前缀不变、无新增模型调用 | 3.3 | 1.00 |
| 3.5 | 第二层摘要压缩 | `context/compact.ts`：第一层后仍超阈值时用 LLM 生成摘要，以 `compaction` 记录写入同一 JSONL；可恢复；摘要调用不递归触发压缩；生成失败时原历史仍完整可恢复；测试覆盖触发、恢复、失败降级 | 3.4、2.4 | 1.25 |
| 3.6 | 可观测（usage / 重试 / 压缩） | CLI 展示 usage（provider 提供时）、retry 次数、compaction 状态；事件夹具覆盖；错误类型 / 退出码整理（FR-6.4 P1） | 3.1–3.5 | 0.50 |
| 3.7 | 可靠性测试集 | SSE 解析、重试决策（重试 / 不重试 / 耗尽 / 取消）、压缩触发与恢复、失败降级、resume + compaction、超时、唯一终止事件；全部离线；`npm test` 全绿 | 3.1–3.5 | 1.25 |
| 3.8 | ADR-0004 压缩与重试默认值及 v0.3.0 发布 | 记录阈值 / 保留 N / 退避上限 / 超时默认值及理由（PRD Q-5）；更新 README、示例配置、CHANGELOG、版本 0.3.0；Gate 检查并打 tag `v0.3.0` | 3.5、3.7 | 0.25 |
|  | **小计** |  |  | **7.00** |

### 2.5 M4 v0.4.0 扩展与多代理（6.50 人日）

| WBS | 工作包 | 交付物 / 完成标准 | 前置依赖 | 人日 |
|---|---|---|---|---:|
| 4.1 | 轻量特性注册 | 每项特性声明 id / 依赖 / 冲突；启动时校验缺依赖、冲突、重复 id 并显式报错；不做 FeatureCompiler 与不可变能力快照；单测 | 3.8（G2） | 0.50 |
| 4.2 | 技能加载 | Markdown + frontmatter 解析；内置目录 + 用户目录发现；按需加载 / 渐进披露；坏 frontmatter 报错清楚；解析与加载单测 | 4.1 | 0.75 |
| 4.3 | MCP 客户端 | 使用官方 MCP SDK；配置连接、发现并注册工具为 Auriga 工具；调用超时 / 错误映射为结构化结果；关闭时清理子进程；本地 mock server 测试连接、列工具、调用、错误、关闭；不联网 | 4.1 | 1.50 |
| 4.4 | 单层子代理 | 并发池、任务派发、独立工具 / 工作区隔离策略明确、结果回收、可取消；单层不嵌套；不做 Swarm / 共享黑板；隔离、取消、回收测试 | 4.1、2.1 | 1.75 |
| 4.5 | 扩展测试集 | 技能解析与坏输入、MCP mock、子代理隔离 / 取消 / 结果；全部离线；`npm test` 纳入新测试文件 | 4.2–4.4 | 1.25 |
| 4.6 | 第二 Provider / TUI 时间盒调研 | 0.5 人日内二选一评估，产出决策记录（是否立项、理由、后续估算）；不阻塞发布，不承诺实现 | 3.8（G2） | 0.50 |
| 4.7 | ADR-0005 扩展边界与 v0.4.0 发布 | 记录扩展边界（插件不进主 webview、优先进程外权限边界；子代理单层）；更新 README、示例配置、CHANGELOG、版本 0.4.0；Gate 检查并打 tag `v0.4.0` | 4.1–4.5 | 0.25 |
|  | **小计** |  |  | **6.50** |

### 2.6 M5 持续工程质量（1.25 人日）

| WBS | 工作包 | 交付物 / 完成标准 | 前置依赖 | 人日 |
|---|---|---|---|---:|
| 5.1 | CI 流水线 | GitHub Actions：Windows + Linux 跑 typecheck / build / test；覆盖最低 Node 22.18 与当前 LTS；测试不联网、不需要 API key；**已于 2026-12-31 建立**（`.github/workflows/ci.yml`），v0.2.0 起作为发布门禁 | 0.1 | 0.50 |
| 5.2 | 发布检查清单与 CHANGELOG | 每版 Definition of Done 清单可勾选；CHANGELOG 记录破坏性变更；tag 流程文档化 | 持续 | 0.25 |
| 5.3 | 依赖与许可检查 | 每版核对运行时零新增依赖（新增需 ADR）；Apache-2.0 / NOTICE / `package.json` license 同步；`auriga.config.json` 不被提交 | 持续 | 0.25 |
| 5.4 | 文档与 ADR 维护 | README 能力 / 配置 / 路线图（或 `docs/roadmap.md`）、示例配置随版本同步；ADR 索引更新 | 持续 | 0.25 |
|  | **小计** |  |  | **1.25** |

### 2.7 合计校验

| 阶段 | 人日 |
|---|---:|
| M0 | 0.75 |
| M1（v0.2.0） | 12.25 |
| M2（v0.3.0-a） | 7.25 |
| M3（v0.3.0-b） | 7.00 |
| M4（v0.4.0） | 6.50 |
| M5（持续质量） | 1.25 |
| **任务小计** | **35.00** |
| 风险缓冲（15%） | 5.25 |
| **计划总量** | **40.25** |

---

## 3. 依赖关系与关键路径

### 3.1 依赖图（概要）

```mermaid
flowchart LR
  subgraph M0["M0 基线"]
    a01["0.1 同步"] --> a02["0.2 评审"] --> a03["0.3 治理基建"]
  end
  subgraph M1["M1 v0.2.0"]
    c11["1.1.1 契约"] --> c12["1.2 事件与 runTurn"]
    c11 --> c14["1.4 工具流水线"]
    c14 --> c15["1.5 动手工具"]
    c15 --> c16["1.6 CLI"]
    c12 --> c17["1.7 测试与发布"]
    c16 --> c17
  end
  subgraph M2["M2 v0.3.0-a"]
    d21["2.1 Session"] --> d24["2.4 JSONL"] --> d25["2.5 --resume"]
    d21 --> d26["2.6 队列"]
  end
  subgraph M3["M3 v0.3.0-b"]
    e31["3.1 SSE 流式"] --> e32["3.2 重试"]
    e33["3.3 预算"] --> e34["3.4 微压缩"] --> e35["3.5 摘要压缩"]
    e37["3.7 可靠性测试 / 3.8 发布"]
  end
  subgraph M4["M4 v0.4.0"]
    f41["4.1 特性注册"] --> f42["4.2 技能"]
    f41 --> f43["4.3 MCP"]
    f41 --> f44["4.4 子代理"]
  end
  a02 --> c11
  c17 --> d21
  d25 --> e35
  c12 --> e31
  e35 --> f41
  d25 --> f41
  e37 --> f41
```

### 3.2 关键路径

```text
0.1 → 0.2 → 1.1.1 → 1.2.1 → 1.2.2 → 1.4.1 → 1.4.4 → 1.5.3 → 1.6.1 → 1.7.3 → 1.7.4
    → 2.1 → 2.4 → 2.5 → 3.1 → 3.2 → 3.3 → 3.4 → 3.5 → 3.7 → 3.8 → 4.1 → 4.4 → 4.5 → 4.7
```

- 关键路径上任何一项延误都会推迟对应里程碑；优先保证这些工作包不被 P1 工作挤占。
- **可并行 / 错峰**：
  - `1.3 Provider 能力` 与 `1.2 / 1.4` 在契约冻结后并行；
  - `1.5.1–1.5.3` 在 `1.4.4` 完成后可并行开发（单人时顺序执行，估算是按顺序累加的）；
  - `3.1 / 3.2` 只依赖 v0.2 契约，可在 M2 会话层开发期间提前启动（本排期把它们放在 W5 后半）；
  - `4.2 技能` 与 `4.3 MCP`、`4.4 子代理` 在 `4.1` 后相互独立；
  - `4.6 调研` 可在 M4 任意时间盒执行；
  - `5.1 CI` 在 0.1 同步后即可搭建，`5.2–5.4` 贯穿各版本；
  - 各类测试（1.7.x、2.7、3.7、4.5）应随实现同步编写，表中串行排列仅为估算与依赖清晰。

### 3.3 角色与协作

| 角色 | 职责 |
|---|---|
| 开发者（1 人） | 实现、测试、文档、ADR 起草、发布执行 |
| 作者 / 产品负责人（用户） | M0 评审 PRD / WBS 与开放问题；每个 Gate 验收；决定 P1 顺延与范围变更 |
| 评审者（可由作者或助手扮演） | 代码与 ADR 评审；核对“非目标”清单，防止范围蔓延 |

---

## 4. 里程碑门禁（Gate）与验收

| 门禁 | 对应版本 | 预计时点（全职） | 必须满足的验收条件 | 产物 |
|---|---|---|---|---|
| **G0** | — | W1 | 本地同步到 `1b300e9` 且旧 6 测试通过；PRD / WBS 经作者确认提交；开放问题有结论或默认值；ADR 模板、CHANGELOG 就绪 | `docs/PRD.md`、`docs/WBS.md`、`docs/adr/0000-template.md`、`CHANGELOG.md` |
| **G1** | v0.2.0 | W3 末 | `runTurn` 无状态、依赖全注入，内核不 import 会话 / 存储；`AgentRunResult` 五类状态；`AgentEvent` golden 夹具断言 seq 单调、toolCallId 配对、唯一终止事件、终止后无事件；校验→审批→执行→结果流水线，fail-closed；`write_file` / `edit_file` / `run_command` 全部经审批，越界 / 超时 / 截断 / 取消 / 拒绝用例覆盖；CLI 审批拒绝与允许端到端通过；typecheck / build / test 全绿且旧 6 测试通过；运行时无新增依赖；README、示例配置、CHANGELOG、ADR-0001 / 0002 更新；tag `v0.2.0` | 可运行的 v0.2.0；测试与 golden 夹具；两份 ADR |
| **C1** | v0.3.0 内部 | W5 末 | `AgentSession` 多轮携带历史；JSONL 往返、损坏尾部处理；新实例 `--resume` 恢复；单会话单活动 run 且旧 run 不复活；会话授权作用域正确；会话测试通过 | 模式检查点，不发版 |
| **G2** | v0.3.0 | W6 末 | C1 条件保持；SSE 流式可用且有 mock SSE 测试；重试分类 / 上限 / 可取消，单一 `run_finish`；Token 预算与两层压缩可触发，摘要记录写入 JSONL 且可恢复，失败不丢原历史；usage 在可用时记录；`--resume`、流式与压缩联合测试通过；全部离线测试通过；ADR-0003 / 0004 与 README、CHANGELOG 更新；版本 0.3.0 打 tag | 可恢复、可流式、有压缩的 v0.3.0 |
| **G3** | v0.4.0 | W8 | 特性注册依赖 / 冲突校验；技能解析、坏输入报错；MCP 客户端通过本地 mock server 完成连接、列工具、调用、错误、关闭；单层子代理可派发、取消、回收结果，隔离策略有测试；扩展测试全部离线通过；调研决策记录落档；ADR-0005、README、示例配置、CHANGELOG 更新；版本 0.4.0 打 tag；运行时无新增依赖或已有 ADR | v0.4.0 与扩展文档 |

**门禁规则**：

1. 未满足当前 Gate 不开启下一阶段；失败项回到对应工作包修复，测试 / 文档不齐不得发布。
2. 缓冲只在 Gate 处评估释放；若某阶段超支，先启用缓冲，再考虑第 7 节 P1 顺延，最后才与作者讨论范围变更。
3. 每个 Gate 对照 PRD 第 3.4 节“非目标”检查，确认没有顺手加入范围外功能。

---

## 5. 排期假设与情景

### 5.1 估算假设

- 1 人日 = 6 小时有效工作；人日数与周数均为计划值，不是承诺交付日期。
- 单人顺序执行工作包；多人协作可以并行，但需额外沟通与集成成本，本表未计入。
- 不含评审等待、GitHub / npm 账号操作、付费 API 消耗、意外返工；这些由缓冲或日历余量吸收。
- 估算不确定性 ±30%；v0.2.0 完成后按实测速度重新基线化 v0.3 / v0.4。

### 5.2 投入情景

| 投入方式 | 每周有效人日 | 任务小计 | 含 15% 缓冲 | 预计日历工期（不计请假 / 等待） |
|---|---:|---:|---:|---|
| 全职 | 5 | 35.00 | 40.25 | 约 8–9 周 |
| 较高投入（如每周 4 天） | 4 | 35.00 | 40.25 | 约 10–11 周 |
| 业余稳定（每周 3 天） | 3 | 35.00 | 40.25 | 约 13–14 周 |
| 业余（每周 2 天） | 2 | 35.00 | 40.25 | 约 20 周 |

### 5.3 全职情景下的周计划（不含缓冲，缓冲在 Gate 处释放）

| 周 | 主要工作包 | 计划人日 | 阶段出口 |
|---|---|---:|---|
| W1 | 0.1、0.2、0.3、1.1.1、1.1.2、1.2.1–1.2.5、1.3 | 4.75 | G0 |
| W2 | 1.4.1–1.4.5、1.5.1–1.5.4 | 5.00 | — |
| W3 | 1.6.1、1.6.2、1.7.1–1.7.4；余量用于评审、修复或提前启动 2.1 | 3.25 | G1（v0.2.0） |
| W4 | 2.1–2.5 | 4.75 | — |
| W5 | 2.6、2.7、2.8、3.1、3.2 | 4.75 | C1 |
| W6 | 3.3–3.8 | 4.75 | G2（v0.3.0） |
| W7 | 4.1–4.4、4.6 | 5.00 | — |
| W8 | 4.5、4.7、5.1–5.4；其余日历用于缓冲、修复与文档收尾 | 2.75 | G3（v0.4.0） |
|  | **合计** | **35.00** |  |

> 说明：W1、W3、W8 的周计划低于 5 人日，差额用于评审、修复与缓冲，不另行摊派任务；缓冲共 5.25 人日，若全部使用则全职总工期约 8 周（35 + 5.25 = 40.25 ≈ 8.05 周），加日历余量约 8–9 周。

---

## 6. 需求到工作包的追踪矩阵

| 需求组 | 对应工作包 |
|---|---|
| FR-1 回合内核与运行协议 | 1.1.1、1.1.2、1.2.1–1.2.5、1.7.1、1.7.2 |
| FR-2 Provider 适配层 | 1.3、1.7.1、3.1、3.2、4.6 |
| FR-3 工具系统与执行流水线 | 1.4.1–1.4.5、1.5.1–1.5.4、1.6.1、1.7.1–1.7.3、2.3 |
| FR-4 会话与存储 | 2.1–2.8、3.6、4.4 |
| FR-5 上下文管理 | 3.3、3.4、3.5、3.7、3.8 |
| FR-6 流式、重试与可观测 | 1.3、3.1、3.2、3.6、3.7、1.6.1 |
| FR-7 扩展与多代理 | 4.1–4.7 |
| FR-8 CLI 体验 | 1.6.1、1.6.2、2.5、2.6 |
| FR-9 工程质量 | 0.3、1.7.1–1.7.4、2.7、3.7、4.5、4.7、5.1–5.4 |
| NFR-1 可读性 / NFR-2 可测试性 | 1.1.2、1.2.2、1.7.1、3.7、4.5、4.7 |
| NFR-3 安全性 / NFR-7 可靠性 | 1.4.3、1.4.4、1.5.1–1.5.4、1.6.1、2.2、3.2、3.7、4.7、5.3 |
| NFR-4 兼容性 / NFR-5 可移植性 | 0.1、1.2.5、1.5.3、1.6.1、3.8、5.1、5.3 |
| NFR-6 资源与性能 / NFR-8 可观测性 | 1.5.3、3.3–3.6、3.8 |
| NFR-9 许可与治理 / NFR-10 范围纪律 | 0.2、0.3、5.2–5.4、各 Gate 检查 |

---

## 7. 风险应对与范围调整预案

| 编号 | 情形 | 应对 |
|---|---|---|
| W-1 | v0.2 估算偏差 | 在 G1 重新估算 v0.3 / v0.4；缓冲优先补在契约、流水线与 `run_command` 这些最易低估处 |
| W-2 | 关键路径延误 | 先保关键路径；非关键工作（4.6、P1 项）顺延；不削减审批、取消、持久化损坏处理与测试 |
| W-3 | 想提前做 UI 或第二 Provider | 归入 backlog；仅保留 4.6 时间盒调研；不在 v0.2 / v0.3 承诺 |
| W-4 | 依赖或跨平台问题 | 运行时零新增依赖；`run_command` 与 CI 同时在 Windows + Linux 验证；确需依赖走 ADR |
| W-5 | 评审反馈导致需求变更 | 变更先入 PRD 变更记录与 WBS 更新，再调整当前阶段计划；已完成的契约变更需 ADR 说明兼容影响 |

**P1 顺延候选池（进度紧张时优先考虑，不含任何 P0 安全或可靠性项）**：

| 工作包 / 内容 | 可释放人日 | 顺延影响 |
|---|---:|---|
| 1.2.5 `runAgent` 兼容包装 | 0.25 | 旧测试需同步迁移；建议保留，仅在极紧张时后置 |
| 1.4.5 工具目录快照与多 tool calls 关联 | 0.50 | 先保证单调用唯一 toolCallId；多调用并发策略后移 |
| 1.7.2 事件 golden 夹具的扩展场景 | — | 核心夹具不可删；仅可减少扩展场景 |
| 2.6 队列 / steering / follow-up 的 steering 与 follow-up 部分 | 约 0.50 | 仅保留排队 + 取消 |
| 3.6 usage 展示与 FR-6.4 退出码细化 | 0.50 | 保留事件记录，CLI 展示后移 |
| 5.4 文档与 ADR 维护的额外整理 | 0.25 | 只保留发布必需更新 |
| **合计可释放** | **约 2.00** |  |

> 不可顺延：审批与 fail-closed、工作区边界、取消语义、事件终止契约、JSONL 损坏处理、两层压缩正确性、全部离线测试门禁。

---

## 8. 执行入口与当前状态（2026-12-31）

1. **已完成 0.1**：本地 `main` 快进到 `1b300e9`（`origin/main`）；Node v25.2.1（满足 `>=22.18.0`）；`npm run typecheck`、`npm run build`、`npm test` 全部通过，旧 6 测试 6/6。
2. **已完成 0.2**：Q-1–Q-8 全部定稿（Q-4–Q-8 采用推荐默认值，见 [PRD](./PRD.md) 第 10 节）；PRD、WBS 版本升至 v1.2 并提交。
3. **已完成 0.3**：`docs/adr/0000-template.md`、`docs/adr/README.md`、`CHANGELOG.md` 就绪；README 路线图已与 PRD 里程碑对齐。
4. **已完成 1.1.1 / 1.1.2**：v0.2 核心契约冻结于 `src/core/contracts.ts` 与 [docs/architecture/contracts.md](./architecture/contracts.md)；内核边界决策见 [ADR-0001](./adr/0001-turn-kernel-boundary.md)。
5. **已完成 5.1**：`.github/workflows/ci.yml` 在 Ubuntu + Windows 上以 Node 22.18.0 与当前 LTS 运行 typecheck / build / test。
6. **已完成 1.2.1–1.2.4**：`src/core/events.ts`、`src/core/turn.ts`、`test/events.test.ts`、`test/run-turn.test.ts`；`npm test` 19/19 通过（旧 6 + 新 13）。
7. **已完成 1.2.5 / 1.3 / 1.4.1**：`runAgent` 改为 `runTurn` 薄包装；`OpenAiCompatClient` 迁移新契约并新增 `ProviderError`；内置工具迁移到新 `ToolDefinition`；`npm test` 24/24 通过。
8. **已完成 1.4.2–1.4.5**：`src/core/validation.ts`、`src/core/approval/{types,broker}.ts`、`src/core/pipeline.ts`、`src/core/tool-catalog.ts` 与四个对应测试文件；`runTurn` 改为经 `ToolCatalog` 快照解析工具并按模型顺序串行处理多调用；`npm test` 50/50 通过。
9. **已完成 1.5.1–1.5.4**：`src/tools.ts` 新增 `write_file` / `edit_file` / `run_command` 与 `allBuiltinTools()`，`test/tools.test.ts` 12 条用例，`docs/adr/0002-command-execution-and-approval-defaults.md` 已接受；`npm test` 62/62 通过。
10. **已完成 1.6.1**：`src/cli.ts` 改为事件驱动渲染与审批交互（TTY 拒绝/本次允许，非 TTY 默认拒绝），退出码 0/1/2/3/130，SIGINT 取消；`test/cli.test.ts` 8 条用例；`npm test` 70/70 通过。
11. **已完成 1.6.2**：`src/config.ts` 扩展 `agent.maxToolCalls`、`tools.commandTimeoutMs`、`tools.commandOutputChars`、`approval.nonInteractive`（仅 `"deny"`）；`createRunCommandTool` 与 `allBuiltinTools(options)` 接入配置；`test/config.test.ts` 8 条用例；`package.json` 升至 `0.2.0`，示例配置、README、CHANGELOG 同步；`npm test` 78/78 通过。
12. **已完成 1.7.1–1.7.4**：`test/scenarios.test.ts` 11 条场景用例、`test/fixtures/golden/` 六个事件夹具与 `test/golden.test.ts` 7 条用例、`test/cli-e2e.test.ts` 4 条端到端用例与 `test/helpers/cli-preload.mjs`；`package-lock.json` 版本同步 0.2.0；`npm test` 100/100 通过（旧 6 测试全部通过）；G1 门禁通过，tag `v0.2.0`。
13. **已完成 2.1**：`src/session/session.ts` 与 `src/session/store.ts`；`AgentSession.create / resume / send / cancel`、串行回合队列、usage 累计、可替换 `SessionStore`（`load` / `save` 快照，`InMemorySessionStore` 参考实现），`src/index.ts` 导出；`test/session.test.ts` 12 条用例；`npm test` 112/112 通过。
14. **已完成 2.2**：`src/core/abort.ts` 新增 `awaitWithSignal`；`AgentTurnRequest` 增加可选 `runId`（`runTurn` 消费预留 id，不再重复生成）；模型调用、审批回调、工具执行均与取消信号竞速，忽略信号的实现会被立即中止，迟到的返回值 / 决定被丢弃；`AgentSession` 发送前预留 `runId`（`activeRunId` 可查）并只转发当前活动 run 且 `runId` 匹配的事件；四个测试文件新增 6 条竞态与预留用例；`npm test` 118/118 通过。
15. **已完成 2.3**：`src/session/grants.ts` 新增 `approvalScope`（按“工具 + 目标范围”归一：路径工具取归一化绝对路径、`run_command` 取 program + args + shell、其余取规范 JSON）与 `SessionGrantTable`；`AgentSession` 在 `wrapApproval` 中命中已有授权时直接放行、收到 `allow_session` 后记录授权（取消后迟到决定不记录）、提供 `grants` 查询与 `revokeGrant` 撤销；`test/grants.test.ts` 10 条用例；`npm test` 128/128 通过。
16. **已完成 2.4**：`src/session/store.ts` 新增权限决策 / 压缩关键事件、usage 与共享校验；新增 `src/session/jsonl-store.ts` 实现 `JsonlSessionStore`（header + message / event / usage 记录、尾部半行 / 尾行损坏修复、中间损坏报错、非前缀快照原子重写、写失败不影响内存态）；`AgentSession` 记录权限决策、`resume` 回填 `events` 与 `usage`；`src/index.ts` 导出；`test/jsonl-store.test.ts` 12 条用例；`npm test` 140/140 通过。
17. **下一步（M2）**：从 `2.5` `--resume` 与 CLI 会话开始，按 WBS 2.5–2.8 推进 v0.3.0-a。

---

## 9. 变更记录

| 版本 | 日期 | 说明 |
|---|---|---|
| v1.2.10 | 2027-01-01 | 记录 2.4 完成：JSONL SessionStore（header / message / event / usage 记录、尾部修复与原子重写）、`AgentSession.events` 落盘与恢复；`test/jsonl-store.test.ts` 12 条用例；测试增至 140 个 |
| v1.2.9 | 2027-01-01 | 记录 2.3 完成：会话级授权表 `approvalScope` / `SessionGrantTable`、`AgentSession.grants` / `revokeGrant` 与自动放行；`test/grants.test.ts` 10 条用例；测试增至 128 个 |
| v1.2.8 | 2026-12-31 | 记录 2.2 完成：runId 预留、`awaitWithSignal` 三处竞速、会话层迟到事件门控与 6 条竞态单测；测试增至 118 个 |
| v1.2.7 | 2026-12-31 | 记录 2.1 完成：`AgentSession` 会话层、`SessionStore` 接口与内存实现；`test/session.test.ts` 12 条用例；测试增至 112 个 |
| v1.2.6 | 2026-12-31 | 记录 1.7.1–1.7.4 完成：场景测试、事件 golden 夹具、CLI 端到端测试与 v0.2.0 发布门禁；测试增至 100 个；G1 通过 |
| v1.2.5 | 2026-12-31 | 记录 1.6.1 / 1.6.2 完成：CLI 事件驱动与审批交互、配置扩展（`agent.maxToolCalls`、`tools.*`、`approval.nonInteractive`）、`createRunCommandTool` 工厂、版本号 0.2.0；测试增至 78 个 |
| v1.2.4 | 2026-12-31 | 记录 1.5.1–1.5.4 完成：`write_file` / `edit_file` / `run_command` 三工具、ADR-0002；测试增至 62 个 |
| v1.2.3 | 2026-12-31 | 记录 1.4.2–1.4.5 完成：Schema 校验、审批 broker（fail-closed）、工具执行流水线、工具目录快照与多调用串行处理；测试增至 50 个 |
| v1.2.2 | 2026-12-31 | 记录 1.2.5 / 1.3 / 1.4.1 完成：`runAgent` 薄包装、Provider 能力与错误归一、内置工具迁移新契约；测试增至 24 个 |
| v1.2.1 | 2026-12-31 | 记录 1.2.1–1.2.4 完成：事件发射器、`runTurn` 主循环、结构化状态/预算与取消语义；测试增至 19 个；`workspaceRoot` 作为请求可选字段补充进契约 |
| v1.2 | 2026-12-31 | M0 评审落定：Q-4–Q-8 采用推荐默认值并定稿；记录 0.1–0.3、1.1.1、1.1.2、5.1 已完成的实际产出；需求基线同步到 PRD v1.2；估算不变 |
| v1.1 | 2026-12-31 | 同步作者对 Q-1–Q-3 的定稿：`run_command` 为模型工具、默认不经 shell、超时 60s；审批三选项、非 TTY 默认拒绝；`edit_file` 多匹配报错并提供显式 `replace_all`。更新 1.5.2 / 1.5.3 / 1.5.4、0.2 与 G0；人日不变 |
| v1.0（评审稿） | 2026-12-30 | 基于 PRD v1.0 与 v0.1.0 基线首版；53 个工作包，35.00 人日 + 5.25 缓冲 |
