# 参考项目调研：命令工具（run_command）是怎么处理的

| 项目 | 内容 |
|---|---|
| 日期 | 2026-12-31 |
| 范围 | 两个本地参考实现：`reference/open-vetta`、`reference/desktop-cc-gui`（均为只读参考，不复制代码） |
| 问题 | 它们各自如何定义、执行、超时、审批、回传模型侧命令工具 |
| 结论用途 | 为 Auriga `run_command`（FR-4）的 v0.2 实现提供对照；本文只记录事实与建议，不改动 PRD/WBS 的既定范围 |

## 1. 一句话结论

- **Open Vetta 是"自己实现命令工具"**：内核注册 `bash` / `shell` 两个工具，模型给一串 `command`，宿主侧选 shell 拉起子进程，自带沙箱、提权审批、前后台管理、截断落盘。
- **CC GUI 是"外部 CLI 的桌面控制台"**：它没有模型侧命令工具。命令由它拉起的 Claude Code / Codex / OMP / OpenCode / CodeBuddy / Qoder 等引擎原生执行；CC GUI 只负责四档权限模式映射、把引擎的权限询问渲染成审批卡、把用户决定写回引擎 stdin，以及在无法提问或超时时**默认拒绝**。

---

## 2. Open Vetta

### 2.1 工具定义

`packages/runtime-node/src/coding/shared/command-tool.ts:4-40`：

| 字段 | 类型 | 说明 |
|---|---|---|
| `description` | string，可选，≤100 字符 | 给用户看的一句话理由 |
| `command` | string，必填 | "Bash command to execute." |
| `timeout` | number，可选，秒 | 硬超时：超过即杀进程；"Unrelated to auto-promote soft wait" |
| `run_in_background` | boolean，可选 | 立即后台执行并返回 task ID；用于不会自行退出的进程；忽略 `timeout`；结束后自动投递 `<task-notification>` |
| `sandbox_permissions` | `"network"` \| `"unsandboxed"`，可选 | 仅沙箱会话；请求放宽本次命令的沙箱 |
| `justification` | string，可选，≤200 字符 | 与 `sandbox_permissions` 同时使用，展示给用户；缺失则直接拒绝执行 |

- `bash` 与 `shell` 共用同一份 schema 与同一个 `createCommandTool` 工厂（`bash-tool.ts`、`shell-tool.ts` 各 24 行，仅 `name` 不同），注释写明是"避免切换模式时工具定义变化打断提示词缓存"。
- `shell` 的工具描述追加 "On Windows, this tool uses PowerShell by default."；`bash` 则用 POSIX shell（如 Git Bash）。默认命令工具是 `bash`（`system-prompt-policy.ts:176-177`）。

### 2.2 执行管线

`packages/runtime-node/src/coding/host/bash-executor.ts`：

- 模型给的是整串 `command` 字符串，不是 `program + args`：`spawn(shell.executable, [...shell.args, resolvedCommand], { cwd, detached: platform !== "win32", env, stdio: ["ignore","pipe","pipe"] })`——由 shell 解释管道、重定向、通配符。
- 非 Windows 用 `detached: true` 便于整组杀进程；超时/取消走 `killNodeProcessTree(child.pid)`。
- 输出：合并采集 stdout/stderr，`stripAnsi`、`sanitizeBinaryOutput`、去 `\r`；用 `StringDecoder` 增量解码，UTF-8 fatal 失败时回退 `gb18030`；结束后 `setImmediate` 结算，避免后台进程继承管道把工具调用挂住。
- 一次性缓冲 100 KB；超过 50 KB（`DEFAULT_MAX_BYTES = 50 * 1024`）写入系统临时目录 `pi-bash-<hex>.log`，结果文本尾部保留并附 `[Showing lines X-Y of Z. Full output: <path>]`；最多回显 2000 行（`truncation.ts`：`DEFAULT_MAX_LINES = 2000`、`DEFAULT_MAX_BYTES = 50 * 1024`）。

### 2.3 超时与后台

- 纯前台模式：`timeout = input.timeout ?? blockUntilSec`，默认 `DEFAULT_COMMAND_BLOCK_UNTIL_SEC = 45` 秒（`foreground-command-executor.ts`）。超时 → 杀进程树，错误信息 `Command timed out after ${seconds} seconds`。
- 会话支持后台时（`createBackgroundCommandToolExecutor`）：
  - 传了 `timeout` 且没要求后台 → 仍走纯前台硬超时；
  - 没传 `timeout` → 命令先放到后台服务里跑，工具调用"软等"最多 45 秒；期间仍在运行就**自动转后台**，返回 `Command still running after 45s; auto-promoted to background task <id>` + 任务 ID + 输出文件 + 当前部分输出，并提示"300 秒后若仍在运行会被自动终止"（`DEFAULT_AUTO_PROMOTED_TIMEOUT_SEC = 300`）；
  - `run_in_background: true` → 立即返回 `Command running in background with task ID: <id>` 与输出文件路径；完成时自动投递 `<task-notification>`；模型被要求用 `task_output` / `task_stop`，不要用 sleep 轮询。
  - `run_in_background: true` 但会话不支持后台 → 直接报错，不降级为前台。
