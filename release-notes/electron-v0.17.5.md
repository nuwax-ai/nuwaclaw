NuwaClaw 0.17.5 (Stable)

0.17 系列首个正式版：内置 Codex 引擎替换为 Nuwax Harness，设备注册上报客户端版本，本地电脑服务新增
版本接口。适配器与引擎为 1.2.72 / 0.18.85。

版本号说明：本版代码与 `prerelease-v0.17.4` beta 相同（仅新增发布说明）。正式版取 0.17.5 而非 0.17.4，
是为了让已安装 0.17.4 beta 的客户端能收到升级。

引擎

- 内置引擎由 Codex 切换为 Nuwax Harness（引擎 ID `nuwax-harness`）：通过 ACP 接入，支持 OpenAI Chat、
  Responses 和 Anthropic 协议。适配器与引擎随安装包一并内置，分别锁定
  `@nuwax-ai/nuwax-harness-acp-ts@1.2.72` 与 `@nuwax-ai/nuwax-harness@0.18.85`。
- 历史 `codex` / `codex-cli` ID 统一解析到内置 Harness，旧会话路径保留兼容链接；Claude Code、nuwaxcode
  与自定义 Agent 的入口和配置不变。
- 依赖页的「Codex ACP」改为「Nuwax Harness」。
- 同步模型协议与参数映射、日志路径配置、ACP 初始化及会话建立的超时恢复，以及上下文耗尽的错误上报。

相对 0.17.2 beta 的引擎跟进（适配器 1.2.69 → 1.2.72，引擎 0.18.83 → 0.18.85）
（以下摘自上游提交说明，未在本仓逐项复测）

- 引擎新增「分块写大文件」提示词：输出上限较小的模型写完整网页等大文件时，改为先写骨架、再逐段填充，
  避免一次性输出被 `max_tokens` 截断成半截文件。指引按实际生效的输出上限判断，只在一次写不完时注入。
- 引擎外联收口补齐 Harness 直接入口与后台出站。
- 适配器新增 thinking 关闭机制：经 Chat 协议接入的模型可以关闭思考输出，推理强度选项中新增
  「Turn thinking off」。`qwen4-35b-a3b` 默认启用，其他模型可通过 `NUWAX_THINKING_OFF` 环境变量指定。
  该机制要求引擎 0.18.85 及以上。
- 适配器的标题、建议等辅助请求改为跟随当前会话的网关与模型路由。

设备注册

- 社区版设备注册时上报当前运行的 NuwaClaw 版本（`sandboxConfigValue.version`），供服务端识别与兼容
  判断；版本 IPC 不可用时注册照常继续。

本地电脑服务

- Computer HTTP 服务新增 `GET /version`，响应结构与 Nuwax 一致：`data.service` 为
  `nuwaclaw-computer-service`，`data.version` 为当前运行的 NuwaClaw 版本。旧客户端在 `/version` 返回 404
  时沿用原有业务接口。

构建

- macOS x64 改用 Intel runner 原生构建（`macos-26-intel`）：Harness 原生文件要求 Node 运行时与目标架构
  一致，不再交叉编译。
- 修复 Windows 构建中内置 Node 解压失败的问题：`Expand-Archive` 以退出码 0 静默失败，解压改用系统自带
  bsdtar，并校验关键产物。

验证

- Electron 全量测试 1,438 项通过、18 项跳过；Agent Kit 84 项通过；主进程 TypeScript 检查、导入边界检查
  及生产构建通过。升级到 1.2.72 / 0.18.85 后 engines 单测 412 项通过。
- macOS 已完成实机验证（旧目录迁移、原会话 ID 恢复、同会话 Chat → Responses 切换、SSE 回传、系统信息
  采集），并做过开发环境 ACP 冒烟：`initialize` 与 `session/new` 在 chat 与 anthropic 两种路由下均成功。
- 引擎 0.18.85 的五个平台安装包均可下载。
- `/version` 在 Windows / Linux 经 HTTP 路由模拟测试。Windows 与 Linux 的 Harness 启动链路尚无实机回归
  记录，升级后建议先确认一次会话能正常建立。
