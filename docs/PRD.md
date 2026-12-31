# Auriga 需求文档（PRD）

| 项目 | 内容 |
|---|---|
| 文档版本 | v1.2（Q-1–Q-8 已定稿） |
| 编写日期 | 2026-12-30 |
| 产品 | Auriga — 轻量、可改造的 AI Agent Harness |
| 仓库 | `YimoLab/auriga-harness`（Apache-2.0） |
| 需求来源 | 会话 `session-68e5969e-0d6f-4fe5-9d85-74e33b0a1cf3`（6 轮对话）+ 会话中对两个参考项目的只读分析 |
| 代码基线 | v0.1.0，提交 `1b300e9`（`origin/main`） |
| 配套规划 | [WBS.md](./WBS.md) |
| 核心契约 | [architecture/contracts.md](./architecture/contracts.md)（v0.2 已冻结） |

> **阅读约定**：需求编号 `FR-x.y` 为功能需求，`NFR-x` 为非功能需求。凡会话中已明确拍板的事项，标注“会话决定”；为使需求可执行而补充的验收口径、默认值、模块划分和估算属于“工程推导”，需在 M0 评审时确认。具体实施顺序、工作量与里程碑门禁见 [WBS.md](./WBS.md)。

---

## 0. 一页摘要

Auriga 是一个以**可读、可改造、可教学**为首要目标的轻量 AI Agent Harness（TypeScript / Node.js）。v0.1.0 已经跑通最小闭环：`runAgent` 主循环、OpenAI 兼容客户端、`read_file` / `list_dir` 两个只读工具、JSON 配置和单次任务 CLI，6 个离线测试全部通过。

会话第 6 轮对两个参考项目的结论是：**CC GUI 是外部 Agent CLI 的桌面控制台，Open Vetta 是自带 Harness 内核的完整产品**。Auriga 要学 Open Vetta 的内核分层，借鉴 CC GUI 的事件与生命周期纪律，但不照搬两者的体量和外围功能。下一步的重点不是继续堆功能，而是先把四件事固化下来：

1. **回合内核**：无状态单轮运行协议（`runTurn(request)`），不持有历史、不做持久化；
2. **事件协议**：统一的判别联合 `AgentEvent`，带稳定标识与唯一的终止事件；
3. **工具流水线**：参数校验 → 策略/审批 → 执行 → 结构化结果，写/改/执行工具从第一天起就过审批；
4. **会话与存储分离**：会话层负责历史、队列、取消、恢复；存储先用内存 + 追加式 JSONL。

据此，本版路线为：

| 里程碑 | 主题 | 一句话范围 |
|---|---|---|
| v0.1.0（已完成） | 最小闭环 | 只读工具 + 单次任务 CLI + 离线测试 |
| **v0.2.0** | 内核边界 | `runTurn` 无状态内核、事件协议、工具流水线、`write_file` / `edit_file` / `run_command` 与审批 |
| **v0.3.0** | 会话与可恢复 | `AgentSession`、JSONL 持久化与 `--resume`、流式输出、重试、两层上下文压缩 |
| **v0.4.0** | 扩展与多代理 | 轻量特性注册、技能、MCP 客户端、单层子代理；第二 Provider 或 TUI 仅做时间盒调研 |
| v0.5+（未承诺） | 界面等 | TUI / Web UI、第二 Provider 等，待 v0.4 后按真实痛点立项 |

---

## 1. 来源、方法与基线

### 1.1 来源会话

- 会话文件：`C:\Users\YIMO\.dsh\sessions\--C-Users-YIMO-Documents-deepseek-harness-default-workspace--\session-68e5969e-0d6f-4fe5-9d85-74e33b0a1cf3\session.v4.jsonl.zstd`
- 记录规模：解压后 449 条事件记录，其中 6 轮人类对话（turn 1–6）；原会话工作目录为 `C:\Users\YIMO\Documents\deepseek-harness\default-workspace`。
- 分析方法：解压并逐轮阅读用户消息、助手结论、子代理最终报告，再对照 v0.1 源码与测试核实基线。

| 轮次 | 时间（+08:00，2026-12-30） | 用户诉求 | 会话产出 |
|---|---|---|---|
| 1 | 16:56:30–16:56:53 | “什么是 Harness？” | 区分 Test harness 与 Agent harness；解释 agent loop、工具层、上下文组装、权限沙箱、会话持久化、交互界面；确认当前运行的是 DeepSeek Harness 0.4.0-rc.2 |
| 2 | 17:04:57–17:05:01 | 想学习并开发自己的 Harness，请起名 | 8 个候选（执辔、辕、衡、御、Bridle、Yoke、Tack、Auriga），首选执辔，备选 Auriga / 辕 |
| 3 | 17:06:08–17:06:46 | “我觉得 Auriga 挺不错的” | 查重后定名：仓库 / npm 用 `auriga-harness`，内核包可留 `auriga-core`，CLI 命令 `auriga`；给出最小闭环第一步 |
| 4 | 17:11:40–17:11:48 | 创建仓库，请写仓库描述并选许可证 | 中英文描述、GitHub topics、许可证对比（助手推荐 MIT） |
| 5 | 17:14:45–17:16:30 | 已建仓库，选用 **Apache-2.0** | 助手在用户选定许可证后继续落地 v0.1.0 骨架并推送 `1b300e9`（该次主动扩写不在用户明确要求内，但已成为现状基线） |
| 6 | 17:34:00–17:38:01 | “先不要写”，先分析 `E:\Yimo\Auriga\reference` 下两个参考项目 | 两个只读子代理 + 主代理交叉核对；输出 CC GUI / Open Vetta 定位、功能、优缺点、Auriga 借鉴清单与 v0.2–v0.4 建议路线 |

### 1.2 已拍板事项（会话决定）

| 事项 | 结论 |
|---|---|
| 项目名 | **Auriga**（拉丁语“御者”，御夫座） |
| 主仓库名 / npm 包名 | `auriga-harness`（定名时 GitHub、npm 均未被占） |
| 内核包名（预留） | `auriga-core`（定名时 npm 未被占；未发布） |
| CLI 命令 | `auriga` |
| 许可证 | **Apache-2.0**（用户决定；`package.json`、`NOTICE`、`LICENSE` 已一致） |
| 版权 | `Copyright 2026 YimoLab`（见 `NOTICE`） |
| 仓库描述（英文） | *Auriga is a lightweight, hackable AI agent harness: agent loop, tool use, permissions and sessions in one small core. Bring your own model, tools and UI.* |
| GitHub topics | `ai-agent agent-harness llm tool-use agent-loop typescript nodejs mcp` |
| 技术栈 | TypeScript（ESM）+ Node.js `>= 22.18.0`，开发/测试用 Node 原生 TypeScript 类型剥离直接运行 `.ts`，`tsc` 仅做类型检查与构建；运行时零依赖；开发依赖仅 `typescript` 与 `@types/node` |
| 当前定位 | 轻量、可改造、可读的本地 coding agent harness，供学习与自研；不是桌面平台 |
| 下一步路线（第 6 轮结论） | v0.2 内核边界 → v0.3 会话与恢复 → v0.4 扩展与多代理；UI 与第二 Provider 后置 |

> 路线口径说明：第 5 轮 README 中的 v0.3/v0.4/v0.5 是粗线条草稿（流式、持久化、插件、MCP、子代理、TUI/Web）。第 6 轮调研把顺序细化为“先回合内核、事件协议、工具流水线、会话与存储分离”，并把 TUI / 第二 Provider 推到扩展之后。**本 PRD 以第 6 轮结论为准。**

### 1.3 基线核对（实际检查结果）