- 前台执行时每 50 ms 通过 `onUpdate` 推送一次累计输出（UI 可流式显示）。

### 2.4 退出码与错误

`foreground-command-executor.ts`：

- 退出码为 0：正常返回 `outputText`（空则 `(no output)`）。
- 退出码非 0：工具**抛错**，错误文本 = 输出 + `Command exited with code ${exitCode}`——模型同时看到输出与失败状态。
- 被取消：`${output}Command aborted`。
- 超时：`Command timed out after ${seconds} seconds`。
- 命令前后对受保护目录做快照比对，发现变化就在结果里追加警告。

### 2.5 审批与沙箱

Open Vetta 默认把命令放进沙箱：Windows / macOS 默认断网，Linux 用 bubblewrap（不拆网络命名空间，所以 `network` 提权在 Linux 等于未申请，见 `node-sandbox-host.ts` 的 `restrictsNetwork: platform !== "linux"`）。普通命令（工作区内、不越界）**不弹审批**，直接执行。只有以下情况才问用户：

1. 申请 `sandbox_permissions` 提权（`network` / `unsandboxed`）；
2. shell 命令要写工作区之外的路径；
3. 访问拒绝列表内的敏感路径。

三条规则（`packages/coding-agent/src/execution/sandbox/tool-utils.ts`、`permission-policy.ts`、`authorization-routing.ts`）：

- **没有可审批的人就不执行**：定时任务、IM 会话等 `authorization.isAvailable()` 为 false 时，提权请求直接报错并明确告知模型 "The command was not run."
- **拒绝信息带反绕过指令**：`The user denied sandbox escalation ... Do not retry it with another escalation or a workaround; continue without it or ask the user.`
- **三种决定**：`deny | allow_once | allow_session`。`allow_session` 只有非敏感请求可用：`network` 授权整个会话所有命令；`unsandboxed` 只授权"单一程序"（`request.program`）；路径授权按根目录。`unsandboxed` 若不是单一简单命令、或目标路径命中拒绝列表，只能本次授权。
- **`sandbox_permissions` 必须带 `justification`**，否则报错 `... requires a justification ... The command was not run.`，且提权字段在 full access 会话被忽略。
- 决策顺序：先问可选的 permission hook（`allow` / `deny`），hook 失败或未决再走宿主 authorization，**失败默认拒绝**。
- 子代理的审批请求会归到父会话下展示（带 origin 标记）。

### 2.6 关键文件索引（相对 `reference/open-vetta/`）

| 内容 | 路径 |
|---|---|
| 工具 schema 与工厂 | `packages/runtime-node/src/coding/shared/command-tool.ts` |
| 工具描述 | `packages/runtime-node/src/coding/shared/command-description.ts` |
| 前台执行器 | `packages/runtime-node/src/coding/shared/foreground-command-executor.ts` |
| 后台/自动转后台 | `packages/runtime-node/src/coding/shared/background-command-executor.ts` |
| 子进程与输出清洗 | `packages/runtime-node/src/coding/host/bash-executor.ts` |
| 截断常量 | `packages/runtime-node/src/coding/shared/truncation.ts` |
| 权限规则 | `packages/coding-agent/src/execution/sandbox/tool-utils.ts`、`permission-policy.ts`、`authorization-routing.ts` |
| 沙箱宿主 | `packages/runtime-node/src/sandbox/node-sandbox-host.ts`、`windows-host.ts` |

---

## 3. CC GUI（desktop-cc-gui）

### 3.1 职责边界

- CC GUI 是 Tauri 桌面壳，用 `claude -p --input-format stream-json --output-format stream-json --permission-prompt-tool stdio` 等方式拉起外部 CLI 引擎。
- 它**不提供**模型侧命令工具，也不自行执行、截断命令输出；`Bash` 等工具由各 CLI 原生提供，执行与截断由 CLI 负责，CC GUI 只消费引擎事件并渲染。
- 仓库里的终端（`src-tauri/src/terminal.rs`，PTY）是给人用的，不是模型工具。

### 3.2 四档权限模式及映射

