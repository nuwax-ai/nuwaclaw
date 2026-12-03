NuwaClaw 0.17.2 (Prerelease / Beta)

内置 Nuwax Harness 升级到当前最新版本：适配器 `@nuwax-ai/nuwax-harness-acp-ts` 1.2.60 → 1.2.69，引擎
`@nuwax-ai/nuwax-harness` 0.18.72 → 0.18.83。组合与商业版 v3.3.0-beta.30 的随包版本一致。本版只更新依赖与
lockfile，客户端集成代码无改动。

引擎与适配器变更
（以下摘自上游发布说明，未在本仓逐项复测）

- 内网外联收口：使用自定义网关时，即使这台机器上留有旧的 ChatGPT（企业）登录态，启动阶段也不再连接
  `chatgpt.com` / `auth.openai.com`。此前会在 ACP 初始化阶段反复连接，并在握手失败后重启服务端进程。
- 模型请求的重定向默认只允许同源跳转，达到上限后停止重试；模型列表请求不再跟随重定向。此前网关返回
  307 时，带 API key 的请求体会被发往重定向指向的任意地址。
- OpenAI Chat 协议下，所有 system 指令合并为唯一一条领先消息。此前基础指令与会话人设是两条独立内容，
  部分自建部署的 chat template 要求 system 必须在第一条，否则整轮请求被 400 拒绝。Anthropic 协议不受
  影响。副作用：对话中途插入的 system 会被提到最前，该轮的缓存前缀失效。
- 网关返回的错误信息开头带 UTF-8 BOM 时，不再整段回显（可能包含网关回显的请求），只显示错误说明。
- 输出长度上限（`max_output_tokens`）最低为 32，避免部分网关硬拒，导致小上限模型表现为不可用。
- Default 模式下不再向模型提供「向用户提问」工具，该工具仅在 Plan 模式可用。
- Windows 上调试用的请求抓包目录改为仅当前用户可读。

本版包含 0.17.1 beta 的全部内容：设备注册上报客户端版本，详见 `prerelease-v0.17.1`；以及 0.17.0 的
Nuwax Harness 接入等，详见 `prerelease-v0.17.0`。

验证：agent-kit 84 项测试通过；Electron 全量测试 1,438 项通过、18 项跳过；主进程 TypeScript 检查、导入边界
检查、生产构建与 `prepare:harness`（适配器 1.2.69、引擎 0.18.83）通过；引擎二进制 SHA256 校验通过；五个
平台的引擎安装包均可下载。开发环境 ACP 冒烟（占位密钥 + 回环不可达网关地址，不发送 prompt）：
`initialize` 与 `session/new` 在 chat 与 anthropic 两种路由下均成功，模型与 provider 按环境变量传入引擎。

此版本进入 beta 更新通道；默认 stable 通道保持现有版本。