- 远端：`git ls-remote https://github.com/YimoLab/auriga-harness.git refs/heads/main` → `1b300e9105c7e4cae0f8add951bdf5dc1873a639`，即 v0.1 骨架已推送。
- v0.1 源码位于原默认工作区克隆 `C:\Users\YIMO\Documents\deepseek-harness\default-workspace\auriga-harness`：`src/` 7 个文件约 606 行，`test/` 2 个文件约 227 行。
- **当前目录 `E:\Yimo\Auriga\auriga-harness` 的本地 `main` 停在 `c38ef83`（Initial commit，仅 `LICENSE` 与 `.git`），本地的 `origin/main` 引用也停在旧提交，落后远端 1 个提交。** 开发前需先同步（见 WBS 0.1）。本 PRD、WBS 即写入此目录的 `docs/`，不改动代码。
- 第 5 轮会话记录中的验证结果（历史证据，本次未重新执行）：`npm run typecheck` 通过、`npm run build` 通过、`npm test` 6/6 通过、本地 mock 服务的 CLI 端到端冒烟退出码 0、`git push` `c38ef83..1b300e9` 成功。

---

## 2. 调研结论：两个参考项目

### 2.1 一句话定位对比

| 维度 | desktop-cc-gui（CC GUI） | open-vetta（Open Vetta） |
|---|---|---|
| 定位 | 多编程 CLI 的桌面工作台与控制台 | 本地优先的全栈桌面 AI Agent 平台 |
| 是否拥有 agent loop | **不拥有**；模型调用、工具执行、权限裁决委托给外部 CLI / 服务 | **拥有**；`packages/agent` + `runtime-core` + `coding-agent` 自建完整运行时 |
| 技术栈 | Tauri 2、Rust、React 18、TypeScript、Vite | Electron、Bun、TypeScript monorepo，另有 Swift、Kotlin、Go |
| 规模（会话内粗统计，含测试） | 约 41 万行；Rust 690 文件；TS/TSX 1244 文件；400+ 测试文件 | 约 99 万行；8460 文件；29 个 packages + 7 个 apps；211 篇 ADR；约 2400 个测试文件 |
| 许可证 | MIT | Apache-2.0 |
| 对 Auriga 的价值 | 学习事件归一、生命周期、权限桥接、扩展治理的“外围控制台”样本 | 学习“无状态单轮内核 / 有状态会话 / 平台实现 / 产品策略”分层的架构范本 |

**结论：CC GUI 是 Harness 的控制台，Open Vetta 是自带 Harness 内核的完整产品。** 二者规模都不适合直接照搬；Auriga 借概念、借边界、借纪律，不借体量和外围功能。

### 2.2 CC GUI 关键事实

- **13 个引擎 id**：Claude、Codex、Kimi、Grok、Pi、OMP、DSH、Antigravity（agy）、OpenCode、Qoder Global/CN、MiniMax、CodeBuddy；引擎差异封装在 `src-tauri/src/engine/` 适配层，能力矩阵决定 UI 可选项（如 Pi 仅 Auto、DSH 仅 Auto/Plan）。
- **协议分流**：Claude/CodeBuddy/agy 用 `stream-json` 子进程；Kimi/MiniMax 用 ACP 或回退 stream-json；Codex 用 app-server JSON-RPC；DSH 走 host session；OpenCode 用 `opencode serve` HTTP+SSE。
- **值得学**：
  - 统一 `EngineEvent`（Delta/Thinking/Message/SessionId/Usage/Error/Warn/Retry/PermissionDenied/Question/PlanDraft/Compaction/Done 等），工具行用 `tool_call_id` 对齐；
  - 事件带 `runId / sessionId / seq / ts`；发送前原子预留 run，避免“刚发出就 Stop”丢事件；进程注册表以 run 与 session 双键归属；
  - 控制协议“每个请求恰回一次”，未知 subtype 也返回受控错误，审批无能力时 fail-closed；
  - 权限清单 `permissions.json` 作为 TS / Rust / 模板的单一事实源；MCP 写回有版本冲突检测、原子替换。
- **不照搬**：外部 CLI 依赖带来的 13 套协议维护税；约 41 万行双栈体量；JS 插件运行在主 webview（官方自认 IPC 守卫不是安全边界）；LAN Web 桥把终端/文件/工作区能力暴露到局域网；部分引擎强制 bypass 或自动应答权限。

### 2.3 Open Vetta 关键事实

- **内核分层**（依赖方向单向）：

| 层 | 职责 | 关键内容 |
|---|---|---|
| `packages/ai` | Provider 抽象 | `stream / complete / streamSimple`、模型元数据、10 个 provider 适配目录 |
| `packages/agent` | **无状态单轮内核** | `runAgentTurn(request): AgentRun`；请求带 messages、resolveModelCall、resolveTools、toolPolicy、checkpoint、signal、limits；不持有历史、不持久化 |
| `runtime-core` | 有状态会话与协议 | `AgentSession.{create,resume,send,continue,retry,steer,followUp}`、`TurnPipeline`、`FeatureCompiler`、会话/沙盒契约 |
| `runtime-tools` | 工具协议 | 工具目录、注册、作用域、副作用元数据、turn 级绑定 |
| `runtime-node` | 平台实现 | 文件、进程、JSONL 会话仓库、bubblewrap / seatbelt / Windows 沙盒宿主 |
| `coding-agent` | 产品策略与组合 | Profile、Prompt、Mode、Todo、Memory、Skill、Plugin、Compaction、Subagent、Swarm |
| `apps/*` | 外壳 | desktop、cli-host、mobile、im-gateway、remote-relay、ssh-helper、docs-site |

- **一次 run 的数据流**：`AgentSession.send` → `TurnPipeline` → 特性编译/依赖注入 → `runAgentTurn` → 模型调用 / 工具校验 / 权限判定 / 工具执行 → 事件流 → 仓库追加 + 快照 → 推 UI。
- **持久化**：`.conversation.jsonl` 追加事件日志 + `.snapshot.json`，首行 header 携带 schemaVersion；支持恢复、分叉、压缩提交。
- **两层压缩**：Layer 1 为纯函数、零成本，在每次模型调用前截短/清空旧工具结果与 bash 输出，不回写已发出的前缀以保护 prompt cache；Layer 2 超阈值后用 LLM 摘要，并以 `compaction` 记录写回同一 JSONL。
- **审批模型**：`SandboxPermissionDecision = deny / allow_once / allow_session`，会话级 grant 表；平台沙盒宿主抽象为接口。
- **值得学**：单轮内核无状态、宿主全注入（repository / snapshot / eventSink / clock / idGenerator）；工具执行流水线显式化；事件协议既驱动 UI 又可落盘；审批与沙盒是一等公民；轻量 ADR（决定 / 备选 / 代价）。
- **不照搬**：29 包 monorepo、Electron 多端；插件在渲染进程内全权运行（无运行时隔离，靠审核）；FeatureCompiler、不可变能力快照、generation lease、事件墓碑、分支摘要、legacy 迁移分析器；蜂群 Swarm、移动端、IM 网关、远程中继、Vetta Design、定时/批量任务、SSH、Git 工作台。

### 2.4 三条共同启示

1. **引擎差异必须封装在适配器里**：面向 LLM 的 Provider 适配器与面向外部 Agent CLI 的引擎适配器都不进入核心循环；核心不写 `if provider === ...` 特判。
2. **核心产出事件流，不直接产出 UI**：事件带稳定标识、生命周期明确；一次运行恰有一个终止事件；CLI / TUI / Web 只是事件的不同消费者。
3. **权限、审批、取消、恢复是第一等公民**：不能等循环写完再外挂；插件权限清单只是治理手段，不等于运行时隔离。

### 2.5 对 Auriga 的取舍清单

| 时机 | 事项 |
|---|---|
| **现在（v0.2）** | 无状态单轮内核 `runTurn(request)`；自有事件协议；工具校验→策略→审批→执行→结构化结果；会话与回合分离（先定义接口）；Provider 薄且带能力描述；选项对象依赖注入；脚本化 fake LLM 测试 + 事件 golden 夹具；轻量 ADR |
| **中期（v0.3）** | JSONL 事件/消息日志 + 恢复（快照与分叉更晚）；两层压缩（先 Layer 1，后 Layer 2）；权限三级 + 会话 grant 表；单层子代理（后期）；MCP 官方 SDK；技能用 Markdown + frontmatter；turn 级工具目录快照的简化版；流式、重试分类、超时、usage；轻量特性注册 |
| **明确不做 / 不照搬** | 29 包 monorepo、Electron/Tauri 双栈、13 个 CLI 适配、插件市场、Swarm、移动端/IM/中继、任务工作台、Vetta Design、FeatureCompiler / 能力快照 / 墓碑事件 / 分支摘要 / legacy 迁移分析器；“可信渲染进程插件当安全边界”；权限静默降级或自动应答 |