`src/features/composer-permissions.ts` 与 `src-tauri/src/engine/claude.rs:127-129`：每个引擎声明自己支持的档位。Claude 支持 `auto`（默认）/ `manual` / `plan` / `bypass`。`configure_permissions`（`claude.rs:261-317`）：

| 档位 | Claude CLI 参数 | 说明 |
|---|---|---|
| auto | `--permission-mode acceptEdits` + 预批准 `WebSearch`、`WebFetch` | acceptEdits 只自动批准编辑；无头 `-p` 不能弹 CLI 自己的提示，所以这两个只读网络工具在 auto 下额外预批准 |
| manual | `--permission-mode default` | 每次改动前询问，询问以 `can_use_tool` 控制请求发到 CC GUI |
| plan | `--permission-mode plan` | 只规划不执行 |
| bypass | `--dangerously-skip-permissions` | 跳过全部权限 |
| 受限工具集（如任务工作台只读） | `--permission-mode plan` + `--allowedTools <白名单>` + 对 `Bash/Edit/Write/NotebookEdit/Task` 显式 `--disallowedTools` 兜底 | 防模式解析差异 |
| 纯文本轮次（`no_tools`） | `--tools ""` + `--strict-mcp-config` + `default` + `--no-session-persistence` | 不可信第三方文本翻译，不给任何工具 |

### 3.3 审批卡与回复协议

- 引擎发来 `can_use_tool` control_request → Rust 解析成 `EngineEvent::ControlPermission { request_id, tool_name, tool_use_id, input }`（`events.rs:136-142`、`claude/messages.rs:350-397`）；`AskUserQuestion` 走另一条 Question 事件。**每个 control_request 必须恰好回一个 control_response**，否则 CLI 永久挂起。
- 前端 `ToolPermissionCard`（`components/QuestionCard.tsx:325-364`）显示"需要权限 · <toolName>"和 `JSON.stringify(input, null, 2)` 全文（Bidi 控制字符转义成 `\uXXXX`），按钮为"拒绝 / 仅允许本次"（当 `scope === "turn"` 时第二个按钮是"仅允许本轮"）。
- 用户点击 → `respondToToolPermission` → IPC `answerQuestion(runId, requestId, allow === true ? { decision: "allow" } : null)`，以宿主结果为唯一真相。
- Rust 回复（`claude.rs:53-77`）：允许 → `{ "behavior": "allow", "updatedInput": input }`（原样回传停下时的输入）；拒绝 → `{ "behavior": "deny", "message": ... }` 包进 `{ "type": "control_response", "response": { "subtype": "success", "request_id", "response" } }` 写回 CLI stdin。
- 拒绝消息按原因分三种并指导模型：
  - 用户拒绝：`The user denied permission for this {tool_name} call.`
  - 超时：`Nobody answered the permission prompt for this {tool_name} call in time, so it was denied. Work around it, or tell the user what you would have run so they can approve it.`
  - 无法展示：`The {tool_name} call was denied automatically because its permission request could not be shown to the user. ...`

### 3.4 失败即拒绝（fail-closed）

- `TOOL_PERMISSION_TIMEOUT = 300` 秒（`reader.rs:45`），到点自动回 `ToolDenial::Timeout`。
- `reader/control.rs:224-273`：只有"Claude 引擎 + sink 是聊天视图 + 不在等续答 + 保留 stdin + 工具名非空且不是 `ExitPlanMode` + input 是对象"才展示卡片；否则立即回 `ToolDenial::Unshown` 自动拒绝。
- 进程结束、stdin 关闭等场景同样自动拒绝。**绝不让引擎无限等待**。
- 已知取舍（changelog）：审批卡在会话切换时会被取消；并行权限请求按到达顺序排队，卡上显示工具名与完整参数。

### 3.5 各引擎差异（不统一）

| 引擎 | 做法 |
|---|---|
| Claude Code | 走上面的 `can_use_tool` 审批卡，四档模式 |
| ACP 类（OMP、MiniMax 等） | `session/request_permission` 投影为问题卡，选项对应 `allow_once / allow_always / reject_once / reject_always`；OMP daemon 按用户选中的 label/id 回帧；full access 之外才问 |
| Qoder | 引擎请求自动选择 allow 类选项，无卡片 |
| OpenCode | `permission.asked` 自动答 `"once"`；bypass 时答 `"always"`（会话级） |
| Codex | native manual 模式在会话里显示 approve / decline |

### 3.6 关键文件索引（相对 `reference/desktop-cc-gui/`）

