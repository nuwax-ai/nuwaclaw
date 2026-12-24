NuwaClaw 0.17.10 (Prerelease / Beta)

本版在 0.17.9 beta 基础上修复「后到的会话导致已有会话的 MCP 断开」的问题，并跟进内置 Nuwax Harness
的最新版本。

修复

- 含模板语法的 persistent MCP 服务一律按会话运行，不再进入全局 bridge。此前的判断依赖当前会话的变量：
  带默认值模板的 persistent 服务是否进 bridge 取决于哪个会话先到，后到的会话可能触发 bridge 重启并换端口，
  已有会话里走 bridge 的 MCP（如 chrome-devtools）随之断开，需要重建会话才恢复。
  现在 bridge 的配置只取决于本地配置本身、不随会话变化，新会话到来不会重启 bridge。
- 行为变化：模板只靠服务自身 `env` 就能解析的 persistent 服务，此前由所有会话共享一个进程，
  现在也改为每个会话各起一份。

依赖变更

- 内置 Nuwax Harness：适配器 `@nuwax-ai/nuwax-harness-acp-ts` 1.2.81 → 1.2.82，引擎 `@nuwax-ai/nuwax-harness`
  0.18.95 → 0.18.96；`agent-kit` 的 peer 依赖同步对齐到 1.2.82。上游变更未在本仓逐项复测。

本版包含 0.17.9 beta 的全部内容：MCP 模板展开及其加固修复、Windows 安装包构建修复、内置 nuwaxcode 1.17.17，
详见 `prerelease-v0.17.9`。

验证

- Electron 全量测试 1,480 项通过、18 项跳过；构建脚本测试 37 项通过；agent-kit 84 项测试通过；MCP 测试文件
  按随机顺序运行 3 次均通过。新增回归用例覆盖上述会话顺序场景（旧规则下失败）。
- 开发环境实测（claude-code 引擎，由模型真实调用工具）：
  - 会话 A（不带 `AGENT_ID`）调用会话身份服务、chrome-devtools（经 bridge）与远程模板服务，均成功；
  - 随后会话 B（带 `AGENT_ID`）到来：bridge 未重启，会话 A 使用的 bridge 地址保持不变；
  - 在同一个会话 A 中再次调用上述三个工具均成功，身份服务仍是原进程并返回 A 自己的身份；
    会话 B 拿到的是它自己的身份。
- Nuwax Harness 引擎（适配器 1.2.82、引擎 0.18.96）真实会话的创建与提示词执行成功。
- 主进程 TypeScript 检查、导入边界检查、主进程生产构建、`prepare:harness` 与
  `pnpm install --frozen-lockfile` 通过；引擎 0.18.96 各平台安装包均可下载。

已知限制

- stdio 类 MCP 的 `args` 会被 `@nuwax-ai/mcp-proxy-ts` 原样写入代理日志（`~/.nuwaclaw/logs/mcp-proxy/`），
  模板展开后也是如此（展开前写的是占位符）；`env` 与远程 MCP 的 `headers` 不会被记录。需要放密钥时请配置在
  `env` 中。此项需在代理包内修复。
- 手动修改某个 persistent 服务的配置仍会重启 bridge，已有会话里走 bridge 的 MCP 会断开。这是正式版即有的
  行为，本版未改动。

此版本进入 beta 更新通道；默认 stable 通道保持现有版本。