---

## 3. 产品定位与目标

### 3.1 一句话定位

> **Auriga 是一个轻量、可改造的 AI 智能体运行框架（agent harness）：智能体主循环、工具调用、模型接入、权限审批、会话持久化都在一个可读的小核心里；模型、工具与界面全部可替换。**

### 3.2 目标

| 编号 | 目标 | 说明 |
|---|---|---|
| G1 | 学习价值 | 核心代码可通读、可单测、可替换；每个关键取舍有 ADR |
| G2 | 真实可用 | 从 v0.1 的只读最小闭环，成长为能安全动手（读、写、改、执行）的本地 coding agent harness |
| G3 | 协议先行 | 先固化回合内核、事件协议、工具流水线、会话与存储分离，再加功能与外壳 |
| G4 | 范围克制 | 不重复造多引擎桌面控制台或全栈 Agent 平台；UI 与多 Provider 后置 |

### 3.3 成功度量（可验证）

- **v0.2**：`runTurn` 无状态且依赖全部可注入；`AgentEvent` 有 golden 测试；写 / 改 / 执行工具全部经审批且拒绝、取消、触限分支均有测试；`typecheck` / `build` / `test` 全绿；v0.1 的 6 个旧测试仍通过。
- **v0.3**：进程重启后可 `--resume` 续聊；流式输出；重试分类正确；两层压缩可在测试中触发且不丢原历史；全部离线测试通过。
- **v0.4**：MCP 工具可调用、技能可加载、单层子代理可派发/取消并回收结果；有离线测试（MCP 用本地 mock server）。
- **全程**：运行时零依赖（新增需 ADR）；测试不联网、不需要 API key；核心不依赖 CLI / 具体 provider；所有里程碑文档同步。

### 3.4 非目标（Out of Scope）

- 不做 Tauri / Electron 桌面 UI；不做 mobile、IM 网关、远程中继、SSH 远程开发、移动端。
- 不做插件市场、任务工作台、定时/批量任务、Vetta Design、桌宠等外围产品功能。
- 不做 13 个外部 Agent CLI 适配，不逆向私有协议。
- 不把 JS 插件放进主 webview / 渲染进程充当权限边界；若做插件，优先进程外或独立权限边界。
- v0.4 前不做第二个原生 Provider；不在 v0.2 / v0.3 做 TUI 或 Web UI。
- 不做账号、订阅、计费、云端服务、多人协作。
- 不承诺生产级 OS 沙盒；v0.2 只做工作区边界 + 审批，OS 级沙盒是后置方向（NFR-3）。
- 不做 FeatureCompiler、不可变能力快照、generation lease、事件墓碑、分支摘要、legacy 迁移分析器。

---

## 4. 现状基线 v0.1.0 与差距

### 4.1 现有模块

| 文件 | 行数（约） | 职责 |
|---|---|---|
| `src/loop.ts` | 42 | `runAgent(options, userInput)`：内部组装 system + user 消息，循环调用模型与执行工具，直到最终回答或抛出 `MaxStepsExceededError`；`AgentEvent` 仅有 `assistant` / `tool_result` / `final` |
| `src/llm.ts` | 101 | `OpenAiCompatClient implements LlmClient`：非流式（`stream: false`）`/chat/completions` 请求；超时、HTTP 错误、非法 JSON、tool_calls 归一 |
| `src/tools.ts` | 149 | `ToolRegistry` + `read_file` / `list_dir`；`realpath` 工作区边界；读取上限 512KB / 500 行，目录上限 200 条；未知工具、非法 JSON、执行异常均转成 `Error: ...` 文本回填模型 |
| `src/config.ts` | 99 | `loadConfig(configPath)`：JSON 配置校验；`provider.{baseUrl, model, apiKeyEnv, timeoutMs}`、`agent.{maxSteps, systemPrompt, workspaceRoot}`；默认 DeepSeek |
| `src/cli.ts` | 151 | 单次任务 CLI；`-c/--config`、`-m/--model`、`-h/-v`；工具调用进度打印到 stderr，最终回答到 stdout；回环地址且无密钥时不发 Authorization，远程缺密钥报错 |
| `src/types.ts` | 59 | `Message` 判别联合、`ToolCall`、`JsonSchema`、`ToolDefinition`、`ToolSpec`、`ChatRequest`、`ChatResponse`、`LlmClient` |
| `src/index.ts` | 5 | 库入口导出 |
| `test/loop.test.ts`、`test/llm.test.ts` | 125 + 102 | 6 个离线测试：OpenAI 兼容请求映射、HTTP/负载错误、read_file 调用并返回最终答案、未知工具/坏参数可恢复、工作区越界拒绝、maxSteps 触限 |

### 4.2 现有核心契约（as-is）

```ts
// src/types.ts（节选）
export interface LlmClient {
  chat(request: ChatRequest): Promise<ChatResponse>;
}
export interface ToolDefinition {
  name: string;
  description: string;
  parameters: JsonSchema;
  execute(args: Record<string, unknown>, ctx: ToolContext): Promise<string> | string;
}

// src/loop.ts（节选）
export type AgentEvent =
  | { type: "assistant"; step: number; content: string; toolCalls: ToolCall[] }
  | { type: "tool_result"; step: number; call: ToolCall; result: string }
  | { type: "final"; step: number; content: string };

export async function runAgent(options: AgentOptions, userInput: string): Promise<string>;
```

### 4.3 差距清单（Gap Analysis）

| 能力 | v0.1 现状 | 差距 / 风险 | 目标版本 |
|---|---|---|---|
| 单轮运行协议 | `runAgent` 自己组装消息、持有循环、返回字符串 | 无 `runTurn(request)`；历史无法从外部注入；宿主无法复用内核 | v0.2 |
| 结构化结果 | 成功返回字符串，触限抛异常 | 无 status（completed / max_model_calls / max_tool_calls / aborted / failed）、无 messages / usage | v0.2 |
| 事件协议 | 3 种事件，仅 `step` 字段 | 无 runId/sessionId/seq/ts/toolCallId；无终止事件契约；无 permission/retry/cancel/delta 事件 | v0.2–v0.3 |
| 取消 | 仅模型请求内部 `AbortSignal.timeout` | 调用方无法取消；工具执行不可中断；取消后无状态收敛 | v0.2 |
| Provider 能力描述 | 仅 `chat()` | 无 supportsTools / streaming / usage 等能力；核心将来易写死 provider 特判 | v0.2 |
| 工具结果 | 纯字符串 | 无 `{content, isError, details}`；错误与正常结果不可区分 | v0.2 |
| 参数校验 | 各工具手写 `requireString` 等，JSON 解析在 Registry | 无统一 Schema 校验；`additionalProperties: false` 未强制 | v0.2 |
| 审批 | 无 | 写 / 改 / 执行直接放行将是安全问题；无 deny / allow_once / allow_session | v0.2 |
| 动手工具 | 仅 `read_file` / `list_dir` | 缺 `write_file` / `edit_file` / `run_command` | v0.2 |
| 会话与历史 | 每次运行只有 system + user + 本次循环消息 | 无会话、无多轮、无队列 / steering / resume | v0.3 |
| 持久化 | 无 | 进程退出即丢历史；无 JSONL / schemaVersion | v0.3 |
| 流式 | `stream: false` | CLI 无法实时显示文本增量 | v0.3 |
| 重试 / 错误分类 | 无重试；错误为普通 Error | 网络抖动直接失败；无法区分可重试与不可重试 | v0.3 |
| 用量 | 忽略响应中的 usage | 无 token 计量，无法做预算与展示 | v0.3 |
| 上下文压缩 | 无 | 长会话会超出模型窗口 | v0.3 |
| 扩展机制 | 仅内置工具注册 | 无技能、无 MCP、无子代理、无特性注册 | v0.4 |
| 测试 | 6 个离线测试 | 缺事件序列、审批、取消、持久化、压缩、扩展测试 | 随里程碑递增 |

