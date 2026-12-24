NuwaClaw 0.18.0 (Stable)

0.18 系列首个正式版：MCP 配置支持环境变量模板，内置 Nuwax Harness、nuwaxcode 与 nuwax-file-server 跟进到
最新版本，并修复 Windows 安装包构建失败。

版本号说明：本版代码与 `prerelease-v0.17.10` beta 相同（适配器 1.2.82 / 引擎 0.18.96），仅把版本号改为
0.18.0 并新增发布说明。已安装 0.17.x（含 0.17.10 beta）的客户端会收到升级。

MCP 配置模板

- MCP 配置里的 `${VAR}`、`${VAR:-默认值}`、`{env:VAR}` 在连接前展开，远程 MCP 的 `headers` / `authToken`
  与 stdio MCP 的 `args` / `env` 不再把占位符原样发出。
- 本地 MCP 以该条目自身的 `env` 为基础，并可引用本次会话 `agent_server.env` 中的全部变量（会话变量在
  模板查找中优先）；平台下发的 MCP 以处理后的 `agent_server.env` 为来源，不读取操作系统环境变量，
  未定义的变量保持原样。
- 含模板语法的 persistent 服务一律按会话运行，不进入全局 bridge：不同会话各自使用自己展开后的身份与
  凭据；bridge 的配置也不随会话变化，新会话到来不会让已有会话的 MCP 断开。
- 设置页的「测试」与表单编辑器同样生效；表单编辑不再丢失 JSON 中配置的 `headers` / `env`，宽松 JSON
  解析不再改写字符串里的 URL、`{env:VAR}` 与 `,}`。
- 展开后的凭证只写入会话级代理配置，落盘配置保持原样；代理配置使用私有临时目录，在停止或重启全部
  服务、退出应用时清理。
- ACP 调试日志对密钥字段脱敏，并对展开后的会话密钥值按值打码。

依赖

- 内置 Nuwax Harness：适配器 `@nuwax-ai/nuwax-harness-acp-ts` 1.2.72 → 1.2.82，引擎 `@nuwax-ai/nuwax-harness`
  0.18.85 → 0.18.96。上游变更未在本仓逐项复测。
- 内置 nuwaxcode 1.17.5 → 1.17.17。
- `nuwax-file-server` 的 npm 兜底安装版本 1.6.0 → 1.6.8，与构建期随包版本一致。

构建

- 修复 Windows 安装包构建失败：构建脚本不再经由 `npx` 调用 `electron-builder` 与 `tsc`，改为按 `bin`
  字段解析本地入口后直接执行，规避 npm 11.21+ 下 `.cmd` shim 解析失败。

验证

- Electron 全量测试 1,480 项通过、18 项跳过；构建脚本测试 37 项通过；agent-kit 84 项测试通过；主进程
  TypeScript 检查、导入边界检查、主进程与渲染进程生产构建通过。
- `prerelease-v0.17.10` beta 的五个平台构建及 beta 通道同步成功；引擎 0.18.96 的五个平台安装包均可下载。
- 开发环境实测（macOS arm64，claude-code 引擎，由模型真实调用工具）：会话 A 调用会话身份服务、
  chrome-devtools（经 bridge）与远程模板服务均成功；随后环境变量不同的会话 B 到来，bridge 未重启；在同一个
  会话 A 中再次调用三个工具均成功，两个会话各自拿到自己的身份。
- 停止/重启全部服务后，旧的会话级代理配置目录被清理，服务恢复健康；新会话的三个 MCP 工具仍能
  正常调用。
- Nuwax Harness 引擎（适配器 1.2.82、引擎 0.18.96）在 macOS arm64 上的会话创建与提示词执行成功。

已知限制

- stdio 类 MCP 的 `args` 会被 `@nuwax-ai/mcp-proxy-ts` 原样写入代理日志（`~/.nuwaclaw/logs/mcp-proxy/`），
  模板展开后也是如此（展开前写的是占位符）；`env` 与远程 MCP 的 `headers` 不会被记录。需要放密钥时请配置在
  `env` 中。
- 手动修改某个 persistent 服务的配置会重启 bridge，已有会话里走 bridge 的 MCP 会断开，重建会话后恢复。
  这是 0.17 即有的行为。
- Nuwax Harness 与 MCP 会话的实机验证仅在 macOS arm64 上进行，Windows / Linux 建议升级后先确认一次会话
  能正常建立。
