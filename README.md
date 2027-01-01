# Auriga

**御者握缰，四马同向。**

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)

Auriga 是一个轻量、可改造的 AI 智能体运行框架（agent harness）：智能体主循环、工具调用、模型接入、配置和 CLI 都在一个可读的小核心里。名字取自拉丁语“御者”（也是御夫座）——模型负责奔跑，缰绳在你手里。

> 当前版本 **v0.2.0**：无状态回合内核、工具流水线与审批、五个内置工具和事件驱动 CLI 已经就绪，功能刻意保持克制，方便边读边改。路线图见文末；需求、工作分解与架构决策分别见 [PRD](docs/PRD.md)、[WBS](docs/WBS.md) 与 [ADR 索引](docs/adr/README.md)。

## 它现在能做什么

- **主循环**：组装消息 → 调模型 → 执行模型请求的工具 → 把结果回填 → 再调模型，直到模型给出最终回答或达到 `maxSteps`。
- **OpenAI 兼容模型接入**：默认指向 DeepSeek（`https://api.deepseek.com`，`deepseek-chat`），任何 OpenAI 兼容的 `/chat/completions` 服务都能通过 `baseUrl` 接入。
- **五个内置工具（v0.2）**：
  - `read_file`：带行号读取工作区内的 UTF-8 文本文件，支持 `start_line` / `end_line` 分页。
  - `list_dir`：列出工作区内的目录条目。
  - `write_file`：在工作区内创建或覆盖文本文件（`risk: write`，需审批，上限 1 MiB）。
  - `edit_file`：工作区内精确字符串替换（`risk: write`，需审批；默认唯一匹配，`replace_all: true` 才全替换）。
  - `run_command`：在 workspace 内运行程序（`risk: exec`，需审批；默认不经 shell、超时 60 秒、输出截断、取消时终止进程树）。
- **工作区边界**：工具只接受工作区内的真实路径（经过 `realpath` 校验，`../` 和符号链接逃逸都会被拒绝）。
- **错误回填**：未知工具、非法 JSON 参数、文件不存在等都会变成工具结果文本返回给模型，让它自行纠正，而不是让进程崩溃。
- **工具流水线与审批**：解析与 Schema 校验 → 审批（`deny` / `allow_once` / `allow_session`，无回调或异常时 fail-closed）→ 执行 → 结构化 `ToolResult` 与事件；`runTurn` 回合开始冻结工具快照，多个工具调用按模型顺序串行处理。
- **配置与 CLI**：单次任务式命令行入口，支持 `--config`、`--model`、`--help`、`--version`。
- **配置项**：`provider.*`、`agent.*`（含 `maxToolCalls`）、`tools.commandTimeoutMs` / `tools.commandOutputChars`、`approval.nonInteractive`（仅允许 `deny`，不提供自动放行或 bypass 模式）。
- **事件驱动 CLI**：只订阅 `AgentEvent` 渲染到 stderr；TTY 下写 / 执行工具弹审批卡（拒绝 / 本次允许），非 TTY 默认拒绝并提示；退出码区分成功 / 运行失败 / 用法错误 / 配置错误 / 取消（SIGINT 130）。
- **离线测试**：140 个用例，用脚本化的假模型和本地 HTTP 桩覆盖主循环、事件协议、审批、工具流水线、内置工具、配置、CLI 交互、越界防护、超时截断与取消、错误恢复、步数上限、协议映射、会话层、会话级授权表与 JSONL 存储；其中含 11 个内核场景测试、6 个事件 golden 夹具、4 个 CLI 端到端测试、13 个会话层测试、10 个授权表测试与 12 个 JSONL 存储测试。

尚未实现（见路线图）：流式输出、上下文压缩、子代理、插件系统、MCP；会话层 `AgentSession` 已在开发分支落地（可替换 `SessionStore`：内存参考实现与 JSONL 持久化 `JsonlSessionStore`；单会话单活动 run，取消后旧 run 的迟到结果与事件不复活；会话级授权表按“工具 + 目标范围”自动放行，可查询 / 撤销，不持久化、不跨会话复用）。

## 快速开始

要求 **Node.js ≥ 22.18**（开发与测试直接用 Node 原生 TypeScript 类型剥离运行 `.ts`，无需先编译）。