---

## 5. 用户与核心场景

### 5.1 目标用户

| 画像 | 说明 | 关键诉求 |
|---|---|---|
| P1 作者 / 学习者（主要） | 正在通过造一个 Harness 来学习 agent 运行原理 | 代码短小可读、边界清楚、每层可单独测试与替换、有 ADR |
| P2 本地 CLI 使用者 | 在终端用 `auriga "<任务>"` 读代码、改代码、跑命令 | 能安全动手、可审批、可中断、能续聊、失败信息清楚 |
| P3 扩展开发者（后期） | 写技能、MCP 工具、子代理的开发者 | 稳定的扩展点与契约，不侵入内核 |

### 5.2 核心用户故事

| 编号 | 故事 | 版本 |
|---|---|---|
| US-1 | 作为使用者，我想让 Auriga 读取并总结仓库文件，以便快速了解项目（v0.1 已具备） | v0.1 |
| US-2 | 作为使用者，当模型要写文件或替换文本时，我想先看到工具名与参数并选择拒绝 / 本次允许 / 会话内允许，以便不让它未经同意改我的代码 | v0.2 |
| US-3 | 作为使用者，当模型要执行命令时，我想先审批；若超时、被取消或退出码非零，我想清楚看到输出与状态 | v0.2 |
| US-4 | 作为使用者，我想退出后再次运行 `auriga --resume <id>` 继续上次会话，以便长任务不从头开始 | v0.3 |
| US-5 | 作为使用者，我想在长会话中自动压缩旧工具输出与历史，以便不超上下文窗口且还能接着干 | v0.3 |
| US-6 | 作为使用者，我想流式看到回答，并用 Ctrl+C 取消当前运行且不留悬挂状态 | v0.3 |
| US-7 | 作为使用者，我想接入 MCP 工具、加载技能，并派发一个只读子代理协助调查 | v0.4 |

---

## 6. 功能需求（FR）

优先级说明：**P0** = 所属里程碑必须；**P1** = 应有，可在该里程碑内视进度顺延；**P2** = 后置或可选。

### 6.1 FR-1 回合内核与运行协议（v0.2）

| 编号 | 需求 | 优先级 | 验收标准 |
|---|---|---|---|
| FR-1.1 | **无状态单轮内核 `runTurn(request)`**：宿主传入当前消息、工具目录、模型调用、策略 / 审批、signal、limits 与注入的 clock / idGenerator；内核不持有会话历史、不做持久化、不读全局单例 | P0 | 用脚本化 fake `LlmClient` 可直接驱动内核完成“模型→工具→模型”的完整回合；同一内核被两个不同宿主调用互不影响；内核源码不 import 会话存储模块 |
| FR-1.2 | **结构化运行结果 `AgentRunResult`**：含 status、最终文本、消息列表、usage（provider 提供时）；status 至少区分 `completed` / `max_model_calls` / `max_tool_calls` / `aborted` / `failed`；正常完成与触限可区分 | P0 | 五类状态各有单测；触限不再只能靠抛异常表达；保留旧 `MaxStepsExceededError` 的兼容路径 |
| FR-1.3 | **统一事件协议 `AgentEvent`**：判别联合；v0.2 至少含 `run_start`、`text_delta`（可先整段文本）、`tool_call_start`、`tool_result`、`permission_request`、`permission_decision`、`retry`、`run_finish`；统一信封字段 `runId / sessionId? / seq / ts`；工具相关事件带 `toolCallId`；一次运行**恰有一个**终止事件 | P0 | 事件 golden 夹具通过；seq 单调递增；同一 run 的 tool_call_start 与 tool_result 可按 toolCallId 一一配对；run_finish 之后无任何该 run 的事件 |
| FR-1.4 | **可取消**：调用方通过 `AbortSignal` 取消；覆盖模型请求与工具执行；取消后不再发起新模型调用 / 工具调用、不再发非终止事件；结果 status = `aborted` | P0 | 单测覆盖“模型调用中取消”“工具执行中取消”“取消后重复调用 abort”；无悬挂 Promise / 定时器；取消后的回调不能复活旧 run |
| FR-1.5 | **预算与限制**：支持 `maxModelCalls`、`maxToolCalls`（可含 `deadlineMs`，后置）；触限给出对应 status；多个限制同时触达时有文档化且确定的优先级 | P0 | 模型调用次数 / 工具调用次数上限各有测试；与取消、异常叠加时终止事件唯一、状态确定 |
| FR-1.6 | **依赖注入与可测试性**：client、tools、emit、clock、idGenerator、approval 全部通过 request / options 注入 | P0 | 单元测试不联网、不需要 API key；替换 clock / idGenerator 可得到确定性事件序列 |
| FR-1.7 | **保留旧入口**：`runAgent(options, userInput)` 作为基于 `runTurn` 的薄包装；v0.1 的 6 个测试保持通过；破坏性变更写入 CHANGELOG 与 ADR | P1 | 旧测试 6/6 通过；README 标注旧入口的定位（便捷包装，非内核） |

### 6.2 FR-2 Provider 适配层

| 编号 | 需求 | 优先级 | 验收标准 |
|---|---|---|---|
| FR-2.1 | **LlmClient 保持薄**：只做协议映射与响应归一（消息、tool_calls、错误、用量）；不在 provider 内做重试循环、上下文压缩、权限判断 | P0 | provider 模块不依赖 session / compaction / approval 模块；代码评审确认 |
| FR-2.2 | **Provider 能力描述**：声明 `supportsTools`、`streaming`、`usage`，可扩展 `reasoning` / `images`；核心与 CLI 依据能力决策，不写 provider 名特判 | P0 | 核心中无 `if (provider === ...)`；能力矩阵在 README 或文档中列出 |
| FR-2.3 | **保留 OpenAI 兼容适配器**：继续支持 `baseUrl`、`apiKeyEnv`、`timeoutMs`、`model`；默认 DeepSeek；回环地址免 key 行为保留 | P0 | 旧 llm 测试通过；配置示例更新后仍可用 |
| FR-2.4 | **流式输出**：OpenAI 兼容 `/chat/completions` SSE 解析，增量转 `text_delta`；非流式实现作为回退；可解析 usage 时进入事件 / 结果 | P0（v0.3） | mock SSE 服务器测试：增量拼接等于最终文本；断流 / 非法 chunk 给出可分类错误；usage 可用时正确记录 |
| FR-2.5 | **错误归一**：将超时、网络失败、HTTP 状态、响应解析失败归一为可分类错误，供重试策略判断 | P0（v0.3） | 错误类型单测；429 / 5xx / 超时 / 网络标记为可重试，其余 4xx 与解析错误不可重试（策略见 ADR） |
| FR-2.6 | **第二个 Provider**：v0.4 后按需评估；新增适配器不得改内核 | P2 | 仅当有实际需求时立项；以 spike 结论为准 |

### 6.3 FR-3 工具系统与执行流水线

