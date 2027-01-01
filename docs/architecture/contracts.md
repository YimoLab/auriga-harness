# Auriga v0.2 核心契约

| 项目 | 内容 |
|---|---|
| 状态 | **已冻结（v0.2）** |
| 冻结日期 | 2026-12-31 |
| 源码 | [`src/core/contracts.ts`](../../src/core/contracts.ts) |
| 依据 | [PRD v1.2](../PRD.md) 第 8.3 节、[WBS](../WBS.md) 1.1.1、[ADR-0001](../adr/0001-turn-kernel-boundary.md) |

本文档与 `src/core/contracts.ts` 是 v0.2 的契约基线。实现可以增加内部模块，但不能改变这里的字段语义、终止状态和事件不变量；需要变更时走 [第 9 节](#9-变更控制) 的流程。

## 1. 目的与原则

契约只规定 **调用方与内核之间可见的数据形状**，不规定内部实现。四条原则：

1. **无状态**：`runTurn` 只处理一个回合；历史、持久化、队列和 UI 渲染都在宿主侧。
2. **全注入**：模型客户端、工具、审批、事件接收器、时钟、ID 生成器、取消信号和预算都从 [`AgentTurnRequest`](#4-单轮请求) 传入。
3. **确定性**：同一组 fake client / 工具 / `clock` / `idGenerator` 产生完全相同的事件序列与结果；golden 夹具不依赖真实时间、随机数或网络。
4. **Fail-closed**：需要审批但没有可用的 `approve` 回调，或回调拒绝/异常时，不执行工具。

## 2. 运行结果与状态

`runTurn` 返回 `Promise<AgentRunResult>`，并尽力以 `run_finish` 事件结束。可预期的失败（模型错误、预算触顶、取消）通过 `status` 与 `error` 表达，不向调用方抛出。

| `RunStatus` | 含义 | `finalText` | `error` |
|---|---|---|---|
| `completed` | 模型返回了不含工具调用的最终回答 | 该回答文本 | 无 |
| `max_model_calls` | 模型调用次数达到 `maxModelCalls`，仍未得到最终回答 | 最后一条 assistant 文本，或空串 | 无 |
| `max_tool_calls` | 工具调用预算耗尽 | 最后一次 assistant 文本，或空串 | 无 |
| `aborted` | 请求的 `signal` 被触发 | 最后一条 assistant 文本，或空串 | 无 |
| `failed` | 内核或 Provider 抛出未归一的错误 | 最后一条 assistant 文本，或空串 | 必有 `{ code, message }` |

**终止优先级**：以最先观察到的终止条件为准；同一边界同时满足时按 `aborted` > `failed` > `max_model_calls` > `max_tool_calls` > `completed` 处理。`aborted` 一旦在模型调用或工具执行期间发生，后续不再发起新的模型调用或工具执行。

`AgentRunResult` 字段：

| 字段 | 说明 |
|---|---|
| `runId` | 本次 run 的唯一标识，由注入的 `idGenerator()` 生成一次 |
| `status` | 上表五种之一 |
| `finalText` | 最后一条 assistant 的文本内容；没有则为空串 |
| `messages` | 回合结束后的完整消息数组（含请求传入的历史）——内核返回新数组，不修改调用方原数组 |
| `usage` | 可选；仅当客户端声明 `reportsUsage` 且响应带回计量时出现 |
| `error` | 仅 `failed` 时出现；`code` 为稳定的机器可读字符串，`message` 面向人 |

## 3. 事件协议

### 3.1 信封

```ts
interface EventEnvelope {
  readonly runId: string;
  readonly sessionId?: string; // 请求给了就原样复制到每个事件
  readonly seq: number;        // 从 1 开始，单 run 内 +1 单调递增
  readonly ts: number;         // 每次发射时调用注入的 clock()
}
```

`seq` 只在同一个 run 内唯一；跨 run 不要求连续。`ts` 允许相等（fake clock 常量），事件顺序只看 `seq`。

### 3.2 事件类型

| `type` | 附加字段 | 何时发射 | 次数 |
|---|---|---|---|
| `run_start` | `model` | 内核校验请求后、第一次模型调用前 | 恰好 1 次，必须是第一个事件 |
| `text_delta` | `text` | 模型返回非空 assistant 文本时；v0.2 非流式实现每条 assistant 消息发一次，文本可能为空则不发 | 0..每次 assistant 消息 1 次 |
| `tool_call_start` | `toolCallId`, `name`, `arguments`（原始 JSON 字符串） | 准备处理一个模型请求的工具调用时，在处理流水线之前 | 每个工具调用恰好 1 次 |
| `tool_result` | `toolCallId`, `result: ToolResult` | 该工具调用结束（成功、校验失败、拒绝、异常或触限）后 | 与 `tool_call_start` 一一配对 |
| `permission_request` | `requestId`, `toolCallId`, `tool`, `summary`, `risk` | 工具需要审批时，在调用 `approve` 之前 | 每次审批恰好 1 次 |
| `permission_decision` | `requestId`, `decision` | 审批回调返回或无法审批时，在工具执行/拒绝之前 | 与 `permission_request` 一一配对 |
| `retry` | `attempt`, `reason` | v0.3 重试策略使用；v0.2 不发射，类型先冻结 | 0..N |
| `run_finish` | `status`, `error?` | run 终止时 | 恰好 1 次，必须是最后一个事件 |

`permission_request` 上的 `risk` 是冻结时相对 PRD 草案补充的字段，用于审批卡展示风险；`AgentRunResult.error` 同为冻结时补充，便于宿主不必从事件流反查失败原因。

### 3.3 顺序不变量

```text
run_start
  (text_delta | tool_call_start ... tool_result | permission_request permission_decision ...)*
run_finish
```

1. `run_finish` 之后不得再发射任何事件；事件发射器在终态后拒绝继续发射。
2. 每个 `tool_call_start` 后面必须有且只有一个同 `toolCallId` 的 `tool_result`，顺序上紧邻该调用的审批与执行事件。多工具调用按模型返回顺序逐个处理（不是并发）。
3. 需要审批的工具固定顺序：`tool_call_start` → `permission_request` → `permission_decision` → `tool_result`。不需要审批的工具只有 `tool_call_start` → `tool_result`。
4. `approve` 缺省、返回 `deny`、抛异常或返回非法值时：仍发射 `permission_request` 与 `permission_decision`（`deny`），再以 `isError: true` 的 `tool_result` 结束；工具不执行。
5. 工具预算耗尽时，尚未处理的每个工具调用仍发射 `tool_call_start` 和 `tool_result`（`isError: true`，`details.code` 为 `tool_call_limit`），然后发射 `run_finish`，`status: "max_tool_calls"`。
6. `emit` 是同步回调，必须快速返回且不得抛异常；宿主违约导致的异常不在事件完整性保证范围内。
7. 取消发生在上游调用进行中时：不再发起新的模型或工具调用；为保持工具事件配对，正在进行的工具调用会补发一条 `tool_result`（`isError: true`，`details.code` 为 `aborted`），随后立即以 `run_finish`（`status: "aborted"`）结束；尚未开始的剩余工具调用不发事件。

## 4. 单轮请求

```ts
interface AgentTurnRequest {
  readonly sessionId?: string;
  readonly runId?: string; // 可选：宿主预留的 run id；缺省由 idGenerator() 生成
  readonly messages: readonly Message[];
  readonly model: string;
  readonly client: LlmClient;
  readonly tools: readonly ToolDefinition[];
  readonly workspaceRoot?: string;
  readonly approve?: (request: ApprovalRequest, signal: AbortSignal) => Promise<ApprovalDecision>;
  readonly emit?: (event: AgentEvent) => void;
  readonly signal?: AbortSignal;
  readonly limits?: { maxModelCalls?: number; maxToolCalls?: number; deadlineMs?: number };
  readonly clock?: () => number;        // 默认 Date.now
  readonly idGenerator?: () => string;  // 默认 crypto.randomUUID
}
```

| 字段 | 缺省与约束 |
|---|---|
| `runId` | 可选（v0.3 新增可选字段）；宿主（会话层）在发起前预留的 run id，用于绑定事件归属；缺省由 `idGenerator()` 生成 |
| `messages` | 调用方给出完整上下文（含 system/user 历史）；内核只读并在内部复制，结果返回新数组 |
| `model` | 非空字符串；传给 `client.chat` 与 `run_start.model` |
| `client` | 唯一模型入口；v0.2 只使用 `chat()`，按非流式响应处理 |
| `tools` | 本回合固定快照；缺省不等于空——契约要求显式传入数组，空数组表示无工具 |
| `workspaceRoot` | 工具上下文中的工作区绝对路径；缺省用 `process.cwd()`。宿主（CLI / 会话层）应显式传入配置里的工作区根，内核不读配置文件 |
| `approve` | 缺省时所有需要审批的工具 fail-closed |
| `emit` | 缺省时丢弃事件，但事件序号/结果不变 |
| `signal` | 取消令牌；触发后尽快终止，且不再发起新的模型/工具调用 |
| `limits.maxModelCalls` | 正整数；缺省 12（沿用 v0.1 `maxSteps`） |
| `limits.maxToolCalls` | 正整数；缺省 50；计数包括校验失败、被拒绝和触限的调用 |
| `limits.deadlineMs` | 正毫秒数；v0.2 仅校验并保留字段，暂不强制截止；限时执行与超时分类在 v0.3 落地 |
| `clock` | 用于 `ts`（以及后续 `deadlineMs` 实现）；测试注入固定/可控时钟 |
| `idGenerator` | 生成 `runId` 和审批 `requestId`；必须唯一；`toolCallId` 来自模型/Provider 适配器 |

**预算语义**：

- `maxModelCalls`：每次调用 `client.chat` 计 1 次（v0.2 不含重试；v0.3 重试另计并写回 ADR）。
- `maxToolCalls`：每个进入流水线的模型工具调用计 1 次，无论结果成功、参数非法、被拒绝还是异常。
- 模型调用预算用尽时不再发起下一次调用，以 `max_model_calls` 结束；工具调用预算用尽时按第 3.3 节完成合成结果，以 `max_tool_calls` 结束。

## 5. 工具与审批

### 5.1 工具

```ts
type ToolRisk = "read" | "write" | "exec";

interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parameters: JsonSchema; // 顶层 object
  readonly risk: ToolRisk;
  readonly requiresApproval?: boolean; // 缺省 = risk !== "read"
  execute(args: Record<string, unknown>, ctx: ToolExecutionContext): Promise<ToolResult> | ToolResult;
}

interface ToolExecutionContext {
  readonly workspaceRoot: string;      // 绝对路径
  readonly signal: AbortSignal;
  readonly onProgress?: (message: string) => void;
}

interface ToolResult {
  readonly content: string;   // 回填给模型的文本
  readonly isError: boolean;
  readonly details?: unknown; // 结构化细节；错误时建议含 code
}
```

工具流水线顺序固定为 **解析参数 → 校验 Schema → 策略/审批 → 执行 → 包装结果**。未知工具、非法 JSON、参数不合法、审批拒绝、执行异常都变成 `isError: true` 的 `ToolResult` 并回填模型，不使整个 run 变成 `failed`。`risk: "read"` 且未显式 `requiresApproval: true` 的工具可直接执行；其余必须审批。

### 5.2 审批

```ts
interface ApprovalRequest {
  readonly requestId: string;
  readonly toolCallId: string;
  readonly tool: string;
  readonly args: Record<string, unknown>;
  readonly summary: string;
  readonly risk: ToolRisk;
}

type ApprovalDecision = "deny" | "allow_once" | "allow_session";
```

- `summary` 是面向人的简短说明（工具名 + 关键参数，如路径或命令），不替代 `args`。
- `requestId` 每次审批唯一；`toolCallId` 与模型工具调用对应。
- `allow_session` 类型在 v0.2 冻结但内核不维护会话授权表：`runTurn` 收到它与 `allow_once` 同样只放行当前调用；CLI 只提供“拒绝 / 本次允许”。会话级授权表由 v0.3 WBS 2.3 在 `AgentSession` 层实现（`src/session/grants.ts`，授权键为“工具 + 目标范围”，仅驻留会话内存，不持久化、不跨会话复用）。
- `approve` 抛异常、返回非法值或缺失：按 `deny` 处理并给出明确的拒绝结果文本，绝不默认放行。

## 6. Provider 能力

```ts
interface LlmCapabilities {
  readonly supportsTools: boolean;
  readonly supportsStreaming: boolean;
  readonly reportsUsage: boolean;
}

interface LlmClient {
  readonly capabilities: LlmCapabilities;
  chat(request: ChatRequest, options?: { readonly signal?: AbortSignal }): Promise<ChatResponse>;
}
```

| 能力 | v0.2 语义 |
|---|---|
| `supportsTools` | 为 `false` 时内核不向该客户端传工具（或由适配器忽略工具）；需要工具的任务会自然结束于无工具回答 |
| `supportsStreaming` | 描述能力，不代表内核已实现流式；v0.2 内核只消费非流式 `chat()`，流式读取在 v0.3 落地 |
| `reportsUsage` | 为 `true` 且响应带 `usage` 时，把用量汇总进 `AgentRunResult.usage`；否则省略 |

`ChatRequest` / `ChatResponse` / `Message` / `JsonSchema` / `ToolCall` 仍由 `src/types.ts` 定义并由 `src/core/contracts.ts` 重导出；v0.2 不移动它们。`src/types.ts` 中的旧 `LlmClient` 仅服务 v0.1 兼容层；`OpenAiCompatClient` 已迁移到本契约（WBS 1.3）。适配器把传输、HTTP 与解析失败归一为 `ProviderError`（`kind` / `code` / `retryable` / 可选 `status`），429、5xx、超时与网络失败标记为可重试。

## 7. 消息与兼容层

- 消息角色与字段保持 v0.1 形状：`system` / `user` / `assistant`（含 `toolCalls`）/ `tool`（含 `toolCallId`）。v0.2 不引入多模态或结构化内容块。
- `runTurn` 的 `messages` 输入是只读快照；返回的 `AgentRunResult.messages` 是新的完整数组，包含初始消息、每次 assistant 消息和每个工具结果。
- `runAgent(options, userInput)` 在 v0.2 保留签名与旧 6 个测试的行为：内部组装 `[system, user]`，把旧 `ToolRegistry` 适配为固定工具快照，调用 `runTurn`，成功返回 `finalText`，触顶时抛出 `MaxStepsExceededError`，其余失败按旧行为抛出错误。旧 `AgentEvent`（`assistant`/`tool_result`/`final`）由包装器从新事件映射，不改变旧测试与 CLI 的可见输出。

## 8. 确定性测试要求

golden 夹具必须满足：

1. 使用脚本化 fake `LlmClient`、固定 `clock()`（可返回常量或递增序列）和固定 `idGenerator`（如 `run-1`、`req-1`）。
2. 对同一输入断言完整 `events` 数组：`seq` 从 1 连续递增、`run_start` 第一、`run_finish` 最后且唯一、其后无事件。
3. 断言每个 `tool_call_start` 与 `tool_result` 的 `toolCallId` 配对且数量相等；审批事件 `requestId` 配对。
4. 覆盖至少：成功完成、多步工具循环、工具拒绝、审批允许、参数非法/未知工具、取消、模型触限、工具触限、工具异常。
5. 测试不联网、不读真实环境变量、不需要 API key；时间与文件系统副作用均受控。

## 9. 变更控制

- 本契约在 `v0.2.0` 发布前冻结；实现阶段发现必须调整时，先改 `contracts.ts` 与本文档，并在 PR/commit 说明中附 ADR 修订或新 ADR。
- 只允许**新增可选字段**而不破坏既有消费者；删除字段、改语义、改事件顺序或改终止状态属于破坏性变更，必须记入 `CHANGELOG.md` 并按 ADR 流程评审。
- `v0.3` 的流式 API、JSONL 存储格式、压缩与重试默认值不在本契约冻结范围，分别由 WBS 2.8 / 3.8 的 ADR 决定。