```sh
git clone https://github.com/YimoLab/auriga-harness.git
cd auriga-harness
npm install
cp auriga.config.example.json auriga.config.json
```

设置 API 密钥（名称由配置里的 `provider.apiKeyEnv` 决定，默认 `DEEPSEEK_API_KEY`）：

```powershell
# PowerShell
$env:DEEPSEEK_API_KEY = "sk-your-key"
npm run dev -- "读取 README.md，用三句话总结这个项目"
```

```sh
# bash / zsh
export DEEPSEEK_API_KEY="sk-your-key"
npm run dev -- "读取 README.md，用三句话总结这个项目"
```

运行过程中，工具调用会实时打印到 stderr，最终回答输出到 stdout：

```text
→ read_file {"path":"README.md"}
← 1	# Auriga (+120 more line(s))
最终回答……
```

也可以先构建再运行编译产物，或者链接成全局命令：

```sh
npm run build
node dist/cli.js "列出仓库根目录并说明每个条目是什么"

npm link            # 之后直接使用：auriga "你的任务"
auriga --help
```

### 使用本地或第三方 OpenAI 兼容服务

改 `auriga.config.json` 里的 `provider` 即可。密钥环境变量名也可以自定义：

```json
{
  "provider": {
    "baseUrl": "http://127.0.0.1:11434/v1",
    "model": "your-model",
    "apiKeyEnv": "LOCAL_LLM_API_KEY",
    "timeoutMs": 120000
  }
}
```

`baseUrl` 指向回环地址（localhost / 127.0.0.1 / ::1）且对应环境变量为空时，不发送 `Authorization` 头，方便接本地推理服务；指向远程地址却缺少密钥时，CLI 会直接报错并说明该设置哪个变量。

## 配置参考

把 `auriga.config.example.json` 复制为 `auriga.config.json`（已加入 `.gitignore`，不会误提交）。字段说明：

| 字段 | 默认值 | 说明 |
|---|---|---|
| `provider.baseUrl` | `https://api.deepseek.com` | OpenAI 兼容服务地址；请求发往 `<baseUrl>/chat/completions` |
| `provider.model` | `deepseek-chat` | 模型名，可被 `--model` 覆盖 |
| `provider.apiKeyEnv` | `DEEPSEEK_API_KEY` | 保存 API 密钥的环境变量名 |
| `provider.timeoutMs` | `120000` | 单次模型请求超时（毫秒） |
| `agent.maxSteps` | `12` | 主循环最多调用模型的轮数 |
| `agent.maxToolCalls` | `50` | 单回合最多进入流水线的工具调用数（含非法参数、被拒绝与触限的调用） |
| `agent.workspaceRoot` | `.` | 工具可访问的工作区根目录，相对路径按配置文件所在目录解析 |
| `agent.systemPrompt` | 内置提示词 | 给模型的系统提示词 |
| `tools.commandTimeoutMs` | `60000` | `run_command` 的默认超时（毫秒），可被模型调用参数 `timeout_ms` 覆盖 |
| `tools.commandOutputChars` | `20000` | `run_command` stdout / stderr 各自保留的最大字符数，超出即截断 |
| `approval.nonInteractive` | `"deny"` | 非 TTY 环境下的审批默认动作；只接受 `"deny"`，其他取值会抛出配置错误 |

## 架构

```text
你 ──任务──▶ CLI (src/cli.ts)
                │  读配置、解析 API 密钥
                ▼
            runAgent (src/loop.ts)  ← v0.1 便捷包装，内部调用 runTurn
                │  1. 系统提示 + 用户消息 + 工具清单 ──▶ LlmClient.chat()
                │  2. 没有工具调用 ──▶ 返回最终回答
                │  3. 有工具调用 ──▶ ToolRegistry.execute() ──▶ 结果写回 tool 消息
                └─ 重复第 1 步，直到完成或达到 maxSteps
```