| 内容 | 路径 |
|---|---|
| 启动参数与权限映射 | `src-tauri/src/engine/claude.rs`（`supported_permissions` 127-129，`configure_permissions` 261-317） |
| 事件定义 | `src-tauri/src/engine/events.rs:136-142` |
| 控制请求解析 | `src-tauri/src/engine/claude/messages.rs:350-397` |
| 审批超时与 fail-closed | `src-tauri/src/engine/reader.rs:45`、`reader/control.rs:224-273`、`reader/process.rs:219` |
| 回复入口 | `src-tauri/src/engine/registry/replies.rs:70-100` |
| 前端审批卡 | `src/features/chat/components/QuestionCard.tsx:325-364` |
| 前端提交 | `src/features/chat/store/messaging.ts:87-100` |
| 模式定义 | `src/features/composer-permissions.ts` |

---

## 4. 并排对比

| 维度 | Open Vetta | CC GUI |
|---|---|---|
| 命令工具归属 | 自己的内核工具 `bash` / `shell` | 无；由外部 CLI 原生提供（如 Claude 的 `Bash`） |
| 参数形态 | 模型给整串 `command`，宿主侧 `shell ... command` 解释 | 各 CLI 自己的 schema，CC GUI 不解析 |
| 执行主体 | Open Vetta 进程直接 spawn | CLI 子进程自行执行 |
| 超时 | 显式 `timeout` 秒：硬杀进程树；45s 软等后自动转后台（后台任务 300s 后自动终止） | 审批等待 300s → 自动拒绝；命令本身超时由引擎负责 |
| 后台/长进程 | 内建任务服务、task ID、输出文件、完成通知、`task_output` / `task_stop` | 不管理；随引擎能力 |
| 输出 | 合并 stdout/stderr、清 ANSI、UTF-8→GB18030 回退、50KB/2000 行尾部截断、完整输出落临时文件、50ms 增量推送 | 由 CLI 采集与截断，GUI 只渲染事件 |
| 退出码 | 非 0 → 工具报错，文本为"输出 + Command exited with code N" | 由 CLI 以工具结果事件表达 |
| 审批触发 | 默认沙箱内静默执行；只在提权 / 写工作区外 / 敏感路径时询问 | 取决于引擎的权限档位；manual 下由引擎发权限请求 |
| 审批选项 | `deny` / `allow_once` / `allow_session`（会话级，范围受限） | 拒绝 / 仅允许本次（或本轮）；ACP 类型四选项 |
| 无人值守/无法提示 | 无审批人 → 不执行；hook 失败 → 拒绝 | 无法展示卡片 → 立即自动拒绝；超时 → 拒绝 |
| 拒绝反馈 | 明确告诉模型不得换个方式绕过 | 明确告诉模型原因并建议绕开或告知用户 |
| 沙箱 | 有（Windows/macOS 断网，Linux bubblewrap） | 无自身沙箱，取决于引擎与权限档位 |

---

## 5. 对 Auriga 的启示（候选，未改 PRD/WBS）

Auriga 已定的 FR-4 方向是 `program + args` 直启（不经 shell 解释）、默认超时 60s、三态审批（拒绝 / 本次允许 / 会话内允许）、非 TTY 默认拒绝、超时杀进程树（PRD Q-1–Q-3 已定）。对照两个参考：

1. **保持 argv 直启为默认，shell 必须显式开启**。Open Vetta 选整串命令是为了模型书写方便，但把解释与转义问题交给了 shell；Auriga 的 argv 形态更小、更可预测，管道/重定向需要时用显式 `shell` 参数即可。两者不是非此即彼。
2. **超时语义可直接沿用参考的"硬超时 + 杀进程树"**，默认 60s 与 Open Vetta 的 45s / 300s 是同一量级；后续若要长任务，再把"自动转后台 + 任务通知"作为独立需求（它需要任务服务、生命周期、UI，不适合塞进 v0.2 的 `run_command`）。
3. **采纳输出治理**：50KB / 2000 行尾部截断、完整输出落临时文件并在结果里给出路径、清 ANSI、非 UTF-8 回退 GB18030、非 0 退出码作为 `isError` 并保留输出。这是两个参考里最值得直接照搬的实现细节。
4. **采纳审批的 fail-closed 措辞**：拒绝、超时、无审批人三种原因分开写，并明确告知模型不得绕过；审批等待应设上限（参考为 300s），到点默认拒绝而不是无限挂起。Auriga 现有三态与此兼容。
5. **会话级授权要限定范围**：参考实现里 `network` 可整会话、`unsandboxed` 只对单一程序、敏感路径只能本次。Auriga v0.3 做会话授权时应把"授给谁、授多久、授多大范围"写进 PRD，避免一次同意等于永久放行。
6. **沙箱是参考项目里成本最高的一块**，Auriga 当前没有沙箱能力，不建议进入 v0.2；如需，应单独立项并评估 Windows 兼容代价（Open Vetta 在 Windows 上依赖专门的原生沙箱宿主程序）。
