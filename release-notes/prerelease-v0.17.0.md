NuwaClaw 0.17.0 (Prerelease / Beta)

0.17 系列首个 beta：内置 Codex 引擎替换为 Nuwax Harness，本地电脑服务新增版本接口。

引擎

- 内置引擎由 Codex 切换为 Nuwax Harness（引擎 ID `nuwax-harness`）：通过 ACP 接入，支持 OpenAI Chat、
  Responses 和 Anthropic 协议。ACP 适配器与引擎分别锁定 `@nuwax-ai/nuwax-harness-acp-ts@1.2.60` 与
  `@nuwax-ai/nuwax-harness@0.18.72`，Electron 客户端与 Agent Kit 对齐 nuwax-client release/v3.3.0
  （`113befed`）基线。
- 历史 `codex` / `codex-cli` ID 统一解析到内置 Harness，旧会话路径保留兼容链接；Claude Code、nuwaxcode
  与自定义 Agent 的入口和配置不变。
- 同步模型协议与参数映射、日志路径配置、ACP 初始化及会话建立的超时恢复，以及上下文耗尽的错误上报。
- 依赖页的「Codex ACP」改为「Nuwax Harness」，引擎与适配器随安装包一并内置。

本地电脑服务

- Computer HTTP 服务新增 `GET /version`，响应结构与 Nuwax 一致：`data.service` 为
  `nuwaclaw-computer-service`，`data.version` 为当前运行的 NuwaClaw 版本。旧客户端在 `/version` 返回 404
  时沿用原有业务接口。

构建

- macOS x64 改用 Intel runner 原生构建（`macos-26-intel`）：Harness 原生文件要求 Node 运行时与目标架构
  一致，不再交叉编译。
- 修复 Windows 构建中内置 Node 解压失败的问题：`Expand-Archive` 在 runner 的 `prepare:all` 流程里以退出码 0
  静默失败。解压改用系统自带 bsdtar（显式 `System32` 路径，避开 Git Bash 的 GNU tar），并以关键产物校验
  解压结果，不再被静默失败带过。

验证：Electron 全量测试 1,438 项通过、18 项跳过；Agent Kit 84 项通过；主进程 TypeScript 检查、导入边界
检查及生产构建通过。实机验证在 macOS 完成（旧目录迁移、原会话 ID 恢复、同会话 Chat → Responses 切换、
SSE 回传、系统信息采集）；`/version` 在 Windows / Linux 经 HTTP 路由模拟测试，Harness 启动链路在其余
平台尚无实机回归记录，建议各平台装后先确认一次会话能正常建立。

此版本进入 beta 更新通道；默认 stable 通道保持现有版本。