| 编号 | 需求 | 优先级 | 验收标准 |
|---|---|---|---|
| FR-3.1 | **Tool 契约升级**：`ToolDefinition` 含名称、描述、JSON Schema、类别（read / write / exec）与副作用元数据；`execute(args, ctx)` 的 ctx 含 `workspaceRoot`、`signal`、进度回调；返回结构化结果 | P0（v0.2） | 所有内置工具迁移到新契约；旧工具可经适配器保留 |
| FR-3.2 | **结构化工具结果**：`ToolResult { content: string; isError: boolean; details?: unknown }`；错误作为 isError 结果回填模型，不让进程崩溃 | P0 | 成功 / 未知工具 / 非法参数 / 工具抛异常各有结构化结果测试 |
| FR-3.3 | **参数校验前置**：独立校验模块检查 JSON 可解析、为对象、required、字段类型、`additionalProperties: false`；未知工具与非法参数返回明确错误结果并产生对应事件，不进入执行与审批 | P0 | 校验单测覆盖缺必填、类型错、多余字段、坏 JSON、未知工具；校验失败不触发审批回调 |
| FR-3.4 | **显式执行流水线**：顺序固定为“校验 → 策略 / 权限判定 → 执行（带 signal / 进度）→ 结构化结果 → 事件”，各阶段可独立测试 | P0 | 流水线单测验证顺序；拒绝审批时执行函数不被调用；执行异常被捕获为 isError |
| FR-3.5 | **审批模型**：异步审批回调；决策为 `deny` / `allow_once` / `allow_session`；请求含 toolCallId、工具名、参数摘要、风险信息；无审批能力时对需审批工具显式报错（**fail-closed**），不得静默降级为 auto / bypass | P0 | 三种决策在类型 / 回调层各有用例；v0.2 CLI 提供“拒绝 / 本次允许”，`allow_session` 的会话级生效由 FR-3.10 在 v0.3 落地；缺少审批回调时写 / 改 / 执行工具被拒且给出明确错误；核心无任何默认放行开关 |
| FR-3.6 | **读取类工具自动放行**：`read_file` / `list_dir` 维持自动放行并保留 `realpath` 工作区校验；写 / 改 / 执行从加入起必须审批 | P0 | 现有越界测试通过；读取类不触发审批卡；写入类必触发 |
| FR-3.7 | **`write_file`**：仅工作区内；创建 / 覆盖受审批；有大小上限；返回写入字节数或错误 | P0 | 测试覆盖正常写入、越界拒绝（含符号链接）、超限、拒审批不落盘 |
| FR-3.8 | **`edit_file`**：工作区内字符串替换；**默认要求唯一匹配，匹配 0 次或多次一律返回明确错误**；同时提供显式的 `replace_all: true` 选项，只有模型主动置位时才替换全部匹配（默认 `false`）；保留路径边界 | P0 | 唯一匹配成功、0 匹配失败、多匹配未置 `replace_all` 失败、多匹配置 `replace_all` 全部替换、越界拒绝、拒审批不改文件 |
| FR-3.9 | **`run_command`**：这是**暴露给模型的工具**（模型在 agent 循环里主动调用，用于在 workspace 内运行 `npm test`、`git status`、`node xxx.js` 之类的命令），不是人类敲的 `auriga` CLI 入口。工作区 cwd；**超时默认 60 秒**、可配置；输出截断；返回 stdout / stderr / exitCode；审批后执行；取消可终止子进程（含 Windows 进程树）；默认不经 shell，需要管道 / 重定向时由参数显式选择 | P0 | 测试覆盖正常退出、非零退出、超时（默认 60s 生效）、输出截断、取消杀进程、拒审批不启动进程、不经 shell 时元字符不被解释 |
| FR-3.10 | **会话级授权**：`allow_session` 在当前会话内生效，授权键为“工具 + 目标范围”；可查看 / 撤销；不跨会话传播 | P0（v0.3） | 授权后同会话同范围不再询问；不同工具 / 不同路径重新询问；新会话不复用；撤销后重新询问 |
| FR-3.11 | **工具目录快照**：一次 turn 内工具目录固定；新 turn 可见新目录；目录变化不影响进行中的 turn | P1（v0.2） | 单测：turn 内注册新工具不影响当前快照；下一 turn 可见 |
| FR-3.12 | **多工具调用关联**：每个工具调用唯一 `toolCallId`；结果必须关联；同一助手回复的多个 tool calls 须被处理（顺序或受控并发，策略写入文档） | P1 | 单测：同一回复多个 tool calls 的结果与 id 一一对应；一旦某个调用被拒，仍为每个调用给出结果 / 错误 |

### 6.4 FR-4 会话与存储（v0.3）

| 编号 | 需求 | 优先级 | 验收标准 |
|---|---|---|---|
| FR-4.1 | **会话层 `AgentSession`**：`create / resume / send / cancel`；持有消息历史、system prompt、队列与运行状态；组合 `runTurn`，不把历史 / 持久化塞回内核 | P0 | 单测：连续两轮 send 的第二轮请求包含第一轮历史；会话模块可替换存储实现 |
| FR-4.2 | **单会话单活动运行**：同一会话同时只有一个活动 run；发送前建立 run 并绑定取消令牌；Stop 后旧 run 的事件 / 回调不得复活；事件归属对应 runId | P0 | 取消竞态测试；旧 run 取消后延迟回调不写入会话、不发事件 |
| FR-4.3 | **追加式 JSONL 持久化**：首行 header 带 `schemaVersion` 与会话 id；其后追加消息 / 关键事件记录；字段稳定；写入失败不污染当前内存态 | P0 | 往返测试：写→读→消息一致；尾部半行 / 损坏有明确处理；schemaVersion 被校验 |
| FR-4.4 | **断点恢复**：进程退出后可加载 JSONL 恢复消息历史并继续对话；`auriga --resume <sessionId>` | P0 | 两次独立进程（测试中创建新 Session 实例）恢复后第二轮请求含历史；未知 id 报错清楚 |
| FR-4.5 | **队列 / steering / follow-up**：运行中可排队用户消息；安全点插入 steering；自然结束后续跑；至少实现排队 + 取消 | P1 | 单测：运行中排队消息在当前 run 结束后被处理；P0 范围内至少覆盖排队与取消 |
| FR-4.6 | **快照与分叉**：后置；事件日志设计不阻断未来重放与分叉 | P2 | 本期不实现；ADR 记录演进方向 |

### 6.5 FR-5 上下文管理（v0.3）

| 编号 | 需求 | 优先级 | 验收标准 |
|---|---|---|---|
| FR-5.1 | **Token 预算**：估算当前请求 token；阈值可配置；为输出预留预算；不超模型窗口 | P0 | 估算函数单测；预算触发条件可配置并在结果 / 事件中体现 |
| FR-5.2 | **第一层微压缩**：纯函数、零 LLM 成本；在每次模型调用前截短 / 清空旧工具结果与命令输出，保留最近消息；**不修改本回合已发送的前缀**（保护 prompt cache）；保留最近 N 条可配置 | P0 | 纯函数单测：旧长工具结果被截短、最近内容保留、已发送前缀不变；不发起模型调用 |
| FR-5.3 | **第二层摘要压缩**：第一层后仍超阈值时触发；用 LLM 生成摘要，以 `compaction` 记录写入同一 JSONL；可恢复；生成失败有重试 / 降级且不丢原历史 | P0 | 测试：触发阈值后生成摘要记录并可恢复；模型失败时原消息仍在；摘要请求本身不递归触发压缩 |
| FR-5.4 | **压缩可观测**：发出 compaction 事件 / 状态，CLI 可见；结果可含压缩前后 token 概数 | P1 | CLI 在压缩发生时打印一行状态；事件夹具覆盖 |

### 6.6 FR-6 流式、重试与可观测（v0.3）

| 编号 | 需求 | 优先级 | 验收标准 |
|---|---|---|---|
| FR-6.1 | **流式渲染**：provider 流式增量 → `text_delta` 事件 → CLI 实时渲染；最终消息与持久化内容一致 | P0 | 本地 mock SSE 端到端：CLI 输出顺序正确，最终写入历史为完整文本 |
| FR-6.2 | **重试分类**：超时 / 网络 / 429 / 5xx 可重试（指数退避、有上限、可取消）；其余 4xx 与解析错误不重试；重试产生 retry / attempt 事件，不产生多个终止事件 | P0 | 分类单测；重试次数达到上限后 status = failed；取消后不再重试；只有 1 个 run_finish |
| FR-6.3 | **超时与 usage**：模型请求与命令均超时可控；usage（input / output tokens）写入结果 / 事件，provider 提供时可在 CLI 展示 | P0 / P1 | 超时测试；usage 从 mock 响应解析并进入 `AgentRunResult` |
| FR-6.4 | **结构化错误与退出码**：错误类型、消息、可恢复性一致；CLI 退出码区分用法错误、配置错误、运行失败、取消 | P1 | 至少 4 类退出码有 CLI 测试或文档说明 |