```text
auriga-harness/
├─ src/
│  ├─ cli.ts       命令行入口：参数解析、配置加载、事件打印
│  ├─ loop.ts      智能体主循环 runAgent()
│  ├─ llm.ts       OpenAiCompatClient：OpenAI 兼容协议映射与错误处理
│  ├─ tools.ts     ToolRegistry + 内置工具 read_file / list_dir / write_file / edit_file / run_command
│  ├─ core/        无状态回合内核：contracts、events、turn、errors、validation、pipeline、tool-catalog、approval/
│  ├─ session/     会话层：AgentSession、可替换 SessionStore、JsonlSessionStore 与会话级授权表（WBS 2.1–2.4，v0.3 开发中）
│  ├─ config.ts    配置加载、默认值与校验
│  ├─ types.ts     消息、工具、LLM 客户端接口
│  └─ index.ts     库入口，导出以上模块
├─ test/           node:test 测试（17 个测试文件，140 条用例，含 golden 夹具）
├─ auriga.config.example.json
├─ LICENSE         Apache-2.0
└─ NOTICE
```

> `runAgent` 只是便捷包装而非内核：新代码请直接调用 `runTurn`（`src/core/turn.ts`），并通过 `AgentEvent` 事件流消费回合过程。

核心抽象只有三个，都是接口，替换很容易：

- `LlmClient`（`src/core/contracts.ts`）：带 `capabilities` 的 `chat(request, { signal })`。`OpenAiCompatClient` 已实现该契约并把失败归一为 `ProviderError`（`src/core/errors.ts`）。
- `ToolDefinition`（`src/core/contracts.ts`）：名称、描述、JSON Schema、`risk`（read / write / exec）与返回 `ToolResult` 的 `execute(args, ctx)`；`ToolRegistry`（`src/tools.ts`）仍负责注册与提供 turn 快照。
- `AgentEvent`（`src/core/contracts.ts`）：`run_start` / `text_delta` / `tool_call_start` / `tool_result` / `permission_request` / `permission_decision` / `retry` / `run_finish` 的统一事件协议。

## 添加你自己的工具

在 `src/tools.ts` 里照着写一个对象，再注册进 `builtinTools()`：

```ts
import type { ToolDefinition } from "./core/contracts.ts";

export const wordCountTool: ToolDefinition = {
  name: "word_count",
  description: "Count the whitespace-separated words in a UTF-8 file inside the workspace.",
  risk: "read",
  parameters: {
    type: "object",
    properties: { path: { type: "string", description: "File path relative to the workspace root." } },
    required: ["path"],
    additionalProperties: false,
  },
  async execute(args, ctx) {
    const { readFile } = await import("node:fs/promises");
    const path = await import("node:path");
    const target = path.resolve(ctx.workspaceRoot, String(args.path));
    const text = await readFile(target, "utf8");
    return { content: `${text.split(/\s+/).filter(Boolean).length} words`, isError: false };
  },
};
```

> 生产工具请复用 `resolveExisting()` 的工作区路径校验，上面的示例为了简洁省略了它。

## 开发

```sh
npm run typecheck   # tsc --noEmit
npm run build       # 输出到 dist/
npm test            # 运行离线测试，不需要 API 密钥
```

## 路线图

后续范围与优先级以 [PRD](docs/PRD.md) 和 [WBS](docs/WBS.md) 为准：

- [x] v0.1 最小闭环：主循环、OpenAI 兼容客户端、`read_file` / `list_dir`、CLI、离线测试
- [x] v0.2 动手能力与稳定内核：无状态 `runTurn` 事件流、工具流水线与权限审批、`write_file` / `edit_file` / `run_command`（Windows 优先）、结构化结果与取消、golden 事件夹具与 CLI 端到端测试、发布 v0.2.0
- [ ] v0.3 可观测与可恢复：流式输出、`--output-format stream-json`、JSONL 会话持久化、`--resume`、上下文压缩、插件安全边界、流式工具参数
- [ ] v0.4 扩展性：插件注册表、MCP 客户端、子代理与任务计划、第二模型 Provider、TUI 时间盒 spike
- [ ] v0.5 界面：由 v0.4 后的 spike 结论决定 TUI 或 Web UI 的范围

## 许可证

[Apache License 2.0](LICENSE)。你可以自由使用、修改、分发和商用，包括闭源分发；需要保留许可证与版权声明，并附带其中明确的专利授权条款。版权归属见 [NOTICE](NOTICE)。
