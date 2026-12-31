# Changelog

本文件记录 Auriga 的重要变更。格式参考 Keep a Changelog；版本号遵循语义化版本。

## [Unreleased]

### Added

- v0.2 核心契约冻结：`src/core/contracts.ts` 与 `docs/architecture/contracts.md`，覆盖回合请求/结果、事件协议、工具结果、审批与 Provider 能力描述。
- ADR-0001：单轮内核边界与依赖注入；ADR 模板与索引。
- GitHub Actions CI：Windows + Linux，Node 22.18.0 与当前 LTS。

### Changed

- PRD 与 WBS 更新到 v1.2：Q-4–Q-8 采用推荐默认值，Q-1–Q-8 全部定稿。
- README 路线图与 PRD 里程碑对齐，并链接需求、WBS 与架构文档。

## [0.1.0] - 2026-12-30

### Added

- 最小可运行闭环：`runAgent` 主循环、OpenAI 兼容非流式客户端、JSON 配置与单次任务 CLI。
- 两个只读内置工具：`read_file`（带行号、分页）与 `list_dir`，带工作区 `realpath` 边界校验。
- 工具错误回填（未知工具、非法 JSON、文件不存在等）与 `maxSteps` 上限。
- 6 个离线测试：循环、工具执行、越界防护、错误恢复、步数上限与协议映射。
