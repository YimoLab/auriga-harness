# ADR-0001：单轮内核边界与依赖注入

| 项目 | 内容 |
|---|---|
| 状态 | 已接受 |
| 日期 | 2026-12-31 |
| 决策者 | Auriga 作者 |
| 关联 | [PRD v1.2](../PRD.md) 第 3、5、8 节；[WBS](../WBS.md) 1.1.2；[核心契约](../architecture/contracts.md) |

## 背景

Auriga v0.1.0 只有一个 `runAgent(options, userInput)`：它把消息数组、循环、工具执行和字符串返回值绑在一起，调用方无法传入事件，也无法在不启动完整 agent 的情况下测试单轮行为。v0.2 要支持可替换的界面、审批与测试，v0.3 还要加入会话与持久化。如果不先划清内核边界，会话、存储和 UI 逻辑会继续长进循环里。

## 决定

1. **`runTurn(request)` 是无状态的单轮内核。** 输入是 [AgentTurnRequest](../architecture/contracts.md)，输出是 `AgentRunResult`。它只处理这一个回合：组装模型请求、调用模型、执行工具、发射事件、在终态返回完整结果。它不持有跨回合历史。
2. **依赖全部由宿主注入。** `client`、`tools`、`approve`、`emit`、`clock`、`idGenerator`、`signal`、`limits` 都在请求里传入。内核不创建全局单例，不读取环境变量，不直接读取配置或会话文件。
3. **会话与存储在内核之外。** v0.3 的 `AgentSession` 拥有历史、队列、取消与恢复，`SessionStore` 拥有 JSONL 格式和追加写。`runTurn` 不 import `session/` 或 `store/`，也不写盘。宿主把消息历史放进请求，把结果里的完整消息写回自己的会话。
4. **`runAgent` 保留为薄包装。** 旧的 `runAgent(options, userInput)` 继续导出给 v0.1 调用方与旧测试；它只负责把 `systemPrompt`、`userInput` 和 `options` 适配成 `runTurn` 请求，收集最终文本或映射到原有错误类型，不承载新逻辑。
5. **事件是输出数据，不是 UI 状态。** 内核只发射 `AgentEvent`；CLI、未来的 TUI/Web 和测试夹具各自订阅、渲染或断言。内核不知道终端、审批卡样式或渲染状态，也不直接调用 UI。
6. **工具是回合开始时的固定快照。** 请求里的 `tools` 在整个回合内保持不变；模型只能调用快照里的工具。工具结果通过结构化 `ToolResult` 返回，审批缺失或不明确时按 fail-closed 拒绝。

```mermaid
flowchart LR
  H["宿主 / CLI / 未来的 AgentSession"] -->|"AgentTurnRequest"| K["runTurn 内核"]
  K --> C["注入的 LlmClient"]
  K --> P["工具流水线<br/>校验 → 审批 → 执行"]
  P --> A["注入的 approve 回调"]
  K -->|"AgentEvent"| E["emit 回调 / 测试夹具"]
  K -->|"AgentRunResult"| H
```

## 备选方案

| 方案 | 优点 | 未采用的原因 |
|---|---|---|
| 保留一个有状态的 `Agent` 类，内部持有历史并直接调模型/工具 | 调用方代码少 | 状态与循环耦合，单元测试必须构造完整对象，v0.3 会话层也会与内核重复持有历史 |
| 把会话和 JSONL 存储直接放进 `runTurn` | 一个入口就能持久化 | 内核被迫理解会话、文件格式与恢复语义，边界模糊，无法单独测试单轮协议 |
| 让事件总线直接驱动 UI，内核持有 UI 引用 | 接线少 | 内核依赖界面实现，无法在无界面环境复用；事件也无法作为稳定协议被测试 |
| 只保留 `runAgent`，在其内部加分支支持流式/审批/多轮 | 兼容性最好 | 旧签名无法表达工具快照、审批回调、取消令牌和结构化结果，最终会变成层层特判 |

## 代价与影响

- **正面**：内核可以用脚本化 fake client、fake clock 和 fake idGenerator 完全离线测试；CLI 与未来界面只依赖事件和结果；会话、存储、工具可以独立演进。
- **代价**：调用方需要自己组装 `client`、`tools`、审批回调和消息历史；请求对象变宽。`runAgent` 的兼容包装会短暂保留两套接口（v0.2 期间）。
- **约束**：核心 `src/core/` 不 import `node:fs`、会话或存储模块；不读取 `process.env`；不直接写 stdout/stderr。需要这些能力的适配放在 CLI 或宿主。`runTurn` 不得修改调用方传入的 `messages` / `tools` 对象。

## 后续

- WBS 1.2.1–1.2.5 按本 ADR 实现事件发射器、`runTurn`、结构化结果、取消与 `runAgent` 兼容包装。
- WBS 1.4.x 在 `runTurn` 之外实现工具流水线，内核通过注入的 `approve` 与 `ToolResult` 交互。
- v0.3 的 `AgentSession` 组合 `runTurn`，不反向侵入内核；若未来需要跨回合状态，先写新 ADR。
