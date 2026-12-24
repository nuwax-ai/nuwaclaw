NuwaClaw 0.17.9 (Prerelease / Beta)

本版在 0.17.8 beta 基础上更新内置依赖，并带上代码复查发现的几处 MCP 加固修复。

依赖变更

- 内置 Nuwax Harness：适配器 `@nuwax-ai/nuwax-harness-acp-ts` 1.2.72 → 1.2.81，引擎 `@nuwax-ai/nuwax-harness`
  0.18.85 → 0.18.95；`agent-kit` 的 peer 依赖同步对齐到 1.2.81。上游变更未在本仓逐项复测。
- `nuwax-file-server`：npm 兜底安装版本 1.6.0 → 1.6.8，与构建期随包版本一致（构建期仍从上游 `main` 准备）。
- lockfile 只包含上述依赖的解析结果：引擎 0.18.95 的 `tar` 按其声明范围 `^7.0.0` 解析为 7.5.23，其余依赖
  的解析保持不变。

MCP 加固修复（相对 0.17.8）

- persistent 服务的 bridge 启动与配置同步改为串行执行。此前服务启动时的预热若尚未完成，首个会话的配置
  同步会与它并发重启 bridge，可能泄漏子进程和 HTTP 监听，并把依赖会话变量的 persistent 服务路由到全局
  bridge 中的无身份实例。现在同步会等待预热结束；已确认依赖会话变量的服务也不再复用 bridge 中残留的
  实例（设置页「测试」同理），始终使用本会话展开后的配置。
- 会话级代理配置目录在「停止服务」时即删除，不再等到退出；目录被系统临时文件清理移除后，会重新以
  私有权限建立。
- `session/new` 调试日志在按字段名脱敏之外，对展开后的会话密钥值按值打码；MCP 参数里出现数字等
  非字符串值时，不再导致会话创建失败。
- 会话配置中仍有未解析模板时，按服务名记录 warn（不输出取值），便于定位连接失败的原因。

本版包含 0.17.5 正式版之后的全部改动

- MCP 模板展开（自 0.17.7）：MCP 配置里的 `${VAR}` / `${VAR:-默认值}` / `{env:VAR}` 在连接前展开，远程 MCP 的
  `headers` / `authToken` 与 stdio MCP 的 `args` / `env` 不再把占位符原样发出；可引用本次会话
  `agent_server.env` 的全部变量，未定义的变量保持原样。展开后的凭证只写入会话级代理配置，落盘配置保持原样。
- Windows 安装包构建修复（自 0.17.7）：构建脚本不再经由 `npx` 调用 `electron-builder` 与 `tsc`，改为按
  `bin` 字段解析本地入口后直接执行，规避 npm 11.21+ 下 `.cmd` shim 解析失败。
- 内置 nuwaxcode 1.17.5 → 1.17.17（自 0.17.8）。

已知限制

- stdio 类 MCP 的 `args` 会被 `@nuwax-ai/mcp-proxy-ts` 原样写入代理日志
  （`~/.nuwaclaw/logs/mcp-proxy/`），模板展开后也是如此（展开前写的是占位符）。需要放密钥时请配置在
  `env` 中：代理自身日志不输出 `env`，远程 MCP 的 `headers` 同样不会被记录。此项需在代理包内修复。

验证

- Electron 全量测试 1,479 项通过、18 项跳过；构建脚本测试 37 项通过；agent-kit 84 项测试通过。
- 主进程 TypeScript 检查、导入边界检查、主进程生产构建与 `prepare:harness`（适配器 1.2.81、引擎 0.18.95）
  通过；`pnpm install --frozen-lockfile` 通过。
- 引擎 0.18.95 的 macOS arm64 / x64、Windows x64、Linux x64 / arm64 安装包均可下载。
- 开发环境实测：`webhook-test` MCP 的三个工具真实调用成功，`${AGENT_ID}`、`{env:AGENT_ID}`、
  `${未定义变量:-默认值}` 三种写法的展开结果正确。

此版本进入 beta 更新通道；默认 stable 通道保持现有版本。