### 6.7 FR-7 扩展与多代理（v0.4）

| 编号 | 需求 | 优先级 | 验收标准 |
|---|---|---|---|
| FR-7.1 | **轻量特性注册**：每项特性声明 id / 依赖 / 冲突；启动时校验；不做 FeatureCompiler / 不可变能力快照 | P1 | 缺依赖 / 冲突 / 重复 id 有启动错误与单测 |
| FR-7.2 | **技能（Skills）**：Markdown + frontmatter；按需加载 / 渐进披露；内置目录 + 用户目录；解析失败显式报错 | P0 | 解析单测；技能可被加载并在模型中可见 / 按需读取；坏 frontmatter 报错清楚 |
| FR-7.3 | **MCP 客户端**：使用官方 SDK；配置连接；发现工具并注册为 Auriga 工具；调用超时 / 错误映射为结构化结果；关闭时清理 | P0 | 以本地 mock MCP server 测试：连接、列工具、调用、错误、关闭；不联网 |
| FR-7.4 | **单层子代理**：并发池、任务派发、独立工具 / 工作区隔离策略明确、结果回收、可取消；不做 Swarm / 共享黑板 | P0 | 子代理可派发并收回结果；可取消；隔离策略有测试；不引入多级嵌套 |
| FR-7.5 | **插件边界**：若开放插件，优先进程外 / 独立权限边界；禁止把主 webview JS 当沙箱；本期不做市场 | P2 | 本期不实现；作为设计约束写入 ADR |
| FR-7.6 | **第二 Provider / TUI**：时间盒调研，二选一；结果再决定是否立项 | P2 | 产出 0.5 人日以内的决策记录；不阻塞 v0.4 发布 |

### 6.8 FR-8 CLI 体验

| 编号 | 需求 | 优先级 | 验收标准 |
|---|---|---|---|
| FR-8.1 | **现有 CLI 兼容**：`auriga "<task>"`、`-c/--config`、`-m/--model`、`-h/--help`、`-v/--version` 保留；进度走 stderr、最终回答走 stdout | P0 | 现有 CLI 冒烟测试继续通过；帮助文本更新 |
| FR-8.2 | **审批交互**：TTY 下显示审批卡（工具名、参数摘要、风险），选项为 **拒绝 / 本次允许 / 会话内允许**；**非 TTY 默认拒绝**并提示；不得静默放行。因 v0.2 尚无会话层，“会话内允许”随 FR-3.10 在 v0.3 出现在卡片上，v0.2 卡片为“拒绝 / 本次允许”两项 | P0（v0.2） | 交互与非交互路径均有测试；非 TTY 下需审批工具一律被拒；拒绝后模型收到错误结果 |
| FR-8.3 | **事件驱动渲染**：CLI 只订阅 `AgentEvent` 渲染，不直接读内核内部状态；事件顺序稳定 | P0 | CLI 层不 import 内核内部可变状态；golden 事件驱动快照测试 |
| FR-8.4 | **会话参数**：`--resume <sessionId>`（v0.3）；可选 `--session <id>` 新建指定 id；会话列出可后置 | P0（v0.3） | 恢复流程端到端测试；不存在的 id 报错清楚 |

### 6.9 FR-9 工程质量

| 编号 | 需求 | 优先级 | 验收标准 |
|---|---|---|---|
| FR-9.1 | **离线测试覆盖**：每个新行为都有离线测试；脚本化 fake provider；事件 golden 夹具；覆盖成功、未知工具、非法参数、审批拒绝 / 允许、取消、触限、工具异常、持久化往返、压缩触发 | P0 | 每个里程碑 `npm test` 全绿且不联网、不需要 API key |
| FR-9.2 | **轻量 ADR**：关键取舍各一篇（内核无状态 / 事件协议 / 审批语义 / 命令执行策略 / 压缩策略 / 扩展边界），只写“决定 / 备选 / 代价” | P0 | `docs/adr/NNNN-*.md` 随里程碑增加；模板在 M0 建立 |
| FR-9.3 | **文档同步**：每版本更新 README（能力、配置、路线图）与示例配置；CHANGELOG 记录破坏性变更 | P0 | 发布门禁检查 README / CHANGELOG / 示例配置已更新 |
| FR-9.4 | **依赖与许可**：运行时零依赖为默认，新增运行时依赖需 ADR；Apache-2.0、NOTICE、`package.json` 的 license 保持同步 | P0 | 发布前检查；无未记录的运行时依赖 |
| FR-9.5 | **跨平台**：Windows 优先（当前开发环境 PowerShell），兼容 macOS / Linux；路径、换行、信号取消有测试或 CI 覆盖 | P1 | CI 至少在 Windows + Linux 上跑 typecheck / build / test |

---

## 7. 非功能需求（NFR）

| 编号 | 类别 | 要求 | 验证方式 |
|---|---|---|---|
| NFR-1 | 可读性 | 内核小、模块职责单一、依赖方向清楚（core 不依赖 cli / 具体 provider / 存储）；注释说明“为什么”而非复述代码 | 代码评审；依赖检查（core 不 import session / cli） |
| NFR-2 | 可测试性 | 依赖全部可注入（client / tools / emit / approval / clock / idGenerator / store）；测试不联网、不需要 API key、结果确定 | 单测与 CI 离线运行；故障注入用例 |
| NFR-3 | 安全性 | 工具路径经 `realpath` 限制在工作区；写 / 改 / 执行必须审批；审批 fail-closed；不静默降级；不记录 API key 与敏感配置；`auriga.config.json` 不入库；子进程可被取消终止 | 越界 / 符号链接 / 拒绝审批 / 取消测试；配置 `.gitignore` 检查 |
| NFR-4 | 兼容性 | Node.js `>= 22.18.0`；ESM；TypeScript strict；对 v0.1 公开 API 保持兼容或经 ADR / CHANGELOG 明确声明破坏 | CI 在最低与当前 Node 版本运行；旧测试通过 |
| NFR-5 | 可移植性 | Windows 优先，兼容 macOS / Linux；路径分隔符、换行、进程信号处理跨平台 | Windows + Linux CI |
| NFR-6 | 资源与性能 | 无硬性性能指标；工具输出必须有上限（延续 512KB / 500 行 / 200 项目录；run_command 输出截断）；token 预算受控；JSONL 追加写不无限占用内存 | 上限测试；长会话压缩测试 |
| NFR-7 | 可靠性 | 一次 run 恰有一个终止事件；取消幂等；重试有上限；JSONL 尾部损坏可识别；写入失败不污染内存态 | 取消竞态 / 重试 / 损坏尾部测试 |
| NFR-8 | 可观测性 | 事件可落盘与重放理解；usage、重试、压缩状态可被 CLI 看到；错误包含可操作的上下文 | 事件 golden 夹具；CLI 输出检查 |
| NFR-9 | 许可与治理 | Apache-2.0；NOTICE 版权 `YimoLab`；新增文件头不冲突；文档中文为主 | 发布检查清单 |
| NFR-10 | 范围纪律 | 每个里程碑只做本 PRD 范围内的功能；新想法先入 backlog 与开放问题，不插入当前迭代 | 里程碑评审；对照非目标清单 |

---

## 8. 目标架构与核心契约草案

> 契约草案用于对齐 v0.2 的设计讨论，最终以 WBS 1.1.1 定稿的 `contracts` 与 ADR-0001 为准。

### 8.1 分层与数据流

```mermaid
flowchart LR
  CLI["CLI / 未来的 TUI"] --> S["AgentSession 会话层<br/>历史 · 队列 · 取消 · 恢复"]
  S -->|"AgentTurnRequest"| K["runTurn 单轮内核<br/>无状态 · 只处理这一回合"]
  K --> P["LlmClient Provider 适配器<br/>薄 · 带能力描述"]
  K --> T["工具流水线<br/>校验 → 策略 → 审批 → 执行 → 结果"]
  T --> A["审批回调 / 会话授权表"]
  K --> E["AgentEvent 事件流<br/>runId · seq · ts · toolCallId"]
  E --> CLI
  S --> J["JSONL SessionStore<br/>schemaVersion · 追加写"]
```

