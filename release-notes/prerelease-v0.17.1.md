NuwaClaw 0.17.1 (Prerelease / Beta)

社区版设备注册时上报当前运行的 NuwaClaw 版本，供服务端识别与兼容判断。

注册上报

- `POST /api/sandbox/config/reg` 随现有设备配置上报 `sandboxConfigValue.version`；首次登录、配置同步与
  重注册共用同一处版本读取。
- 上报值为去掉 `v` 前缀的完整版本字符串；版本 IPC 不可用时注册照常继续。
- 服务端从 `data.configValue.version` 读取最近上报的版本，兼容门槛只比较 `X.Y.Z` 三段数字。真实联调仍需
  核对注册响应字段。

本版包含 0.17.0 beta 的全部内容：内置 Codex 引擎替换为 Nuwax Harness、本地电脑服务新增 `GET /version`、
macOS x64 改为 Intel runner 原生构建，以及 Windows 内置 Node 解压修复，详见 `prerelease-v0.17.0`。

验证：29 项定向测试通过，覆盖实际请求体、登录、重注册、配置同步及版本读取异常；Electron 全量测试
1,438 项通过、18 项跳过。

此版本进入 beta 更新通道；默认 stable 通道保持现有版本。