| 层 | 拥有 | 不拥有 |
|---|---|---|
| CLI | 参数解析、配置加载、事件渲染、审批交互 | 对话历史、循环逻辑、持久化 |
| AgentSession | 消息历史、system prompt、队列 / steering、取消当前 run、恢复、授权表 | 单轮循环细节、provider 协议 |
| runTurn 内核 | 一次回合的模型调用与工具循环、事件发射、预算 / 取消响应 | 历史持久化、UI、跨回合队列 |
| Provider 适配器 | 协议映射、响应归一、能力声明 | 重试循环、压缩、权限判断 |
| 工具流水线 / 工具 | 校验、策略、审批、执行、结构化结果 | 循环控制、事件序号 |
| SessionStore | JSONL 格式、schemaVersion、追加与读取 | 业务策略 |

### 8.2 建议目录（实施时可调整，调整需 ADR）

```text
src/
├─ cli.ts                     # 参数、配置、事件渲染、审批交互
├─ core/
│  ├─ contracts.ts            # AgentTurnRequest / AgentRunResult / AgentEvent 等
│  ├─ events.ts               # 事件信封、seq、发射器
│  ├─ turn.ts                 # runTurn：无状态单轮内核
│  └─ limits.ts               # 预算 / 截止时间
├─ providers/
│  ├─ types.ts                # LlmClient + 能力描述
│  └─ openai-compat.ts        # OpenAI 兼容适配器（非流式 → 流式）
├─ tools/
│  ├─ registry.ts             # 工具注册与 turn 级快照
│  ├─ validation.ts           # JSON Schema 校验
│  ├─ pipeline.ts             # 校验→策略→审批→执行→结果
│  └─ builtin/
│     ├─ read-file.ts
│     ├─ list-dir.ts
│     ├─ write-file.ts
│     ├─ edit-file.ts
│     └─ run-command.ts
├─ approval/
│  ├─ types.ts                # ApprovalDecision / ApprovalRequest
│  └─ broker.ts               # 审批回调与会话授权
├─ session/
│  ├─ session.ts              # AgentSession
│  ├─ store.ts                # SessionStore 接口
│  └─ jsonl-store.ts          # 追加式 JSONL 实现
└─ context/
   ├─ tokens.ts               # token 估算与预算
   ├─ microcompact.ts         # 第一层：纯函数截短
   └─ compact.ts              # 第二层：LLM 摘要
```

### 8.3 核心类型草案（v0.2 已冻结）

> 本节是 v0.2 契约的设计摘要，**冻结基线**是 [`docs/architecture/contracts.md`](./architecture/contracts.md) 与 [`src/core/contracts.ts`](../src/core/contracts.ts)。冻结时相对下列草案补充了：`permission_request.risk`、`AgentRunResult.error`、`ToolDefinition` 的 `risk`/`requiresApproval`/`ToolExecutionContext`、`LlmClient` 的 `capabilities` 与取消选项。字段与不变量以冻结文档为准。

```ts
// —— 运行结果与事件 ——
export type RunStatus =
  | "completed"
  | "max_model_calls"
  | "max_tool_calls"
  | "aborted"
  | "failed";

export interface EventEnvelope {
  runId: string;
  sessionId?: string;
  seq: number;      // 同一 run 内单调递增
  ts: number;       // 注入的 clock()，便于确定性测试
}

export type AgentEvent =
  | (EventEnvelope & { type: "run_start"; model: string })
  | (EventEnvelope & { type: "text_delta"; text: string })
  | (EventEnvelope & { type: "tool_call_start"; toolCallId: string; name: string; arguments: string })
  | (EventEnvelope & { type: "tool_result"; toolCallId: string; result: ToolResult })
  | (EventEnvelope & { type: "permission_request"; requestId: string; toolCallId: string; tool: string; summary: string })
  | (EventEnvelope & { type: "permission_decision"; requestId: string; decision: ApprovalDecision })
  | (EventEnvelope & { type: "retry"; attempt: number; reason: string })
  | (EventEnvelope & { type: "run_finish"; status: RunStatus; error?: { code: string; message: string } });

export interface AgentRunResult {
  runId: string;
  status: RunStatus;
  finalText: string;
  messages: Message[];
  usage?: { inputTokens: number; outputTokens: number };
}

// —— 单轮请求 ——
export interface AgentTurnRequest {
  sessionId?: string;
  messages: Message[];
  model: string;
  client: LlmClient;
  tools: ToolDefinition[];        // 本 turn 的固定快照
  approve?: (request: ApprovalRequest, signal: AbortSignal) => Promise<ApprovalDecision>;
  emit?: (event: AgentEvent) => void;
  signal?: AbortSignal;
  limits?: { maxModelCalls?: number; maxToolCalls?: number; deadlineMs?: number };
  clock?: () => number;           // 默认 Date.now
  idGenerator?: () => string;     // 默认随机 id
}

// —— 工具与审批 ——
export interface ToolResult {
  content: string;
  isError: boolean;
  details?: unknown;
}

export type ApprovalDecision = "deny" | "allow_once" | "allow_session";

export interface ApprovalRequest {
  requestId: string;
  toolCallId: string;
  tool: string;
  args: Record<string, unknown>;
  summary: string;
  risk: "read" | "write" | "exec";
}
```

**契约要点**：

- `AgentEvent` 的 `seq` 在单个 run 内从 1 单调递增；`run_finish` 必须是最后一个事件。
- 工具事件成对出现：`tool_call_start` → `tool_result`（无论成功、校验失败、被拒绝或异常都要有结果）。
- `approve` 缺省时，需要审批的工具直接拒绝并给出明确错误；不得由内核默认放行。
- `sessionId` 可缺省：内核本身不要求会话；会话层传入。
- `clock` / `idGenerator` 注入保证 golden 夹具的确定性。

---

## 9. 里程碑与验收

| 里程碑 | 主题 | 包含需求 | 退出标准（Gate） |
|---|---|---|---|
| **v0.1.0**（已完成，基线） | 最小闭环 | — | 只读工具 + 单次 CLI + 6 个离线测试；提交 `1b300e9` 已在远端 |
| **v0.2.0** | 内核边界与动手能力 | FR-1；FR-2.1–2.3；FR-3.1–3.9、3.11–3.12；FR-8.1–8.3；FR-9.1–9.5 对应部分 | `runTurn` 无状态可注入；结构化结果 5 种状态；事件 golden 夹具；工具流水线与审批 fail-closed；`write_file` / `edit_file` / `run_command` 全部经审批；typecheck / build / test 全绿；旧 6 测试通过；CLI e2e 覆盖审批拒绝与允许路径；README / CHANGELOG 更新并打 tag `v0.2.0` |
| **v0.3.0** | 会话与可恢复 | FR-3.10；FR-4.1–4.5；FR-5.1–5.4；FR-6.1–6.4；FR-8.4 | `AgentSession` 完整；JSONL 持久化 + `--resume` 重启恢复测试；同一会话单活动 run 与取消不复活；SSE 流式；重试分类与上限；两层压缩触发并可在 JSONL 中恢复；usage 记录；全部离线测试通过；打 tag `v0.3.0` |
| **v0.4.0** | 扩展与多代理 | FR-7.1–7.4、7.6；FR-2.6（若 spike 决定立项则另排） | 轻量特性注册；技能加载；MCP 客户端用 mock server 完成连接 / 列工具 / 调用 / 关闭；单层子代理可派发、取消、回收结果；时间盒 spike 结论落档；全部离线测试通过；打 tag `v0.4.0` |
| **v0.5+**（未承诺） | 界面 / 第二 Provider | FR-7.5、FR-2.6、UI | 仅在 v0.4 发布后按真实需求立项 |

**每次发布的通用 Definition of Done**：

1. `npm run typecheck`、`npm run build`、`npm test` 全绿；测试不联网、不需要 API key。
2. 新行为有测试；关键路径有 golden 事件夹具。
3. 关键取舍有 ADR；README、示例配置、CHANGELOG 已更新；版本号已提升并打 tag。
4. 运行时零新增依赖，或新增依赖有 ADR。
5. 对照“非目标”清单检查，没有顺手扩围。

---

## 10. 风险与开放问题

### 10.1 风险

| 编号 | 风险 | 影响 | 缓解措施 |
|---|---|---|---|
| R-1 | 范围蔓延：不自觉地朝 Open Vetta / CC GUI 的“大平台”长 | 里程碑拖延、学习价值下降 | 非目标清单写死；每个 Gate 对照检查；新功能先入 backlog 不在迭代中插入 |
| R-2 | 重构 v0.1 破坏兼容或测试不稳定 | 基线倒退、返工 | 保留 `runAgent` 兼容包装；golden 事件夹具；先契约后实现；改动前先跑旧测试 |
| R-3 | 审批交互体验差或存在默认放行 | 安全风险或流程卡顿 | fail-closed + 非 TTY 默认拒绝；三种决策清晰；审批相关测试齐全 |
| R-4 | `run_command` 跨平台行为差异（shell、信号、进程树） | Windows / Unix 表现不一致 | ADR-0002 明确执行策略；子进程可取消；CI 覆盖 Windows + Linux；输出截断 |
| R-5 | 上下文压缩复杂且易引入回归 | 摘要丢信息、恢复失败、缓存失效 | 先 Layer 1（纯函数）后 Layer 2；阈值配置化；原历史不丢；专项测试与 ADR |
| R-6 | 估算不确定（首次规划） | 排期偏差 | 每阶段 Gate 重新估算；预留 15% 缓冲；v0.2 完成后校准速度 |
| R-7 | 本地仓库落后远端（已发现） | 开发基于旧基线 / 覆盖代码 | WBS 0.1 先 `fetch` 并 fast-forward 到 `1b300e9`，再写代码 |
| R-8 | 依赖 / 许可证漂移 | 合规与可维护性问题 | 运行时零依赖默认；新增依赖需 ADR；发布检查同步 Apache-2.0 / NOTICE / package.json |
| R-9 | 过早引入 UI 或第二 Provider | 内核尚未稳定就分散精力 | 需求明确 v0.4 后时间盒调研，不在 v0.2 / v0.3 承诺 |

### 10.2 已确认的评审决策（2026-12-31，作者确认）

| 编号 | 问题 | 最终决定 | 落点 |
|---|---|---|---|
| Q-1 | `run_command` 是什么？是否经 shell？超时多少？ | **`run_command` 是给模型用的工具**：模型在 agent 循环中调用它，在 workspace 目录里执行命令（如 `npm test`、`git status`、`node scripts/x.js`），不是人类敲的 `auriga` CLI 入口。实现上默认 `spawn(program, args)` 不经 shell，需要管道 / 重定向时由参数显式开启；**超时默认 60 秒**、可配置 | FR-3.9、ADR-0002、WBS 1.5.3 / 1.5.4 |
| Q-2 | TTY 审批交互形式；非 TTY 默认？ | **采用** TTY 逐工具审批卡：拒绝 / 本次允许 / 会话内允许；**非 TTY 默认拒绝**并提示；不提供自动允许 / bypass 模式。v0.2 尚无会话层，卡片先提供“拒绝 / 本次允许”，第三项随会话授权在 v0.3 上线。**推论**：非交互脚本调用 `auriga` 时写 / 改 / 执行工具一律被拒；如将来需要无人值守自动化，应由嵌入方在代码中显式提供审批回调，CLI 本身不开 bypass 开关 | FR-3.5、FR-3.10、FR-8.2、WBS 1.4.3 / 1.6.1 / 2.3 |
| Q-3 | `edit_file` 多匹配时的策略 | **多匹配报错，同时提供显式“全部替换”**：默认要求唯一匹配，0 次或多次匹配均返回明确错误；只有模型显式传入 `replace_all: true` 才替换全部匹配，默认 `false` | FR-3.8、ADR-0002、WBS 1.5.2 |

### 10.3 已确认的评审决策（Q-4–Q-8，2026-12-31 M0 采用推荐默认值）

| 编号 | 问题 | 最终决定（采用推荐默认值） |
|---|---|---|
| Q-4 | JSONL 的记录粒度（消息级 vs 事件级）与文件布局 | 先做“header + 消息记录 + 关键事件记录（compaction、权限决策）”；事件全量落盘可后置 |
| Q-5 | 压缩阈值与保留 N 条的默认值 | 阈值按上下文窗口百分比配置化，保留最近 N 条工具结果；具体数值在 ADR-0004 定，不写硬编码 |
| Q-6 | 何时发布到 npm（`auriga-harness`）？ | v0.2.0 打 tag 后视情况发布；发布前确认包名仍可用 |
| Q-7 | v0.5 界面选 TUI 还是 Web？第二 Provider 选哪家？ | 等 v0.4 后时间盒 spike 再定，本期不承诺 |
| Q-8 | 会话存储是否要文件锁 / 并发保护？ | v0.3 先单进程、单会话单活动 run；文件锁与跨进程并发后置 |

---

## 11. 术语表

| 术语 | 含义 |
|---|---|
| Agent Harness | 模型之外的运行层：主循环、工具调用、上下文组装、权限、会话与界面入口 |
| Agent Loop | “思考 → 工具调用 → 观察 → 再思考”的循环 |
| Turn（回合） | 一次用户请求触发的完整处理；内核 `runTurn` 只处理这一个回合 |
| Run（运行） | 一次具体执行实例，带 `runId`；一次 run 恰有一个终止事件 |
| Session（会话） | 跨多回合的消息历史、队列、授权与持久化容器 |
| Steering | 运行中用户插入的引导消息，在安全点生效 |
| Approval | 审批；决策为 `deny`（拒绝）/ `allow_once`（本次允许）/ `allow_session`（会话内允许） |
| Fail-closed | 无法确认许可时默认拒绝，不静默降级放行 |
| Compaction | 上下文压缩；Layer 1 纯函数截短旧工具结果，Layer 2 LLM 摘要 |
| Tool Call ID | 工具调用唯一标识，用于关联调用与结果（`toolCallId`） |
| `run_command` | 暴露给模型的执行工具：由模型在 agent 循环中调用，在 workspace 内运行命令（默认不经 shell，超时默认 60 秒，需审批）。不是人类使用的 `auriga` CLI 入口 |
| Provider Adapter | 面向模型协议的薄适配器（如 OpenAI 兼容） |
| MCP | Model Context Protocol；用官方 SDK 接入外部工具服务 |
| Skills | Markdown + frontmatter 描述的按需加载能力包 |
| Subagent | 由主代理派发的单层子任务执行体，独立工具 / 工作区，回收结果 |
| ADR | Architecture Decision Record；轻量记录“决定 / 备选 / 代价” |
| Golden Test | 固定输入与期望事件序列的快照式测试夹具 |

---

## 12. 变更记录

| 版本 | 日期 | 说明 |
|---|---|---|
| v1.2 | 2026-12-31 | M0 评审：Q-4–Q-8 采用推荐默认值并定稿（JSONL 记录粒度、压缩阈值配置化、npm 发布条件、UI/第二 Provider 后置、v0.3 单进程单会话）；关联 v0.2 冻结契约；Q-1–Q-8 全部确认 |
| v1.1 | 2026-12-31 | 作者确认 Q-1–Q-3：`run_command` 为模型侧工具、默认不经 shell、超时 60s；审批三选项、非 TTY 默认拒绝；`edit_file` 多匹配报错并提供显式 `replace_all`。更新 FR-3.8 / FR-3.9 / FR-8.2 与 10.2 决策记录 |
| v1.0（评审稿） | 2026-12-30 | 基于会话 `session-68e5969e-0d6f-4fe5-9d85-74e33b0a1cf3` 与 v0.1.0 基线首版；待作者评审确认开放问题 |
