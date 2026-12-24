/**
 * 单元测试: MCP Proxy Manager
 *
 * 测试 MCP Proxy 配置管理和 binary 验证
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as path from "path";

// 使用真实适配器执行配置改写，Vite 转换使文件操作受本测试的 fs mock 约束。
// 打包资源的原生 require 路径由 mcpHostAdapter.test.ts 单独验证。
vi.mock("./mcpHostAdapter", async () => {
  const host = await import("@nuwax-ai/mcp-proxy-ts/host");
  return { loadHostAdapter: () => host };
});

// Mock electron
vi.mock("electron", () => ({
  app: {
    getPath: vi.fn((name: string) => {
      if (name === "home") return "/mock/home";
      return "/mock/appdata";
    }),
    getAppPath: vi.fn(() => "/mock/app"),
    isPackaged: false,
  },
}));

// Mock electron-log
vi.mock("electron-log", () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

// Mock fs（含 node:fs，供 @nuwax-ai/mcp-proxy-ts Host Adapter 使用）
const mockExistsSync = vi.fn(() => true);
const mockMkdirSync = vi.fn();
const mockMkdtempSync = vi.fn((prefix: string) => prefix + "fixture");
const mockRmSync = vi.fn();
const mockWriteFileSync = vi.fn();
const mockWatchFile = vi.fn();
const mockUnwatchFile = vi.fn();
const fsMock = {
  existsSync: (...args: unknown[]) => mockExistsSync(...args),
  mkdirSync: (...args: unknown[]) => mockMkdirSync(...args),
  mkdtempSync: mockMkdtempSync,
  rmSync: mockRmSync,
  writeFileSync: (...args: unknown[]) => mockWriteFileSync(...args),
  watchFile: (...args: unknown[]) => mockWatchFile(...args),
  unwatchFile: (...args: unknown[]) => mockUnwatchFile(...args),
  default: {
    existsSync: (...args: unknown[]) => mockExistsSync(...args),
    mkdirSync: (...args: unknown[]) => mockMkdirSync(...args),
    mkdtempSync: mockMkdtempSync,
    rmSync: mockRmSync,
    writeFileSync: (...args: unknown[]) => mockWriteFileSync(...args),
    watchFile: (...args: unknown[]) => mockWatchFile(...args),
    unwatchFile: (...args: unknown[]) => mockUnwatchFile(...args),
  },
};
vi.mock("fs", () => fsMock);
vi.mock("node:fs", () => fsMock);
// Mock os
vi.mock("os", () => ({
  tmpdir: vi.fn(() => "/mock/tmp"),
  homedir: vi.fn(() => "/mock/home"),
}));

// Mock crypto（Host Adapter 使用 default import createHash）
vi.mock("crypto", () => {
  const createHash = vi.fn(() => ({
    update: vi.fn().mockReturnThis(),
    digest: vi.fn(() => "abcdef1234567890abcdef1234567890"),
  }));
  return {
    randomUUID: vi.fn(() => "mock-uuid-12345"),
    createHash,
    default: {
      randomUUID: vi.fn(() => "mock-uuid-12345"),
      createHash,
    },
  };
});
vi.mock("node:crypto", () => {
  const createHash = vi.fn(() => ({
    update: vi.fn().mockReturnThis(),
    digest: vi.fn(() => "abcdef1234567890abcdef1234567890"),
  }));
  return {
    randomUUID: vi.fn(() => "mock-uuid-12345"),
    createHash,
    default: {
      randomUUID: vi.fn(() => "mock-uuid-12345"),
      createHash,
    },
  };
});

// Mock dependencies（含 getUvBinPath、getNodeBinPath、getNodeBinPathWithFallback，供 mcp 内 getUvBinDir 等使用）
vi.mock("../system/dependencies", () => ({
  getAppEnv: vi.fn(() => ({
    PATH: "/mock/path",
    NODE_PATH: "/mock/node_path",
    HOME: "/mock/home",
    USER: "mockuser",
    USERNAME: "mockuser",
    LANG: "en_US.UTF-8",
    TZ: "",
    UV_TOOL_DIR: "/mock/uv_tool",
    UV_CACHE_DIR: "/mock/uv_cache",
    UV_INDEX_URL: "",
  })),
  getUvBinPath: vi.fn(() => "/mock/uv/bin/uv"),
  getNodeBinPath: vi.fn(() => "/mock/resources/node/darwin-arm64/bin/node"),
  getNodeBinPathWithFallback: vi.fn(
    () => "/mock/resources/node/darwin-arm64/bin/node",
  ),
}));

vi.mock("./packageLocator", () => ({
  getAppPaths: vi.fn(() => ({
    nodeModules: "/mock/home/.nuwaclaw/node_modules",
  })),
  getBundledMcpProxyDir: vi.fn(() => "/mock/resources/mcp-proxy-ts"),
  isInstalledLocally: vi.fn(() => true),
}));

vi.mock("../utils/spawnNoWindow", () => ({
  resolveNpmPackageEntry: vi.fn(
    () => "/mock/home/.nuwaclaw/node_modules/mcp-proxy-ts/dist/index.js",
  ),
}));

// Mock persistentMcpBridge (避免加载 MCP SDK)
vi.mock("./persistentMcpBridge", () => ({
  persistentMcpBridge: {
    start: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue(undefined),
    isRunning: vi.fn(() => false),
    getBridgeUrl: vi.fn(() => null),
    isServerHealthy: vi.fn(() => false),
  },
}));

beforeEach(() => {
  vi.doMock("../utils/spawnNoWindow", () => ({
    resolveNpmPackageEntry: vi.fn(
      () => "/mock/home/.nuwaclaw/node_modules/mcp-proxy-ts/dist/index.js",
    ),
  }));
  vi.doMock("./packageLocator", () => ({
    getAppPaths: vi.fn(() => ({
      nodeModules: "/mock/home/.nuwaclaw/node_modules",
    })),
    getBundledMcpProxyDir: vi.fn(() => "/mock/resources/mcp-proxy-ts"),
    isInstalledLocally: vi.fn(() => true),
  }));
  vi.resetModules();
  mockExistsSync.mockReset().mockReturnValue(true);
});

/**
 * 创建当前用例独享的默认 bridge mock。
 * 用 vi.doMock 注册的 mock 会一直保留到后续用例；共用同一个 vi.fn 会让调用记录跨用例累积，
 * 因此需要断言 start 调用参数的用例应使用自己创建的实例。
 */
function createBridgeMock(overrides: Record<string, unknown> = {}) {
  return {
    start: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue(undefined),
    isRunning: vi.fn(() => false),
    getBridgeUrl: vi.fn(() => null),
    isServerHealthy: vi.fn(() => false),
    ...overrides,
  };
}

/**
 * 还原为默认 bridge mock。
 * 这里不能用 vi.doUnmock：它会覆盖文件级的 vi.mock，让后续没有自行 doMock 的用例拿到真实模块。
 */
function restoreDefaultBridgeMock() {
  vi.doMock("./persistentMcpBridge", () => ({
    persistentMcpBridge: createBridgeMock(),
  }));
}

describe("McpProxyManager", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // 恢复 persistentMcpBridge 到默认 mock（防止 vi.doMock 跨测试泄漏）
    vi.doMock("./persistentMcpBridge", () => ({
      persistentMcpBridge: {
        start: vi.fn().mockResolvedValue(undefined),
        stop: vi.fn().mockResolvedValue(undefined),
        isRunning: vi.fn(() => false),
        getBridgeUrl: vi.fn(() => null),
        isServerHealthy: vi.fn(() => false),
      },
    }));
    // 恢复 packageLocator 到默认 mock（防止 vi.doMock 跨测试泄漏）
    vi.doMock("./packageLocator", () => ({
      getAppPaths: vi.fn(() => ({
        nodeModules: "/mock/home/.nuwaclaw/node_modules",
      })),
      getBundledMcpProxyDir: vi.fn(() => "/mock/resources/mcp-proxy-ts"),
      isInstalledLocally: vi.fn(() => true),
    }));
    vi.resetModules();

    // 重置 mock
    mockExistsSync.mockReturnValue(true);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe("配置管理", () => {
    it("setConfig 和 getConfig 应该正确工作", async () => {
      const { mcpProxyManager } = await import("./mcp");

      const newConfig = {
        mcpServers: {
          "test-server": {
            command: "npx",
            args: ["-y", "test-mcp"],
          },
        },
      };

      mcpProxyManager.setConfig(newConfig);
      const config = mcpProxyManager.getConfig();

      expect(config.mcpServers["test-server"]).toBeDefined();
      expect(config.mcpServers["test-server"].command).toBe("npx");
    });

    it("addServer 和 removeServer 应该正确工作", async () => {
      const { mcpProxyManager } = await import("./mcp");

      mcpProxyManager.addServer("new-server", {
        command: "node",
        args: ["server.js"],
      });

      let config = mcpProxyManager.getConfig();
      expect(config.mcpServers["new-server"]).toBeDefined();

      mcpProxyManager.removeServer("new-server");
      config = mcpProxyManager.getConfig();
      expect(config.mcpServers["new-server"]).toBeUndefined();
    });
  });

  describe("getStatus", () => {
    it("start() 后应该返回 running=true 和 server 数量", async () => {
      const { mcpProxyManager } = await import("./mcp");

      await mcpProxyManager.start();
      const status = mcpProxyManager.getStatus();
      expect(status.running).toBe(true);
      expect(status.serverCount).toBeGreaterThan(0);
    });

    it("未调用 start() 时应该返回 running=false", async () => {
      const { mcpProxyManager } = await import("./mcp");

      const status = mcpProxyManager.getStatus();
      expect(status.running).toBe(false);
    });

    it("binary 不存在时应该返回 running=false", async () => {
      vi.doMock("../utils/spawnNoWindow", () => ({
        resolveNpmPackageEntry: vi.fn(() => null),
      }));
      vi.resetModules();

      const { mcpProxyManager } = await import("./mcp");
      const status = mcpProxyManager.getStatus();
      expect(status.running).toBe(false);

      // Restore original mock
      vi.doMock("../utils/spawnNoWindow", () => ({
        resolveNpmPackageEntry: vi.fn(
          () => "/mock/home/.nuwaclaw/node_modules/mcp-proxy-ts/dist/index.js",
        ),
      }));
    });
  });

  describe("getAgentMcpConfig", () => {
    it("临时 server 应该返回 proxy 聚合配置", async () => {
      const { mcpProxyManager } = await import("./mcp");

      // 设置只有临时 server 的配置
      mcpProxyManager.setConfig({
        mcpServers: {
          "test-server": {
            command: "npx",
            args: ["-y", "test-mcp"],
          },
        },
      });

      // start() 填充缓存路径
      await mcpProxyManager.start();
      const mcpConfig = mcpProxyManager.getAgentMcpConfig();

      expect(mcpConfig).toBeDefined();
      // 拆分模式：每个服务独立入口
      expect(mcpConfig?.["test-server"]).toBeDefined();
      // 使用 --config-file 避免 Windows 命令行长度限制
      expect(mcpConfig?.["test-server"].args).toContain("--config-file");
      // 新方案：使用内置 Node.js 24，不再使用 process.execPath + ELECTRON_RUN_AS_NODE
      expect(mcpConfig?.["test-server"].command).toBe(
        "/mock/resources/node/darwin-arm64/bin/node",
      );
      expect(
        mcpConfig?.["test-server"].env?.ELECTRON_RUN_AS_NODE,
      ).toBeUndefined();
    });

    it("mcp-proxy env 只包含增量覆盖项（基础环境由 ACP 引擎继承）", async () => {
      const { mcpProxyManager } = await import("./mcp");

      // 设置临时 server 配置
      mcpProxyManager.setConfig({
        mcpServers: {
          "test-server": {
            command: "npx",
            args: ["-y", "test-mcp"],
          },
        },
      });

      await mcpProxyManager.start();
      const mcpConfig = mcpProxyManager.getAgentMcpConfig();

      expect(mcpConfig).toBeDefined();
      // 拆分模式：每个服务独立入口
      expect(mcpConfig?.["test-server"]).toBeDefined();

      // env 字段现在只包含增量覆盖项，基础环境由 ACP 引擎进程继承
      // 参考: acpClient.ts 的 env = { ...getAppEnv(), ... } + Object.assign(env, config.env)
      const proxyEnv = mcpConfig?.["test-server"].env;
      expect(proxyEnv).toBeDefined();
      // 每个服务有独立的日志文件，无 projectId 时使用 "shared" 作为默认标识
      // 日志路径格式: mcp-proxy/shared/{serverName}.log
      expect(proxyEnv?.MCP_PROXY_LOG_FILE).toBeDefined();
      expect(proxyEnv?.MCP_PROXY_LOG_FILE).toContain("mcp-proxy/shared");
      expect(proxyEnv?.MCP_PROXY_LOG_FILE).toContain("test-server.log");
    });

    it("传入 projectId 时日志文件名应包含项目标识", async () => {
      const { mcpProxyManager } = await import("./mcp");

      // 手动设置配置
      mcpProxyManager.setConfig({
        mcpServers: {
          "fetch-server": {
            command: "uvx",
            args: ["mcp-server-fetch"],
          },
        },
      });

      await mcpProxyManager.start();

      // 测试带 projectId 的调用
      const mcpConfig = mcpProxyManager.getAgentMcpConfig("my-project-123");
      expect(mcpConfig).toBeDefined();
      expect(mcpConfig?.["fetch-server"]).toBeDefined();

      const proxyEnv = mcpConfig?.["fetch-server"].env;
      expect(proxyEnv?.MCP_PROXY_LOG_FILE).toBeDefined();
      // 日志路径格式: mcp-proxy/{projectId}/{serverName}.log
      expect(proxyEnv?.MCP_PROXY_LOG_FILE).toContain(
        "mcp-proxy/my-project-123",
      );
      expect(proxyEnv?.MCP_PROXY_LOG_FILE).toContain("fetch-server.log");

      // 测试 projectId 包含特殊字符时会被安全化
      const mcpConfig2 = mcpProxyManager.getAgentMcpConfig(
        "project/with:special@chars",
      );
      const proxyEnv2 = mcpConfig2?.["fetch-server"].env;
      expect(proxyEnv2?.MCP_PROXY_LOG_FILE).toContain(
        "mcp-proxy/project_with_special_chars",
      );
      expect(proxyEnv2?.MCP_PROXY_LOG_FILE).toContain("fetch-server.log");
    });

    it("默认配置只有 persistent server，bridge 未运行时应降级到 stdio 配置", async () => {
      const { mcpProxyManager } = await import("./mcp");

      // start() 填充缓存路径（默认配置包含 chrome-devtools persistent）
      await mcpProxyManager.start();
      const mcpConfig = mcpProxyManager.getAgentMcpConfig();

      // PersistentMcpBridge 未运行（mock isRunning=false），persistent server 降级到 stdio 配置
      expect(mcpConfig).toBeDefined();
      // 拆分模式：每个服务独立入口
      const serverNames = Object.keys(mcpConfig || {});
      expect(serverNames.length).toBeGreaterThan(0);
      // 每个服务都使用 --config-file
      for (const name of serverNames) {
        expect(mcpConfig?.[name].args).toContain("--config-file");
      }
    });

    it("persistent server 在 bridge 运行时应该返回包含 url 的 proxy 配置", async () => {
      vi.doMock("./persistentMcpBridge", () => ({
        persistentMcpBridge: {
          start: vi.fn().mockResolvedValue(undefined),
          stop: vi.fn().mockResolvedValue(undefined),
          isRunning: vi.fn(() => true),
          getBridgeUrl: vi.fn(
            () => "http://127.0.0.1:12345/mcp/chrome-devtools",
          ),
          isServerHealthy: vi.fn(() => true),
        },
      }));
      vi.resetModules();

      const { mcpProxyManager } = await import("./mcp");

      // 手动设置 persistent server 配置
      mcpProxyManager.setConfig({
        mcpServers: {
          "chrome-devtools": {
            command: "chrome-devtools-mcp",
            args: [],
            persistent: true,
          },
        },
      });

      await mcpProxyManager.start();
      const mcpConfig = mcpProxyManager.getAgentMcpConfig();

      // bridge 运行中 → proxy 配置中应包含 persistent server 的 url
      expect(mcpConfig).toBeDefined();
      // 拆分模式：每个服务独立入口，key 为服务名
      expect(mcpConfig?.["chrome-devtools"]).toBeDefined();
      // 使用 --config-file 避免 Windows 命令行长度限制
      expect(mcpConfig?.["chrome-devtools"].args).toContain("--config-file");

      // 验证临时配置文件路径格式正确（拆分模式：包含服务名 chrome-devtools）
      const configIdx =
        mcpConfig!["chrome-devtools"].args.indexOf("--config-file");
      const configFilePath = mcpConfig!["chrome-devtools"].args[configIdx + 1];
      expect(configFilePath).toContain("mcp-config-chrome-devtools-");
      expect(configFilePath).toContain(".json");
      // 验证 writeFileSync 被调用以写入配置
      expect(mockWriteFileSync).toHaveBeenCalled();
    });

    it("混合临时和持久化 server 应该聚合到同一个 proxy", async () => {
      vi.doMock("./persistentMcpBridge", () => ({
        persistentMcpBridge: {
          start: vi.fn().mockResolvedValue(undefined),
          stop: vi.fn().mockResolvedValue(undefined),
          isRunning: vi.fn(() => true),
          getBridgeUrl: vi.fn(
            (name: string) => `http://127.0.0.1:12345/mcp/${name}`,
          ),
          isServerHealthy: vi.fn(() => true),
        },
      }));
      vi.resetModules();

      const { mcpProxyManager } = await import("./mcp");

      mcpProxyManager.setConfig({
        mcpServers: {
          "chrome-devtools": {
            command: "chrome-devtools-mcp",
            args: [],
            persistent: true,
          },
          "test-server": {
            command: "npx",
            args: ["-y", "test-mcp"],
          },
        },
      });

      await mcpProxyManager.start();
      const mcpConfig = mcpProxyManager.getAgentMcpConfig();

      // 拆分模式：每个服务独立入口
      expect(mcpConfig).toBeDefined();
      const serverNames = Object.keys(mcpConfig!);
      expect(serverNames.length).toBe(2); // chrome-devtools + test-server

      // 每个服务都使用 --config-file
      for (const name of serverNames) {
        expect(mcpConfig![name].args).toContain("--config-file");
      }

      // 验证 writeFileSync 被调用（每个服务一个配置文件）
      expect(mockWriteFileSync).toHaveBeenCalled();
      expect(mockWriteFileSync.mock.calls.length).toBe(2);

      // 验证配置内容：bridge 运行中，每个服务的配置包含 bridge URL
      for (const call of mockWriteFileSync.mock.calls) {
        const configJson = JSON.parse(call[1] as string);
        const serverName = Object.keys(configJson.mcpServers)[0];
        if (serverName === "test-server") {
          expect(configJson.mcpServers["test-server"].url).toBe(
            "http://127.0.0.1:12345/mcp/test-server",
          );
        } else if (serverName === "chrome-devtools") {
          expect(configJson.mcpServers["chrome-devtools"].url).toBe(
            "http://127.0.0.1:12345/mcp/chrome-devtools",
          );
        }
      }
    });

    it("没有配置服务器时应该返回 null", async () => {
      const { mcpProxyManager } = await import("./mcp");

      // 清空配置
      mcpProxyManager.setConfig({ mcpServers: {} });

      const mcpConfig = mcpProxyManager.getAgentMcpConfig();
      expect(mcpConfig).toBeNull();
    });

    it("proxy script 不存在时应该 fallback 到直接 stdio 配置（临时 server）", async () => {
      vi.doMock("../utils/spawnNoWindow", () => ({
        resolveNpmPackageEntry: vi.fn(() => null),
      }));
      vi.resetModules();

      const { mcpProxyManager } = await import("./mcp");

      // 设置临时 server 以测试 fallback
      mcpProxyManager.setConfig({
        mcpServers: {
          "test-server": {
            command: "npx",
            args: ["-y", "test-mcp"],
          },
        },
      });

      const mcpConfig = mcpProxyManager.getAgentMcpConfig();

      expect(mcpConfig).toBeDefined();
      // fallback: 不应有 proxy key，而是直接有各 server
      expect(mcpConfig?.["mcp-proxy"]).toBeUndefined();
      expect(mcpConfig?.["test-server"]).toBeDefined();

      // Restore original mock
      vi.doMock("../utils/spawnNoWindow", () => ({
        resolveNpmPackageEntry: vi.fn(
          () => "/mock/home/.nuwaclaw/node_modules/mcp-proxy-ts/dist/index.js",
        ),
      }));
    });
  });

  describe("cleanup", () => {
    it("cleanup 应该安全执行（async）", async () => {
      const { mcpProxyManager } = await import("./mcp");

      await expect(mcpProxyManager.cleanup()).resolves.not.toThrow();
    });
  });

  describe("stop", () => {
    it("stop 应该返回成功（no-op）", async () => {
      const { mcpProxyManager } = await import("./mcp");

      const result = await mcpProxyManager.stop();
      expect(result.success).toBe(true);
    });
  });

  describe("start - 验证 binary 可用性", () => {
    it("@nuwax-ai/mcp-proxy-ts 已安装时应该返回成功", async () => {
      const { mcpProxyManager } = await import("./mcp");
      const result = await mcpProxyManager.start();
      expect(result.success).toBe(true);
    });

    it("@nuwax-ai/mcp-proxy-ts 未安装时应该返回错误", async () => {
      vi.doMock("./packageLocator", () => ({
        getAppPaths: vi.fn(() => ({
          nodeModules: "/mock/home/.nuwaclaw/node_modules",
        })),
        getBundledMcpProxyDir: vi.fn(() => null),
        isInstalledLocally: vi.fn(() => false),
      }));
      vi.doMock("../utils/spawnNoWindow", () => ({
        resolveNpmPackageEntry: vi.fn(() => null),
      }));
      // fs.existsSync 对包目录返回 false
      mockExistsSync.mockReturnValue(false);

      vi.resetModules();

      const { mcpProxyManager } = await import("./mcp");
      const result = await mcpProxyManager.start();

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/未安装|Claw\.MCP\.notInstalled/);
    });
  });

  describe("restart", () => {
    it("restart 应该调用 start", async () => {
      const { mcpProxyManager } = await import("./mcp");

      const startSpy = vi.spyOn(mcpProxyManager, "start");

      await mcpProxyManager.restart();

      expect(startSpy).toHaveBeenCalled();
    });
  });
});

describe("extractRealMcpServers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
  });

  it("应该从桥接条目中提取真实 MCP 服务", async () => {
    const { extractRealMcpServers } = await import("./mcp");

    const command = "mcp-proxy";
    const args = [
      "convert",
      "--config",
      JSON.stringify({
        mcpServers: {
          "test-server": {
            command: "uvx",
            args: ["mcp-server-fetch"],
          },
        },
      }),
    ];

    const result = extractRealMcpServers(command, args);

    expect(result).toBeDefined();
    expect(result?.["test-server"]).toBeDefined();
    // uvx 应该被解析为 uv tool run
    expect(result?.["test-server"].command).toContain("uv");
    expect(result?.["test-server"].args).toContain("tool");
    expect(result?.["test-server"].args).toContain("run");
  });

  it("应该处理多个 MCP 服务", async () => {
    const { extractRealMcpServers } = await import("./mcp");

    const command = "mcp-proxy";
    const args = [
      "convert",
      "--config",
      JSON.stringify({
        mcpServers: {
          fetch: {
            command: "uvx",
            args: ["mcp-server-fetch"],
          },
          time: {
            command: "npx",
            args: ["-y", "mcp-server-time"],
          },
        },
      }),
    ];

    const result = extractRealMcpServers(command, args);

    expect(result).toBeDefined();
    expect(Object.keys(result!)).toHaveLength(2);
    expect(result?.["fetch"]).toBeDefined();
    expect(result?.["time"]).toBeDefined();
  });

  it("应该合并外部 env 和内部 env", async () => {
    const { extractRealMcpServers } = await import("./mcp");

    const command = "mcp-proxy";
    const args = [
      "convert",
      "--config",
      JSON.stringify({
        mcpServers: {
          "test-server": {
            command: "npx",
            args: ["-y", "test-mcp"],
            env: { INNER_VAR: "inner_value" },
          },
        },
      }),
    ];
    const externalEnv = { OUTER_VAR: "outer_value" };

    const result = extractRealMcpServers(command, args, externalEnv);

    expect(result).toBeDefined();
    expect(result?.["test-server"].env?.OUTER_VAR).toBe("outer_value");
    expect(result?.["test-server"].env?.INNER_VAR).toBe("inner_value");
  });

  it("非桥接条目应该返回 null", async () => {
    const { extractRealMcpServers } = await import("./mcp");

    const command = "npx";
    const args = ["-y", "mcp-server-fetch"];

    const result = extractRealMcpServers(command, args);

    expect(result).toBeNull();
  });

  it("没有 --config 参数时应该返回 null", async () => {
    const { extractRealMcpServers } = await import("./mcp");

    const command = "mcp-proxy";
    const args = ["convert", "http://localhost:8080"];

    const result = extractRealMcpServers(command, args);

    expect(result).toBeNull();
  });

  it("--config JSON 解析失败时应该返回 null", async () => {
    const { extractRealMcpServers } = await import("./mcp");

    const command = "mcp-proxy";
    const args = ["convert", "--config", "invalid-json"];

    const result = extractRealMcpServers(command, args);

    expect(result).toBeNull();
  });

  it("--config JSON 中没有 mcpServers 时应该返回 null", async () => {
    const { extractRealMcpServers } = await import("./mcp");

    const command = "mcp-proxy";
    const args = ["convert", "--config", JSON.stringify({ otherKey: "value" })];

    const result = extractRealMcpServers(command, args);

    expect(result).toBeNull();
  });

  it("空的 mcpServers 应该返回 null", async () => {
    const { extractRealMcpServers } = await import("./mcp");

    const command = "mcp-proxy";
    const args = ["convert", "--config", JSON.stringify({ mcpServers: {} })];

    const result = extractRealMcpServers(command, args);

    expect(result).toBeNull();
  });

  it("应该跳过没有 command 的服务条目", async () => {
    const { extractRealMcpServers } = await import("./mcp");

    const command = "mcp-proxy";
    const args = [
      "convert",
      "--config",
      JSON.stringify({
        mcpServers: {
          "valid-server": {
            command: "npx",
            args: ["-y", "test"],
          },
          "invalid-server": {
            args: ["-y", "test"],
            // 缺少 command
          },
        },
      }),
    ];

    const result = extractRealMcpServers(command, args);

    expect(result).toBeDefined();
    expect(result?.["valid-server"]).toBeDefined();
    expect(result?.["invalid-server"]).toBeUndefined();
  });

  it("应该处理自定义 uvBinDir 参数", async () => {
    const { extractRealMcpServers } = await import("./mcp");

    const command = "mcp-proxy";
    const args = [
      "convert",
      "--config",
      JSON.stringify({
        mcpServers: {
          "test-server": {
            command: "uvx",
            args: ["mcp-server-fetch"],
          },
        },
      }),
    ];
    const customUvBinDir = "/custom/uv/bin";

    const result = extractRealMcpServers(
      command,
      args,
      undefined,
      customUvBinDir,
    );

    expect(result).toBeDefined();
    // 由于 mock fs.existsSync 返回 false，uvx 不会被解析
    // 但函数应该正确接收并使用自定义路径参数
  });

  it("mcp-proxy 使用 basename 匹配也应该工作", async () => {
    const { extractRealMcpServers } = await import("./mcp");

    const command = "/some/path/to/mcp-proxy";
    const args = [
      "convert",
      "--config",
      JSON.stringify({
        mcpServers: {
          "test-server": {
            command: "npx",
            args: ["-y", "test-mcp"],
          },
        },
      }),
    ];

    const result = extractRealMcpServers(command, args);

    expect(result).toBeDefined();
    expect(result?.["test-server"]).toBeDefined();
  });
});

// ========== 新增测试: MCP 首次提示词就绪 + 退出清理 ==========

describe("McpProxyManager - getAllStdioServers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.doMock("./persistentMcpBridge", () => ({
      persistentMcpBridge: {
        start: vi.fn().mockResolvedValue(undefined),
        stop: vi.fn().mockResolvedValue(undefined),
        isRunning: vi.fn(() => false),
        getBridgeUrl: vi.fn(() => null),
        isServerHealthy: vi.fn(() => false),
      },
    }));
    vi.doMock("../utils/spawnNoWindow", () => ({
      resolveNpmPackageEntry: vi.fn(
        () => "/mock/home/.nuwaclaw/node_modules/mcp-proxy-ts/dist/index.js",
      ),
    }));
    vi.resetModules();
    mockExistsSync.mockReturnValue(true);
  });

  it("应该返回所有 stdio 类型 server（包括 persistent 和临时）", async () => {
    const { mcpProxyManager } = await import("./mcp");

    mcpProxyManager.setConfig({
      mcpServers: {
        "persistent-server": {
          command: "npx",
          args: ["-y", "persistent-mcp"],
          persistent: true,
        },
        "temp-server": {
          command: "npx",
          args: ["-y", "temp-mcp"],
        },
      },
    });

    const allStdio = mcpProxyManager.getAllStdioServers();
    expect(Object.keys(allStdio)).toHaveLength(2);
    expect(allStdio["persistent-server"]).toBeDefined();
    expect(allStdio["temp-server"]).toBeDefined();
  });

  it("应该排除远程类型 server", async () => {
    const { mcpProxyManager } = await import("./mcp");

    mcpProxyManager.setConfig({
      mcpServers: {
        "stdio-server": {
          command: "npx",
          args: ["-y", "stdio-mcp"],
        },
        "remote-server": {
          url: "http://example.com/mcp",
        },
      },
    });

    const allStdio = mcpProxyManager.getAllStdioServers();
    expect(Object.keys(allStdio)).toHaveLength(1);
    expect(allStdio["stdio-server"]).toBeDefined();
    expect(allStdio["remote-server"]).toBeUndefined();
  });

  it("空配置应该返回空对象", async () => {
    const { mcpProxyManager } = await import("./mcp");

    mcpProxyManager.setConfig({ mcpServers: {} });

    const allStdio = mcpProxyManager.getAllStdioServers();
    expect(Object.keys(allStdio)).toHaveLength(0);
  });
});

describe("McpProxyManager - bridge URL 优先策略", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.doMock("./persistentMcpBridge", () => ({
      persistentMcpBridge: {
        start: vi.fn().mockResolvedValue(undefined),
        stop: vi.fn().mockResolvedValue(undefined),
        isRunning: vi.fn(() => false),
        getBridgeUrl: vi.fn(() => null),
        isServerHealthy: vi.fn(() => false),
      },
    }));
    // 恢复 spawnNoWindow mock（防止前序测试 doMock 泄漏）
    vi.doMock("../utils/spawnNoWindow", () => ({
      resolveNpmPackageEntry: vi.fn(
        () => "/mock/home/.nuwaclaw/node_modules/mcp-proxy-ts/dist/index.js",
      ),
    }));
    vi.resetModules();
    mockExistsSync.mockReturnValue(true);
  });

  it("bridge 运行时所有 stdio server 应使用 bridge URL", async () => {
    vi.doMock("./persistentMcpBridge", () => ({
      persistentMcpBridge: {
        start: vi.fn().mockResolvedValue(undefined),
        stop: vi.fn().mockResolvedValue(undefined),
        isRunning: vi.fn(() => true),
        getBridgeUrl: vi.fn(
          (name: string) => `http://127.0.0.1:12345/mcp/${name}`,
        ),
        isServerHealthy: vi.fn(() => true),
      },
    }));
    vi.resetModules();

    const { mcpProxyManager } = await import("./mcp");

    mcpProxyManager.setConfig({
      mcpServers: {
        "server-a": { command: "npx", args: ["-y", "mcp-a"] },
        "server-b": { command: "npx", args: ["-y", "mcp-b"], persistent: true },
      },
    });

    await mcpProxyManager.start();
    const mcpConfig = mcpProxyManager.getAgentMcpConfig();

    expect(mcpConfig).toBeDefined();
    // 拆分模式：每个服务独立配置文件
    // 验证所有配置文件中的 server 都使用 bridge URL
    expect(mockWriteFileSync.mock.calls.length).toBe(2); // 2 个服务

    for (const call of mockWriteFileSync.mock.calls) {
      const configJson = JSON.parse(call[1] as string);
      const serverName = Object.keys(configJson.mcpServers)[0];
      expect(configJson.mcpServers[serverName].url).toBe(
        `http://127.0.0.1:12345/mcp/${serverName}`,
      );
    }
  });

  it("bridge 运行但某 server 未就绪时应降级到 stdio", async () => {
    vi.doMock("./persistentMcpBridge", () => ({
      persistentMcpBridge: {
        start: vi.fn().mockResolvedValue(undefined),
        stop: vi.fn().mockResolvedValue(undefined),
        isRunning: vi.fn(() => true),
        getBridgeUrl: vi.fn((name: string) => {
          // 只有 server-a 就绪
          if (name === "server-a") return "http://127.0.0.1:12345/mcp/server-a";
          return null; // server-b 未就绪
        }),
        isServerHealthy: vi.fn(() => false),
      },
    }));
    vi.resetModules();

    const { mcpProxyManager } = await import("./mcp");

    mcpProxyManager.setConfig({
      mcpServers: {
        "server-a": { command: "npx", args: ["-y", "mcp-a"] },
        "server-b": { command: "npx", args: ["-y", "mcp-b"] },
      },
    });

    await mcpProxyManager.start();
    const mcpConfig = mcpProxyManager.getAgentMcpConfig();

    expect(mcpConfig).toBeDefined();
    // 拆分模式：每个服务独立配置文件
    expect(mockWriteFileSync.mock.calls.length).toBe(2); // 2 个服务

    // 遍历所有配置文件验证
    for (const call of mockWriteFileSync.mock.calls) {
      const configJson = JSON.parse(call[1] as string);
      const serverName = Object.keys(configJson.mcpServers)[0];
      if (serverName === "server-a") {
        // server-a: bridge URL
        expect(configJson.mcpServers["server-a"].url).toBe(
          "http://127.0.0.1:12345/mcp/server-a",
        );
      } else if (serverName === "server-b") {
        // server-b: 降级到 stdio 配置
        expect(configJson.mcpServers["server-b"].command).toBeDefined();
        expect(configJson.mcpServers["server-b"].url).toBeUndefined();
      }
    }
  });

  it("bridge URL 应保留 allowTools/denyTools", async () => {
    vi.doMock("./persistentMcpBridge", () => ({
      persistentMcpBridge: {
        start: vi.fn().mockResolvedValue(undefined),
        stop: vi.fn().mockResolvedValue(undefined),
        isRunning: vi.fn(() => true),
        getBridgeUrl: vi.fn(
          (name: string) => `http://127.0.0.1:12345/mcp/${name}`,
        ),
        isServerHealthy: vi.fn(() => true),
      },
    }));
    vi.resetModules();

    const { mcpProxyManager } = await import("./mcp");

    mcpProxyManager.setConfig({
      mcpServers: {
        markdownify: {
          command: "uvx",
          args: ["markdownify-mcp-server"],
          allowTools: ["youtube-to-markdown", "pdf-to-markdown"],
        },
        fetch: {
          command: "uvx",
          args: ["mcp-server-fetch"],
          allowTools: ["fetch"],
          denyTools: ["fetch_html"],
        },
        "no-filter": {
          command: "npx",
          args: ["-y", "some-mcp"],
        },
      },
    });

    await mcpProxyManager.start();
    mcpProxyManager.getAgentMcpConfig();

    // 拆分模式：每个服务独立配置文件
    expect(mockWriteFileSync.mock.calls.length).toBe(3); // 3 个服务

    // 解析所有配置文件
    const configs: Record<string, any> = {};
    for (const call of mockWriteFileSync.mock.calls) {
      const configJson = JSON.parse(call[1] as string);
      const serverName = Object.keys(configJson.mcpServers)[0];
      configs[serverName] = configJson.mcpServers[serverName];
    }

    // allowTools 应保留在 bridge URL 条目中
    expect(configs["markdownify"].url).toBe(
      "http://127.0.0.1:12345/mcp/markdownify",
    );
    expect(configs["markdownify"].allowTools).toEqual([
      "youtube-to-markdown",
      "pdf-to-markdown",
    ]);

    // allowTools + denyTools 都应保留
    expect(configs["fetch"].url).toBe("http://127.0.0.1:12345/mcp/fetch");
    expect(configs["fetch"].allowTools).toEqual(["fetch"]);
    expect(configs["fetch"].denyTools).toEqual(["fetch_html"]);

    // 无 allowTools 的 server 不应有该字段
    expect(configs["no-filter"].url).toBe(
      "http://127.0.0.1:12345/mcp/no-filter",
    );
    expect(configs["no-filter"].allowTools).toBeUndefined();
    expect(configs["no-filter"].denyTools).toBeUndefined();
  });

  it("远程 server 应不受 bridge 影响直接透传", async () => {
    vi.doMock("./persistentMcpBridge", () => ({
      persistentMcpBridge: {
        start: vi.fn().mockResolvedValue(undefined),
        stop: vi.fn().mockResolvedValue(undefined),
        isRunning: vi.fn(() => true),
        getBridgeUrl: vi.fn(
          (name: string) => `http://127.0.0.1:12345/mcp/${name}`,
        ),
        isServerHealthy: vi.fn(() => true),
      },
    }));
    vi.resetModules();

    const { mcpProxyManager } = await import("./mcp");

    mcpProxyManager.setConfig({
      mcpServers: {
        "remote-server": {
          url: "https://external.example.com/mcp",
          transport: "sse" as const,
        },
        "stdio-server": { command: "npx", args: ["-y", "mcp-local"] },
      },
    });

    await mcpProxyManager.start();
    const mcpConfig = mcpProxyManager.getAgentMcpConfig();

    expect(mcpConfig).toBeDefined();
    // 拆分模式：每个服务独立配置文件
    expect(mockWriteFileSync.mock.calls.length).toBe(2); // 2 个服务

    // 解析所有配置文件
    const configs: Record<string, any> = {};
    for (const call of mockWriteFileSync.mock.calls) {
      const configJson = JSON.parse(call[1] as string);
      const serverName = Object.keys(configJson.mcpServers)[0];
      configs[serverName] = configJson.mcpServers[serverName];
    }

    // 远程 server 保持原始 URL
    expect(configs["remote-server"].url).toBe(
      "https://external.example.com/mcp",
    );
    // stdio server 使用 bridge URL
    expect(configs["stdio-server"].url).toBe(
      "http://127.0.0.1:12345/mcp/stdio-server",
    );
  });
});

describe("syncMcpConfigToProxyAndReload - bridge 重启", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.doMock("./persistentMcpBridge", () => ({
      persistentMcpBridge: {
        start: vi.fn().mockResolvedValue(undefined),
        stop: vi.fn().mockResolvedValue(undefined),
        isRunning: vi.fn(() => false),
        getBridgeUrl: vi.fn(() => null),
        isServerHealthy: vi.fn(() => false),
      },
    }));
    // Mock DB for syncMcpConfigToProxyAndReload
    vi.doMock("../../db", () => ({
      getDb: vi.fn(() => ({
        prepare: vi.fn(() => ({
          run: vi.fn(),
        })),
      })),
    }));
    vi.doMock("../utils/spawnNoWindow", () => ({
      resolveNpmPackageEntry: vi.fn(
        () => "/mock/home/.nuwaclaw/node_modules/mcp-proxy-ts/dist/index.js",
      ),
    }));
    vi.resetModules();
    mockExistsSync.mockReturnValue(true);
  });

  it("同步配置后应重启 PersistentMcpBridge", async () => {
    const { syncMcpConfigToProxyAndReload } = await import("./mcp");
    const { persistentMcpBridge } = await import("./persistentMcpBridge");

    await syncMcpConfigToProxyAndReload({
      "new-server": { command: "npx", args: ["-y", "new-mcp"] },
    });

    // bridge.start() 应该被调用（同步后重启）
    expect(persistentMcpBridge.start).toHaveBeenCalled();
  });

  it("同步空配置后应重启 bridge 为仅默认服务", async () => {
    const { syncMcpConfigToProxyAndReload, mcpProxyManager } =
      await import("./mcp");
    const { persistentMcpBridge } = await import("./persistentMcpBridge");

    await syncMcpConfigToProxyAndReload({});

    // 空配置触发重置为仅默认服务
    expect(persistentMcpBridge.start).toHaveBeenCalled();
    const startArg = (persistentMcpBridge.start as ReturnType<typeof vi.fn>)
      .mock.calls[0][0] as Record<string, unknown>;
    // bridge 只含 persistent 默认 server chrome-devtools；会话级 MCP 不进 bridge
    expect(Object.keys(startArg)).toContain("chrome-devtools");
    expect(Object.keys(startArg)).not.toContain("nuwax-openui");
    expect(Object.keys(startArg)).not.toContain("ask-question");
    expect(Object.keys(startArg).length).toBe(1);

    // ask-question/nuwax-openui 已移出默认配置，空配置（后端未下发）时 merged 仅含 chrome-devtools
    const mergedServers = mcpProxyManager.getConfig().mcpServers;
    expect(mergedServers["chrome-devtools"]).toBeDefined();
    expect(mergedServers["nuwax-openui"]).toBeUndefined();
    expect(mergedServers["ask-question"]).toBeUndefined();
  });

  it("后端下发 ask-question/nuwax-openui 后应进入 merged 启用", async () => {
    const { syncMcpConfigToProxyAndReload, mcpProxyManager } =
      await import("./mcp");

    await syncMcpConfigToProxyAndReload({
      "ask-question": {
        command: "npx",
        args: ["-y", "nuwax-ask-question-mcp@latest"],
      },
      "nuwax-openui": {
        command: "npx",
        args: ["-y", "@nuwax-ai/openui-mcp@latest"],
      },
    });

    // DEFAULT 的 chrome-devtools + 后端下发的两个，均进入 merged
    const mergedServers = mcpProxyManager.getConfig().mcpServers;
    expect(mergedServers["chrome-devtools"]).toBeDefined();
    expect(mergedServers["ask-question"]).toBeDefined();
    expect(mergedServers["nuwax-openui"]).toBeDefined();
  });

  it("bridge 重启失败不应阻断同步流程", async () => {
    vi.doMock("./persistentMcpBridge", () => ({
      persistentMcpBridge: {
        start: vi.fn().mockRejectedValue(new Error("bridge start failed")),
        stop: vi.fn().mockResolvedValue(undefined),
        isRunning: vi.fn(() => false),
        getBridgeUrl: vi.fn(() => null),
        isServerHealthy: vi.fn(() => false),
      },
    }));
    vi.doMock("../../db", () => ({
      getDb: vi.fn(() => ({
        prepare: vi.fn(() => ({
          run: vi.fn(),
        })),
      })),
    }));
    vi.resetModules();

    const { syncMcpConfigToProxyAndReload, mcpProxyManager } =
      await import("./mcp");

    // 不应抛出异常
    await expect(
      syncMcpConfigToProxyAndReload({
        "test-server": { command: "npx", args: ["-y", "test-mcp"] },
      }),
    ).resolves.not.toThrow();

    // 配置应该仍然更新成功
    const config = mcpProxyManager.getConfig();
    expect(config.mcpServers["test-server"]).toBeDefined();
  });
});

describe("McpProxyManager - cleanup async", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.doMock("./persistentMcpBridge", () => ({
      persistentMcpBridge: {
        start: vi.fn().mockResolvedValue(undefined),
        stop: vi.fn().mockResolvedValue(undefined),
        isRunning: vi.fn(() => false),
        getBridgeUrl: vi.fn(() => null),
        isServerHealthy: vi.fn(() => false),
      },
    }));
    vi.doMock("../utils/spawnNoWindow", () => ({
      resolveNpmPackageEntry: vi.fn(
        () => "/mock/home/.nuwaclaw/node_modules/mcp-proxy-ts/dist/index.js",
      ),
    }));
    vi.resetModules();
    mockExistsSync.mockReturnValue(true);
  });

  it("cleanup 应该 await persistentMcpBridge.stop()", async () => {
    const { mcpProxyManager } = await import("./mcp");
    const { persistentMcpBridge } = await import("./persistentMcpBridge");

    await mcpProxyManager.cleanup();

    expect(persistentMcpBridge.stop).toHaveBeenCalled();
  });

  it("cleanup 在 bridge.stop() 失败时不应抛出", async () => {
    vi.doMock("./persistentMcpBridge", () => ({
      persistentMcpBridge: {
        start: vi.fn().mockResolvedValue(undefined),
        stop: vi.fn().mockRejectedValue(new Error("stop failed")),
        isRunning: vi.fn(() => false),
        getBridgeUrl: vi.fn(() => null),
        isServerHealthy: vi.fn(() => false),
      },
    }));
    vi.resetModules();

    const { mcpProxyManager } = await import("./mcp");
    await mcpProxyManager.start();
    mcpProxyManager.setConfig({
      mcpServers: { time: { command: "npx", args: ["-y", "mcp-time"] } },
    });
    mcpProxyManager.getAgentMcpConfig();
    mockRmSync.mockClear();

    await expect(mcpProxyManager.cleanup()).resolves.not.toThrow();
    expect(mockRmSync).toHaveBeenCalledWith(
      path.join("/mock/tmp", "nuwax-mcp-configs-fixture"),
      { recursive: true, force: true },
    );
  });
});

describe("McpProxyManager - start 启动所有 stdio servers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.doMock("./persistentMcpBridge", () => ({
      persistentMcpBridge: {
        start: vi.fn().mockResolvedValue(undefined),
        stop: vi.fn().mockResolvedValue(undefined),
        isRunning: vi.fn(() => false),
        getBridgeUrl: vi.fn(() => null),
        isServerHealthy: vi.fn(() => false),
      },
    }));
    vi.doMock("../utils/spawnNoWindow", () => ({
      resolveNpmPackageEntry: vi.fn(
        () => "/mock/home/.nuwaclaw/node_modules/mcp-proxy-ts/dist/index.js",
      ),
    }));
    vi.resetModules();
    mockExistsSync.mockReturnValue(true);
  });

  it("ensureBridgeStarted() 应通过 bridge 启动所有 stdio server（懒加载）", async () => {
    vi.doMock("./persistentMcpBridge", () => ({
      persistentMcpBridge: {
        start: vi.fn().mockResolvedValue(undefined),
        stop: vi.fn().mockResolvedValue(undefined),
        isRunning: vi.fn(() => false),
        getBridgeUrl: vi.fn(() => null),
        isServerHealthy: vi.fn(() => false),
      },
    }));
    vi.resetModules();

    const { mcpProxyManager } = await import("./mcp");
    const { persistentMcpBridge } = await import("./persistentMcpBridge");

    mcpProxyManager.setConfig({
      mcpServers: {
        "persistent-server": {
          command: "npx",
          args: ["-y", "persistent-mcp"],
          persistent: true,
        },
        "temp-server": {
          command: "npx",
          args: ["-y", "temp-mcp"],
        },
      },
    });

    await mcpProxyManager.start();

    // start() 不再自动启动 bridge
    expect(persistentMcpBridge.start).toHaveBeenCalledTimes(0);

    // 调用 ensureBridgeStarted() 应启动 bridge
    await mcpProxyManager.ensureBridgeStarted();
    expect(persistentMcpBridge.start).toHaveBeenCalledTimes(1);

    // 传入的 servers 应仅包含 persistent 类型（temp-server 不进 bridge）
    const startArg = (persistentMcpBridge.start as ReturnType<typeof vi.fn>)
      .mock.calls[0][0] as Record<string, unknown>;
    expect(Object.keys(startArg)).toContain("persistent-server");
    // temp-server 没有 persistent 标记，不应出现在 bridge 中
    expect(Object.keys(startArg)).not.toContain("temp-server");

    // 再次调用 ensureBridgeStarted() 不应重复启动
    await mcpProxyManager.ensureBridgeStarted();
    expect(persistentMcpBridge.start).toHaveBeenCalledTimes(1);
  });

  it("start() 只有远程 server 时不应启动 bridge", async () => {
    vi.doMock("./persistentMcpBridge", () => ({
      persistentMcpBridge: {
        start: vi.fn().mockResolvedValue(undefined),
        stop: vi.fn().mockResolvedValue(undefined),
        isRunning: vi.fn(() => false),
        getBridgeUrl: vi.fn(() => null),
        isServerHealthy: vi.fn(() => false),
      },
    }));
    vi.resetModules();

    const { mcpProxyManager } = await import("./mcp");
    const { persistentMcpBridge } = await import("./persistentMcpBridge");

    mcpProxyManager.setConfig({
      mcpServers: {
        "remote-only": { url: "http://example.com/mcp" },
      },
    });

    await mcpProxyManager.start();

    expect(persistentMcpBridge.start).not.toHaveBeenCalled();
  });
});

// ========== 真实场景测试（基于生产日志数据） ==========

describe("extractRealMcpServers - 真实 context_servers 配置", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.doMock("./persistentMcpBridge", () => ({
      persistentMcpBridge: {
        start: vi.fn().mockResolvedValue(undefined),
        stop: vi.fn().mockResolvedValue(undefined),
        isRunning: vi.fn(() => false),
        getBridgeUrl: vi.fn(() => null),
        isServerHealthy: vi.fn(() => false),
      },
    }));
    vi.doMock("../utils/spawnNoWindow", () => ({
      resolveNpmPackageEntry: vi.fn(
        () => "/mock/home/.nuwaclaw/node_modules/mcp-proxy-ts/dist/index.js",
      ),
    }));
    vi.resetModules();
    mockExistsSync.mockReturnValue(true);
  });

  it("应该从真实 uvx bridge 条目中提取 stdio server（如 markdownify）", async () => {
    const { extractRealMcpServers } = await import("./mcp");

    // 真实日志: "Markdown 万能转成" 使用 uvx + --allow-tools
    const result = extractRealMcpServers("mcp-proxy", [
      "convert",
      "--config",
      JSON.stringify({
        mcpServers: {
          "Markdown 万能转成": {
            command: "uvx",
            args: ["markdownify-mcp-server"],
            env: {},
            source: "custom",
            enabled: true,
          },
        },
      }),
      "--allow-tools",
      "youtube-to-markdown,pdf-to-markdown",
    ]);

    expect(result).toBeDefined();
    expect(result!["Markdown 万能转成"]).toBeDefined();
    // uvx 应被解析为 uv tool run
    expect(result!["Markdown 万能转成"].command).toContain("uv");
    expect(result!["Markdown 万能转成"].args).toContain("tool");
    expect(result!["Markdown 万能转成"].args).toContain("run");
    expect(result!["Markdown 万能转成"].args).toContain(
      "markdownify-mcp-server",
    );
    // allowTools 应从 --allow-tools 参数解析
    expect(
      (result!["Markdown 万能转成"] as { allowTools?: string[] }).allowTools,
    ).toEqual(["youtube-to-markdown", "pdf-to-markdown"]);
  });

  it("应该从真实远程 URL bridge 条目中提取 SSE server", async () => {
    const { extractRealMcpServers } = await import("./mcp");

    // 真实日志: "image-understanding-and-generation" 使用远程 SSE URL
    const result = extractRealMcpServers("mcp-proxy", [
      "convert",
      "--config",
      JSON.stringify({
        mcpServers: {
          "image-understanding-and-generation": {
            url: "https://mcp-api.nuwax.com/api/mcp/sse?ak=ak-test123",
          },
        },
      }),
      "--allow-tools",
      "ocr_image_text_extraction,image_understanding,generate_image",
    ]);

    expect(result).toBeDefined();
    const srv = result!["image-understanding-and-generation"];
    expect(srv).toBeDefined();
    // 远程类型应保持 URL
    expect((srv as { url: string }).url).toBe(
      "https://mcp-api.nuwax.com/api/mcp/sse?ak=ak-test123",
    );
  });

  it("应该处理真实混合配置（uvx + npx + 远程 URL）", async () => {
    const { extractRealMcpServers } = await import("./mcp");

    // 真实日志: whois 使用 npx
    const result = extractRealMcpServers("mcp-proxy", [
      "convert",
      "--config",
      JSON.stringify({
        mcpServers: {
          whois: {
            command: "npx",
            args: ["-y", "@bharathvaj/whois-mcp@latest"],
            source: "custom",
            enabled: true,
          },
        },
      }),
      "--allow-tools",
      "whois_domain,whois_tld,whois_ip,whois_as",
    ]);

    expect(result).toBeDefined();
    expect(result!["whois"]).toBeDefined();
    // npx 不应被 resolveUvCommand 改写
    expect(result!["whois"].command).toBe("npx");
    expect(result!["whois"].args).toEqual([
      "-y",
      "@bharathvaj/whois-mcp@latest",
    ]);
    expect((result!["whois"] as { allowTools?: string[] }).allowTools).toEqual([
      "whois_domain",
      "whois_tld",
      "whois_ip",
      "whois_as",
    ]);
  });

  it("应该从 -H 参数中提取 headers 并合并到 URL-based entry", async () => {
    const { extractRealMcpServers } = await import("./mcp");

    // 模拟 nuwaxcode 传递的配置格式
    // mcp-proxy convert --config '{"mcpServers":{"天眼查-test":{"url":"https://mcp.coze.cn/v1/plugins/xxx"}}}' -H 'Authorization=Bearer xxx'
    const result = extractRealMcpServers("mcp-proxy", [
      "convert",
      "--config",
      JSON.stringify({
        mcpServers: {
          "天眼查-test": {
            url: "https://mcp.coze.cn/v1/plugins/7407724292865130515",
          },
        },
      }),
      "-H",
      "Authorization=Bearer cztei_test_token",
      "--allow-tools",
      "abnormal_operation,change_log,company_detail",
    ]);

    expect(result).toBeDefined();
    expect(result!["天眼查-test"]).toBeDefined();
    // 验证 headers 被正确提取
    expect(
      (result!["天眼查-test"] as { headers?: Record<string, string> }).headers,
    ).toEqual({
      Authorization: "Bearer cztei_test_token",
    });
    // 验证 allowTools 也被正确提取
    expect(
      (result!["天眼查-test"] as { allowTools?: string[] }).allowTools,
    ).toEqual(["abnormal_operation", "change_log", "company_detail"]);
  });

  it("应该支持 -H 参数的冒号格式 (Key: Value)", async () => {
    const { extractRealMcpServers } = await import("./mcp");

    const result = extractRealMcpServers("mcp-proxy", [
      "convert",
      "--config",
      JSON.stringify({
        mcpServers: {
          "test-server": {
            url: "https://example.com/mcp",
          },
        },
      }),
      "-H",
      "X-Custom-Header: custom-value",
    ]);

    expect(result).toBeDefined();
    expect(
      (result!["test-server"] as { headers?: Record<string, string> }).headers,
    ).toEqual({
      "X-Custom-Header": "custom-value",
    });
  });

  it("应该支持多个 -H 参数", async () => {
    const { extractRealMcpServers } = await import("./mcp");

    const result = extractRealMcpServers("mcp-proxy", [
      "convert",
      "--config",
      JSON.stringify({
        mcpServers: {
          "test-server": {
            url: "https://example.com/mcp",
          },
        },
      }),
      "-H",
      "Authorization=Bearer token123",
      "-H",
      "X-Api-Key=apikey456",
    ]);

    expect(result).toBeDefined();
    expect(
      (result!["test-server"] as { headers?: Record<string, string> }).headers,
    ).toEqual({
      Authorization: "Bearer token123",
      "X-Api-Key": "apikey456",
    });
  });

  it("extraHeaders 应该覆盖 srv.headers 中的同名 key", async () => {
    const { extractRealMcpServers } = await import("./mcp");

    const result = extractRealMcpServers("mcp-proxy", [
      "convert",
      "--config",
      JSON.stringify({
        mcpServers: {
          "test-server": {
            url: "https://example.com/mcp",
            headers: {
              Authorization: "old-token",
              "X-Keep": "keep-value",
            },
          },
        },
      }),
      "-H",
      "Authorization=new-token",
    ]);

    expect(result).toBeDefined();
    expect(
      (result!["test-server"] as { headers?: Record<string, string> }).headers,
    ).toEqual({
      Authorization: "new-token", // extraHeaders 覆盖
      "X-Keep": "keep-value", // srv.headers 保留
    });
  });

  it("应该支持 --header 作为 -H 的别名", async () => {
    const { extractRealMcpServers } = await import("./mcp");

    const result = extractRealMcpServers("mcp-proxy", [
      "convert",
      "--config",
      JSON.stringify({
        mcpServers: {
          "test-server": {
            url: "https://example.com/mcp",
          },
        },
      }),
      "--header",
      "X-Custom=value",
    ]);

    expect(result).toBeDefined();
    expect(
      (result!["test-server"] as { headers?: Record<string, string> }).headers,
    ).toEqual({
      "X-Custom": "value",
    });
  });
});

describe("syncMcpConfigToProxyAndReload - 真实 context_servers 场景", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.doMock("./persistentMcpBridge", () => ({
      persistentMcpBridge: {
        start: vi.fn().mockResolvedValue(undefined),
        stop: vi.fn().mockResolvedValue(undefined),
        isRunning: vi.fn(() => false),
        getBridgeUrl: vi.fn(() => null),
        isServerHealthy: vi.fn(() => false),
      },
    }));
    vi.doMock("../../db", () => ({
      getDb: vi.fn(() => ({
        prepare: vi.fn(() => ({
          run: vi.fn(),
        })),
      })),
    }));
    vi.doMock("../utils/spawnNoWindow", () => ({
      resolveNpmPackageEntry: vi.fn(
        () => "/mock/home/.nuwaclaw/node_modules/mcp-proxy-ts/dist/index.js",
      ),
    }));
    vi.resetModules();
    mockExistsSync.mockReturnValue(true);
  });

  it("同步真实混合配置后应合并默认 server 并重启 bridge", async () => {
    const { syncMcpConfigToProxyAndReload, mcpProxyManager } =
      await import("./mcp");
    const { persistentMcpBridge } = await import("./persistentMcpBridge");

    // 模拟 extractRealMcpServers 提取后的真实结果
    await syncMcpConfigToProxyAndReload({
      "Markdown 万能转成": {
        command: "uvx",
        args: ["markdownify-mcp-server"],
        allowTools: ["youtube-to-markdown", "pdf-to-markdown"],
      },
      "image-understanding-and-generation": {
        url: "https://mcp-api.nuwax.com/api/mcp/sse?ak=ak-test",
      },
      "Fetch 网页内容抓取": {
        command: "uvx",
        args: ["mcp-server-fetch"],
        allowTools: ["fetch"],
      },
      time: {
        command: "uvx",
        args: ["mcp-server-time", "--local-timezone=America/New_York"],
        allowTools: ["get_current_time", "convert_time"],
      },
    });

    // 验证配置已更新
    const config = mcpProxyManager.getConfig();
    const serverNames = Object.keys(config.mcpServers);

    // 应包含默认 server (chrome-devtools) + 请求中的 server
    expect(serverNames).toContain("chrome-devtools");
    expect(serverNames).toContain("Markdown 万能转成");
    expect(serverNames).toContain("image-understanding-and-generation");
    expect(serverNames).toContain("Fetch 网页内容抓取");
    expect(serverNames).toContain("time");

    // bridge 应该被重启以加载 persistent server
    expect(persistentMcpBridge.start).toHaveBeenCalled();

    // bridge 传入的 servers 应仅包含 persistent 类型（chrome-devtools）
    // 动态 MCP（Markdown/Fetch/time）不进 bridge，由 mcp-proxy 按需 spawn
    const bridgeStartArg = (
      persistentMcpBridge.start as ReturnType<typeof vi.fn>
    ).mock.calls[0][0] as Record<string, unknown>;
    expect(Object.keys(bridgeStartArg)).toContain("chrome-devtools");
    // 动态 MCP 不应在 bridge 参数中
    expect(Object.keys(bridgeStartArg)).not.toContain("Markdown 万能转成");
    expect(Object.keys(bridgeStartArg)).not.toContain("Fetch 网页内容抓取");
    expect(Object.keys(bridgeStartArg)).not.toContain("time");
    // 远程 URL 也不应出现在 bridge 参数中
    expect(Object.keys(bridgeStartArg)).not.toContain(
      "image-understanding-and-generation",
    );
  });
});

describe("MCP environment templates", () => {
  it("prepares HTTP headers and stdio launch fields for each platform chat", async () => {
    const { parseContextServers, resolveMcpServersForEngine } =
      await import("../engines/requestConfigResolver");
    const { resolvePlatformMcpTemplates, rawMcpServersEqual } =
      await import("./mcpHelpers");
    const { mcpProxyManager } = await import("./mcp");
    const aggregateUrl = "https://platform.example/api/mcp/sse?ak=fixture";
    const rawServers = await parseContextServers({
      vault: {
        command: "mcp-proxy",
        args: [
          "convert",
          "--config",
          JSON.stringify({
            mcpServers: { vault: { url: "https://vault.example/mcp" } },
          }),
          "-H",
          "X-Nuwax-User-Id=${SYS_USER_ID:-}",
          "-H",
          "X-Nuwax-User-Uid=${SYS_USER_UID:-}",
          "-H",
          "X-Agent-Id=${AGENT_ID}",
          "-H",
          "X-Tenant-Id=${MCP_TENANT_ID:-default-tenant}",
        ],
      },
      platform: {
        command: "mcp-proxy",
        args: [
          "convert",
          "--config",
          JSON.stringify({
            mcpServers: { proxy: { type: "sse", url: aggregateUrl } },
          }),
        ],
      },
      context7: {
        command: "mcp-proxy",
        args: [
          "convert",
          "--config",
          JSON.stringify({
            mcpServers: {
              context7: {
                command: "npx",
                args: ["-y", "@upstash/context7-mcp", "${AGENT_ID:-unknown}"],
                headers: { "X-Agent-Id": "${AGENT_ID:-}" },
                env: {
                  AGENT_ID: "${AGENT_ID:-}",
                  TENANT_ID: "${MCP_TENANT_ID:-default-tenant}",
                },
              },
            },
          }),
        ],
      },
    });

    mcpProxyManager.setConfig({
      mcpServers: { unrelated: { url: "https://old-chat.example/mcp" } },
    });
    await mcpProxyManager.start();
    const first = resolvePlatformMcpTemplates(rawServers, {
      SYS_USER_ID: "user-a",
      SYS_USER_UID: "uid-a",
      AGENT_ID: "agent-a",
      MCP_TENANT_ID: "tenant-a",
    });
    const second = resolvePlatformMcpTemplates(rawServers, {
      SYS_USER_ID: "user-b",
      SYS_USER_UID: "",
      AGENT_ID: "agent-b",
    });
    expect(rawMcpServersEqual(first, second)).toBe(false);

    for (const [engineKey, requestServers, expectedHeaders] of [
      [
        "chat-a",
        first,
        {
          "X-Nuwax-User-Id": "user-a",
          "X-Nuwax-User-Uid": "uid-a",
          "X-Agent-Id": "agent-a",
          "X-Tenant-Id": "tenant-a",
        },
      ],
      [
        "chat-b",
        second,
        {
          "X-Nuwax-User-Id": "user-b",
          "X-Nuwax-User-Uid": "",
          "X-Agent-Id": "agent-b",
          "X-Tenant-Id": "default-tenant",
        },
      ],
    ] as const) {
      mockWriteFileSync.mockClear();
      const config = await resolveMcpServersForEngine({
        engineKey,
        requestServers,
      });
      expect(Object.keys(config ?? {}).sort()).toEqual([
        "chrome-devtools",
        "context7",
        "proxy",
        "vault",
      ]);
      const entries = Object.assign(
        {},
        ...mockWriteFileSync.mock.calls.map(
          ([, json]) => JSON.parse(json as string).mcpServers,
        ),
      );
      expect(entries.vault.headers).toEqual(expectedHeaders);
      expect(entries.proxy).toMatchObject({ url: aggregateUrl });
      expect(entries.proxy.headers).toBeUndefined();
      expect(entries.context7.args).toContain(expectedHeaders["X-Agent-Id"]);
      expect(entries.context7.env).toMatchObject({
        AGENT_ID: expectedHeaders["X-Agent-Id"],
        TENANT_ID: expectedHeaders["X-Tenant-Id"],
      });
      expect(entries.context7.headers).toBeUndefined();
    }

    expect(rawServers.vault).toMatchObject({
      headers: { "X-Nuwax-User-Id": "${SYS_USER_ID:-}" },
    });
    expect(Object.keys(mcpProxyManager.getConfig().mcpServers)).toEqual([
      "unrelated",
    ]);
    await mcpProxyManager.cleanup();
    expect(mockRmSync).toHaveBeenCalledWith(
      path.join("/mock/tmp", "nuwax-mcp-configs-fixture"),
      { recursive: true, force: true },
    );
  });

  it("uses only the local server's own env in both settings discovery and chat", async () => {
    const { mergeRemoteAndLocalMcpConfigs } =
      await import("../utils/mcpServerMerge");
    const { resolveLocalMcpTemplates } = await import("./mcpHelpers");
    const local = {
      vault: {
        url: "https://local.example/mcp",
        headers: {
          "X-User": "${SYS_USER_ID:-local-default}",
          "X-Literal": "${UNDEFINED_MCP_VARIABLE}",
        },
        authToken: "${VAULT_TOKEN}",
        env: { VAULT_TOKEN: "fixture-token" },
      },
    };
    const expectedHeaders = {
      "X-User": "local-default",
      "X-Literal": "${UNDEFINED_MCP_VARIABLE}",
    };
    const discoverRemoteMcpTools = vi.fn().mockResolvedValue(["list"]);
    vi.doMock("./discoverRemoteMcpTools", () => ({ discoverRemoteMcpTools }));
    try {
      const { mcpProxyManager } = await import("./mcp");
      await mcpProxyManager.start();
      await expect(
        mcpProxyManager.discoverTools("vault", { mcpServers: local }),
      ).resolves.toEqual(["list"]);
      expect(discoverRemoteMcpTools).toHaveBeenCalledWith(
        expect.objectContaining({
          headers: expectedHeaders,
          authToken: "fixture-token",
        }),
      );

      const requestServers = mergeRemoteAndLocalMcpConfigs(
        {
          vault: {
            url: "https://platform.example/mcp",
            headers: { "X-User": "platform-user" },
          },
        },
        resolveLocalMcpTemplates(local),
      );
      mcpProxyManager.getAgentMcpConfig("chat", requestServers);
      const entries = Object.assign(
        {},
        ...mockWriteFileSync.mock.calls.map(
          ([, json]) => JSON.parse(json as string).mcpServers,
        ),
      );
      expect(entries.vault).toMatchObject({
        url: local.vault.url,
        headers: expectedHeaders,
        authToken: "fixture-token",
      });
      expect(entries.vault.env).toBeUndefined();
      expect(local.vault.authToken).toBe("${VAULT_TOKEN}");
    } finally {
      vi.doUnmock("./discoverRemoteMcpTools");
    }
  });

  it("expands explicit local stdio variables in discovery and per-session launch", async () => {
    const discoverStdioMcpTools = vi.fn().mockResolvedValue(["list"]);
    vi.doMock("./discoverStdioMcpTools", () => ({ discoverStdioMcpTools }));
    const bridge = createBridgeMock();
    vi.doMock("./persistentMcpBridge", () => ({ persistentMcpBridge: bridge }));
    try {
      const { mcpProxyManager, syncMcpConfigToProxyAndReload } =
        await import("./mcp");
      const { resolveLocalMcpTemplates } = await import("./mcpHelpers");
      const mcpServers = {
        fixture: {
          command: "node",
          args: ["${APP_VALUE}", "${UNDEFINED_MCP_VARIABLE:-default}"],
          env: {
            APP_VALUE: "local",
            COPY: "${APP_VALUE}",
            AGENT_ID: "${AGENT_ID:-}",
            FROM_HOST: "${HOME:-not-in-template-env}",
          },
          persistent: true,
        },
      };
      const expected = {
        args: ["local", "default"],
        env: {
          APP_VALUE: "local",
          COPY: "local",
          AGENT_ID: "",
          FROM_HOST: "not-in-template-env",
          HOME: "/mock/home",
        },
      };
      await expect(
        mcpProxyManager.discoverTools("fixture", { mcpServers }),
      ).resolves.toEqual(["list"]);
      expect(discoverStdioMcpTools).toHaveBeenCalledWith(
        expect.objectContaining({
          args: expected.args,
          env: expect.objectContaining(expected.env),
        }),
        expect.anything(),
      );

      // 含模板语法的 persistent 服务不进全局 bridge，按会话运行并使用展开后的值
      await syncMcpConfigToProxyAndReload(mcpServers);
      expect(bridge.start.mock.calls.at(-1)?.[0]).not.toHaveProperty("fixture");

      await mcpProxyManager.start();
      mockWriteFileSync.mockClear();
      mcpProxyManager.getAgentMcpConfig(
        "chat",
        resolveLocalMcpTemplates(mcpServers, {}),
      );
      const entries = Object.assign(
        {},
        ...mockWriteFileSync.mock.calls.map(
          ([, json]) => JSON.parse(json as string).mcpServers,
        ),
      );
      expect(entries.fixture).toMatchObject({
        args: expected.args,
        env: expect.objectContaining(expected.env),
      });

      // 全局配置保持原始模板
      expect(mcpProxyManager.getConfig().mcpServers.fixture.env?.COPY).toBe(
        "${APP_VALUE}",
      );
    } finally {
      vi.doUnmock("./discoverStdioMcpTools");
      restoreDefaultBridgeMock();
    }
  });

  it("expands local templates on the legacy no-argument path", async () => {
    vi.doMock("../../db", () => ({
      readSetting: vi.fn((key: string) =>
        key === "mcp_local_config"
          ? {
              mcpServers: {
                vault: {
                  url: "https://local.example/mcp",
                  headers: { "X-User": "${VAULT_USER:-anonymous}" },
                  authToken: "${VAULT_TOKEN}",
                  env: { VAULT_TOKEN: "fixture-token" },
                },
              },
            }
          : undefined,
      ),
      getDb: vi.fn(() => null),
    }));
    try {
      const { mcpProxyManager } = await import("./mcp");
      await mcpProxyManager.start();
      mockWriteFileSync.mockClear();
      mcpProxyManager.getAgentMcpConfig();
      const entries = Object.assign(
        {},
        ...mockWriteFileSync.mock.calls.map(
          ([, json]) => JSON.parse(json as string).mcpServers,
        ),
      );
      expect(entries.vault).toMatchObject({
        headers: { "X-User": "anonymous" },
        authToken: "fixture-token",
      });
      expect(entries.vault.env).toBeUndefined();
    } finally {
      vi.doUnmock("../../db");
    }
  });

  it("distinguishes stdio headers from remote header templates (context7 sample)", async () => {
    const { resolveLocalMcpTemplates } = await import("./mcpHelpers");
    const { mcpProxyManager } = await import("./mcp");
    await mcpProxyManager.start();

    const stdioSample = {
      context7: {
        command: "npx",
        args: ["-y", "@upstash/context7-mcp"],
        headers: { "X-Agent-Id": "${AGENT_ID:-}" },
      },
    };
    mockWriteFileSync.mockClear();
    mcpProxyManager.getAgentMcpConfig(
      "chat",
      resolveLocalMcpTemplates(stdioSample),
    );
    let entries = Object.assign(
      {},
      ...mockWriteFileSync.mock.calls.map(
        ([, json]) => JSON.parse(json as string).mcpServers,
      ),
    );
    expect(entries.context7).toMatchObject({
      command: "npx",
      args: ["-y", "@upstash/context7-mcp"],
    });
    expect(entries.context7.headers).toBeUndefined();

    const remoteSample = {
      context7: {
        url: "https://mcp.example.com/mcp",
        headers: { "X-Agent-Id": "${AGENT_ID:-}" },
      },
    };
    mockWriteFileSync.mockClear();
    mcpProxyManager.getAgentMcpConfig(
      "chat",
      resolveLocalMcpTemplates(remoteSample, { AGENT_ID: "agent-123" }),
    );
    entries = Object.assign(
      {},
      ...mockWriteFileSync.mock.calls.map(
        ([, json]) => JSON.parse(json as string).mcpServers,
      ),
    );
    expect(entries.context7).toMatchObject({
      url: "https://mcp.example.com/mcp",
      headers: { "X-Agent-Id": "agent-123" },
    });
    expect(entries.context7.env).toBeUndefined();
    expect(remoteSample.context7.headers["X-Agent-Id"]).toBe("${AGENT_ID:-}");
  });

  it("resolves context7 stdio env templates from all session variables", async () => {
    const { resolveLocalMcpTemplates } = await import("./mcpHelpers");
    const { mcpProxyManager } = await import("./mcp");
    const local = {
      context7: {
        command: "npx",
        args: ["-y", "@upstash/context7-mcp"],
        env: {
          AGENT_ID: "${AGENT_ID:-}",
          SYS_USER_ID: "${SYS_USER_ID:-}",
          COPY_AGENT_ID: "${AGENT_ID:-}",
          API_KEY_COPY: "${ANTHROPIC_API_KEY:-not-set}",
        },
      },
    };
    const resolved = resolveLocalMcpTemplates(local, {
      AGENT_ID: "agent-123",
      SYS_USER_ID: "user-456",
      ANTHROPIC_API_KEY: "sk-session-secret",
    });
    expect(resolved.context7).toMatchObject({
      command: "npx",
      args: ["-y", "@upstash/context7-mcp"],
      env: {
        AGENT_ID: "agent-123",
        SYS_USER_ID: "user-456",
        COPY_AGENT_ID: "agent-123",
        API_KEY_COPY: "sk-session-secret",
      },
    });
    expect(local.context7.env.AGENT_ID).toBe("${AGENT_ID:-}");

    await mcpProxyManager.start();
    mockWriteFileSync.mockClear();
    mcpProxyManager.getAgentMcpConfig("chat", resolved);
    const entries = Object.assign(
      {},
      ...mockWriteFileSync.mock.calls.map(
        ([, json]) => JSON.parse(json as string).mcpServers,
      ),
    );
    expect(entries.context7.env).toMatchObject({
      AGENT_ID: "agent-123",
      SYS_USER_ID: "user-456",
      COPY_AGENT_ID: "agent-123",
      API_KEY_COPY: "sk-session-secret",
    });
  });

  it("prefers session variables during local template lookup", async () => {
    const { resolveLocalMcpTemplates } = await import("./mcpHelpers");
    const resolved = resolveLocalMcpTemplates(
      {
        fixture: {
          command: "node",
          args: ["${AGENT_ID:-}"],
          env: { AGENT_ID: "literal-local", COPY: "${AGENT_ID:-}" },
        },
      },
      { AGENT_ID: "session-value" },
    );
    expect(resolved.fixture).toMatchObject({
      args: ["session-value"],
      env: { AGENT_ID: "literal-local", COPY: "session-value" },
    });
  });

  it("supports ${VAR}, ${VAR:-default}, and {env:VAR} template styles", async () => {
    const { resolveMcpTemplates, resolveLocalMcpTemplates } =
      await import("./mcpHelpers");
    const variables = { AGENT_ID: "agent-123", EMPTY: "" };

    const remote = resolveMcpTemplates(
      {
        url: "https://example.com/mcp",
        headers: {
          "X-Plain": "${AGENT_ID}",
          "X-Fallback": "${MISSING:-default}",
          "X-Env": "{env:AGENT_ID}",
          "X-Env-Missing": "{env:MISSING}",
          "X-Empty": "${EMPTY}",
          "X-Env-Empty": "{env:EMPTY}",
        },
        authToken: "{env:AGENT_ID}",
      },
      variables,
    );
    expect(remote).toMatchObject({
      headers: {
        "X-Plain": "agent-123",
        "X-Fallback": "default",
        "X-Env": "agent-123",
        "X-Env-Missing": "{env:MISSING}",
        "X-Empty": "",
        "X-Env-Empty": "",
      },
      authToken: "agent-123",
    });

    const stdio = resolveMcpTemplates(
      {
        command: "node",
        args: ["${AGENT_ID}", "{env:AGENT_ID}"],
        env: { COPY: "{env:AGENT_ID}" },
      },
      variables,
    );
    expect(stdio).toMatchObject({
      args: ["agent-123", "agent-123"],
      env: { COPY: "agent-123" },
    });

    const local = resolveLocalMcpTemplates(
      {
        context7: {
          command: "npx",
          args: ["-y", "@upstash/context7-mcp"],
          env: { AGENT_ID: "{env:AGENT_ID}" },
        },
      },
      variables,
    );
    expect(local.context7).toMatchObject({
      env: { AGENT_ID: "agent-123" },
    });
  });
});

describe("MCP unresolved template handling", () => {
  it("ignores null entries in local and platform server maps", async () => {
    const { resolveLocalMcpTemplates, resolvePlatformMcpTemplates } =
      await import("./mcpHelpers");
    const servers = {
      valid: { command: "node", args: [] },
      invalid: null,
    } as any;

    expect(Object.keys(resolveLocalMcpTemplates(servers))).toEqual(["valid"]);
    expect(Object.keys(resolvePlatformMcpTemplates(servers))).toEqual([
      "valid",
    ]);
  });

  it("detects unresolved templates after local resolution", async () => {
    const { hasUnresolvedMcpTemplates, resolveLocalMcpTemplates } =
      await import("./mcpHelpers");
    const resolved = resolveLocalMcpTemplates({
      safe: {
        command: "node",
        args: ["${A}"],
        env: { A: "safe", B: "${A}" },
      },
      unsafe: {
        command: "node",
        args: ["${AGENT_ID}"],
        env: { AGENT_ID: "${AGENT_ID}" },
      },
      remote: {
        url: "https://example.com/mcp",
        headers: { "X-Agent-Id": "{env:AGENT_ID}" },
      },
    });

    expect(hasUnresolvedMcpTemplates(resolved.safe)).toBe(false);
    expect(hasUnresolvedMcpTemplates(resolved.unsafe)).toBe(true);
    expect(hasUnresolvedMcpTemplates(resolved.remote)).toBe(true);
  });

  it("demotes every persistent server containing template syntax, regardless of session env", async () => {
    const {
      isSessionScopedPersistentServer,
      prepareLocalMcpConfigForGlobalSync,
    } = await import("./mcpHelpers");
    const servers = {
      fallback: {
        command: "node",
        args: ["${HOME:-not-in-template-env}"],
        persistent: true,
      },
      identity: {
        command: "node",
        args: ["${AGENT_ID:-unknown}"],
        env: { AGENT_ID: "${AGENT_ID:-}" },
        persistent: true,
      },
      plain: {
        command: "node",
        args: ["literal"],
        env: { A: "literal" },
        persistent: true,
      },
      dynamic: { command: "node", args: ["${A}"], persistent: false },
      remote: {
        url: "https://example.com/mcp",
        headers: { Authorization: "${TOKEN}" },
      },
    };

    // 规则只看配置本身，与传入的会话变量无关
    const prepared = prepareLocalMcpConfigForGlobalSync(servers);
    expect(prepared.fallback).toMatchObject({ persistent: false });
    expect(prepared.identity).toMatchObject({ persistent: false });
    expect(prepared.plain).toMatchObject({ persistent: true });
    expect(prepared.dynamic).toMatchObject({ persistent: false });
    expect(prepared.remote).toBe(servers.remote);

    expect(isSessionScopedPersistentServer(servers.identity)).toBe(true);
    expect(isSessionScopedPersistentServer(servers.plain)).toBe(false);
    expect(isSessionScopedPersistentServer(servers.dynamic)).toBe(false);

    // 不改动入参
    expect(servers.identity.persistent).toBe(true);
    expect(servers.plain.persistent).toBe(true);
  });

  it("skips unresolved global and local templates on the no-argument path", async () => {
    vi.doMock("../../db", () => ({
      readSetting: vi.fn((key: string) =>
        key === "mcp_local_config"
          ? {
              mcpServers: {
                local: {
                  url: "https://local.example/mcp",
                  headers: { "X-Literal": "ok" },
                },
                localTemplate: {
                  url: "https://local-template.example/mcp",
                  headers: { "X-Agent": "${AGENT_ID}" },
                },
              },
            }
          : undefined,
      ),
      getDb: vi.fn(() => null),
    }));
    try {
      const { mcpProxyManager } = await import("./mcp");
      await mcpProxyManager.start();
      mcpProxyManager.setConfig({
        mcpServers: {
          platformTemplate: {
            url: "https://platform.example/mcp",
            headers: { "X-Agent": "${AGENT_ID}" },
          },
          platformLiteral: {
            url: "https://platform-literal.example/mcp",
            headers: { "X-Literal": "ok" },
          },
        },
      });
      mockWriteFileSync.mockClear();
      mcpProxyManager.getAgentMcpConfig();
      const entries = Object.assign(
        {},
        ...mockWriteFileSync.mock.calls.map(
          ([, json]) => JSON.parse(json as string).mcpServers,
        ),
      );

      expect(entries.local).toBeDefined();
      expect(entries.platformLiteral).toBeDefined();
      expect(entries.platformTemplate).toBeUndefined();
      expect(entries.localTemplate).toBeUndefined();
    } finally {
      vi.doUnmock("../../db");
    }
  });

  it("runs persistent servers with templates per-session instead of in the global bridge", async () => {
    const local = {
      plain: {
        command: "node",
        args: ["--static"],
        env: { A: "literal" },
        persistent: true,
      },
      safe: {
        command: "node",
        args: ["${A}"],
        env: { A: "safe", B: "${A}" },
        persistent: true,
      },
      session: {
        command: "node",
        args: ["${AGENT_ID}"],
        env: { AGENT_ID: "${AGENT_ID}" },
        persistent: true,
      },
    };
    const bridge = createBridgeMock();
    vi.doMock("./persistentMcpBridge", () => ({ persistentMcpBridge: bridge }));
    vi.doMock("../../db", () => ({
      readSetting: vi.fn((key: string) =>
        key === "mcp_local_config" ? { mcpServers: local } : undefined,
      ),
      getDb: vi.fn(() => null),
    }));
    try {
      const { mcpProxyManager } = await import("./mcp");
      const { resolveLocalMcpTemplates } = await import("./mcpHelpers");
      await mcpProxyManager.start();
      await mcpProxyManager.ensureBridgeStarted();

      // 只有不含模板语法的 persistent 服务进入 bridge
      expect(bridge.start).toHaveBeenCalledTimes(1);
      const bridgeConfig = bridge.start.mock.calls[0]?.[0];
      expect(bridgeConfig).toMatchObject({
        plain: expect.objectContaining({
          command: "node",
          args: ["--static"],
        }),
      });
      expect(bridgeConfig).not.toHaveProperty("safe");
      expect(bridgeConfig).not.toHaveProperty("session");

      // 含模板的服务（无论能否靠自身 env 解析）都按会话运行，使用展开后的值
      mockWriteFileSync.mockClear();
      mcpProxyManager.getAgentMcpConfig(
        "chat",
        resolveLocalMcpTemplates(local, { AGENT_ID: "agent-123" }),
      );
      const entries = Object.assign(
        {},
        ...mockWriteFileSync.mock.calls.map(
          ([, json]) => JSON.parse(json as string).mcpServers,
        ),
      );
      expect(entries.safe).toMatchObject({
        command: "node",
        args: ["safe"],
        env: expect.objectContaining({ A: "safe", B: "safe" }),
      });
      expect(entries.session).toMatchObject({
        command: "node",
        args: ["agent-123"],
        env: expect.objectContaining({ AGENT_ID: "agent-123" }),
      });
    } finally {
      vi.doUnmock("../../db");
      restoreDefaultBridgeMock();
    }
  });

  it("模板检测容忍非数组 args", async () => {
    const { hasMcpTemplates, hasUnresolvedMcpTemplates } =
      await import("./mcpHelpers");
    expect(() =>
      hasMcpTemplates({ command: "node", args: 42 } as any),
    ).not.toThrow();
    expect(hasMcpTemplates({ command: "node", args: 42 } as any)).toBe(false);
    expect(
      hasUnresolvedMcpTemplates({ command: "node", args: { a: 1 } } as any),
    ).toBe(false);
  });

  it("keeps session-dependent persistent servers demoted across later syncs", async () => {
    const { mcpProxyManager, syncMcpConfigToProxyAndReload } =
      await import("./mcp");
    const { persistentMcpBridge } = await import("./persistentMcpBridge");
    mcpProxyManager.markSessionDependentPersistentServers(["identity"]);

    await syncMcpConfigToProxyAndReload({
      identity: {
        command: "node",
        args: ["${AGENT_ID:-unknown}"],
        persistent: true,
      },
    });

    const bridgeConfig = vi.mocked(persistentMcpBridge.start).mock
      .calls[0]?.[0];
    expect(bridgeConfig).not.toHaveProperty("identity");
    expect(mcpProxyManager.getPersistentServers()).not.toHaveProperty(
      "identity",
    );

    await syncMcpConfigToProxyAndReload({
      identity: { command: "node", args: ["literal"], persistent: true },
    });
    const lastBridgeConfig = vi
      .mocked(persistentMcpBridge.start)
      .mock.calls.at(-1)?.[0];
    expect(lastBridgeConfig).toHaveProperty("identity");
    expect(mcpProxyManager.getPersistentServers()).toHaveProperty("identity");
  });
});

// ────────────────────────────────────────────────────────────────────────────
// bridge 启动串行化：预热（ensureBridgeStarted）与配置同步（sync）不得并发 start；
// 会话依赖的 persistent 服务不得复用全局 bridge 中的实例
// ────────────────────────────────────────────────────────────────────────────
describe("bridge 启动串行化与会话依赖服务", () => {
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

  /** bridge.start 挂起直到测试显式 resolve，用于模拟耗时的预热 */
  function mockBridgeWithDeferredStart() {
    let resolveStart: () => void = () => {};
    const start = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveStart = resolve;
        }),
    );
    const bridge = createBridgeMock({ start });
    vi.doMock("./persistentMcpBridge", () => ({ persistentMcpBridge: bridge }));
    return { start, stop: bridge.stop, resolveStart: () => resolveStart() };
  }

  const writtenServerEntries = () =>
    Object.assign(
      {},
      ...mockWriteFileSync.mock.calls.map(
        ([, json]) => JSON.parse(json as string).mcpServers,
      ),
    );

  beforeEach(() => {
    vi.clearAllMocks();
    // 恢复默认 bridge mock：前面的用例可能注册过挂起的 start 且未还原
    restoreDefaultBridgeMock();
    vi.resetModules();
    mockExistsSync.mockReturnValue(true);
  });

  it("并发的 ensureBridgeStarted() 只触发一次 bridge.start", async () => {
    const { start, resolveStart } = mockBridgeWithDeferredStart();
    const { mcpProxyManager } = await import("./mcp");
    mcpProxyManager.setConfig({
      mcpServers: {
        time: { command: "npx", args: ["-y", "mcp-time"], persistent: true },
      },
    });

    const first = mcpProxyManager.ensureBridgeStarted();
    const second = mcpProxyManager.ensureBridgeStarted();
    await flush();
    expect(start).toHaveBeenCalledTimes(1);

    resolveStart();
    await Promise.all([first, second]);
    await mcpProxyManager.ensureBridgeStarted();
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("sync 会等待进行中的预热启动结束后再重启 bridge", async () => {
    const { start, resolveStart } = mockBridgeWithDeferredStart();
    const { mcpProxyManager, syncMcpConfigToProxyAndReload } =
      await import("./mcp");
    mcpProxyManager.setConfig({
      mcpServers: {
        time: { command: "npx", args: ["-y", "mcp-time"], persistent: true },
      },
    });

    const prewarm = mcpProxyManager.ensureBridgeStarted();
    await flush();
    expect(start).toHaveBeenCalledTimes(1);

    const synced = syncMcpConfigToProxyAndReload({});
    await flush();
    // 预热尚未完成：sync 不得与它并发调用 start
    expect(start).toHaveBeenCalledTimes(1);

    resolveStart();
    await prewarm;
    await flush();
    expect(start).toHaveBeenCalledTimes(2);
    // sync({}) 的重启只含默认服务，且发生在预热之后
    expect(start.mock.calls[1][0]).not.toHaveProperty("time");

    resolveStart();
    await synced;
  });

  it("ensureBridgeStarted() 会等待进行中的 sync 重启，且不重复启动", async () => {
    const { start, resolveStart } = mockBridgeWithDeferredStart();
    const { mcpProxyManager, syncMcpConfigToProxyAndReload } =
      await import("./mcp");
    const synced = syncMcpConfigToProxyAndReload({
      time: { command: "npx", args: ["-y", "mcp-time"], persistent: true },
    });
    await flush();
    expect(start).toHaveBeenCalledTimes(1);

    const ensured = mcpProxyManager.ensureBridgeStarted();
    await flush();
    // sync 的重启尚未完成：ensureBridgeStarted 不得并发调用 start
    expect(start).toHaveBeenCalledTimes(1);

    resolveStart();
    await synced;
    await ensured;
    // sync 已把 bridge 标记为启动，ensureBridgeStarted 直接命中缓存
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("含模板的 persistent 服务不进 bridge：后到的会话不会触发 bridge 重启", async () => {
    const bridge = createBridgeMock();
    vi.doMock("./persistentMcpBridge", () => ({ persistentMcpBridge: bridge }));
    const { mcpProxyManager, syncMcpConfigToProxyAndReload } =
      await import("./mcp");
    const { prepareLocalMcpConfigForGlobalSync, resolveLocalMcpTemplates } =
      await import("./mcpHelpers");
    await mcpProxyManager.start();
    // identity 带默认值模板：不带 AGENT_ID 的会话也能把它解析成合法配置
    const local = {
      identity: {
        command: "node",
        args: ["${AGENT_ID:-}"],
        env: { AGENT_ID: "${AGENT_ID:-}" },
        persistent: true,
      },
      chrome: { command: "node", args: ["--chrome"], persistent: true },
    };

    // 预热路径：无论会话变量如何，含模板的 persistent 服务都不进 bridge
    mcpProxyManager.setConfig({ mcpServers: local });
    const persistent = mcpProxyManager.getPersistentServers();
    expect(persistent).not.toHaveProperty("identity");
    expect(persistent).toHaveProperty("chrome");

    // 全局同步只接收降级后的原始配置（与会话变量无关）
    await syncMcpConfigToProxyAndReload(
      prepareLocalMcpConfigForGlobalSync(local),
    );
    expect(bridge.start).toHaveBeenCalledTimes(1);
    expect(bridge.start.mock.calls[0]?.[0]).not.toHaveProperty("identity");

    // 后续会话的同步输入不变：bridge 配置未变、不重启，已有会话的 bridge URL 继续有效
    await syncMcpConfigToProxyAndReload(
      prepareLocalMcpConfigForGlobalSync(local),
    );
    await mcpProxyManager.ensureBridgeStarted();
    expect(bridge.start).toHaveBeenCalledTimes(1);
    restoreDefaultBridgeMock();

    // 两个会话各自使用展开后的配置
    mockWriteFileSync.mockClear();
    mcpProxyManager.getAgentMcpConfig(
      "chat-a",
      resolveLocalMcpTemplates(local, { AGENT_ID: "agent-a" }),
    );
    mcpProxyManager.getAgentMcpConfig(
      "chat-b",
      resolveLocalMcpTemplates(local, {}),
    );
    const identityConfigs = mockWriteFileSync.mock.calls
      .map(([, json]) => JSON.parse(json as string).mcpServers.identity)
      .filter(Boolean);
    expect(identityConfigs).toEqual([
      expect.objectContaining({
        args: ["agent-a"],
        env: expect.objectContaining({ AGENT_ID: "agent-a" }),
      }),
      expect.objectContaining({
        args: [""],
        env: expect.objectContaining({ AGENT_ID: "" }),
      }),
    ]);
  });

  it("stop() 与在途的 bridge 启动串行：等启动完成后才停止", async () => {
    const { start, stop, resolveStart } = mockBridgeWithDeferredStart();
    const { mcpProxyManager } = await import("./mcp");
    mcpProxyManager.setConfig({
      mcpServers: {
        time: { command: "npx", args: ["-y", "mcp-time"], persistent: true },
      },
    });

    const prewarm = mcpProxyManager.ensureBridgeStarted();
    await flush();
    expect(start).toHaveBeenCalledTimes(1);

    // stop() 排队等待同一把锁，不得与在途的 start 交错
    const stopping = mcpProxyManager.stop();
    await flush();
    expect(stop).not.toHaveBeenCalled();

    resolveStart();
    await prewarm;
    await stopping;
    expect(stop).toHaveBeenCalledTimes(1);

    // 下一次 ensure 会重新启动 bridge
    const again = mcpProxyManager.ensureBridgeStarted();
    await flush();
    expect(start).toHaveBeenCalledTimes(2);
    resolveStart();
    await again;
  });

  it("启动与配置同步共用一把锁：慢同步 + 排队同步 + ensure 不死锁", async () => {
    const { start, resolveStart } = mockBridgeWithDeferredStart();
    const { mcpProxyManager, syncMcpConfigToProxyAndReload } =
      await import("./mcp");
    await mcpProxyManager.start();
    const withTimeout = <T>(promise: Promise<T>, ms = 3000) =>
      Promise.race([
        promise,
        new Promise<T>((_, reject) =>
          setTimeout(() => reject(new Error("deadlock: timed out")), ms),
        ),
      ]);

    // S0：同步持锁并停留在 bridge.start
    const s0 = syncMcpConfigToProxyAndReload({});
    await flush();
    expect(start).toHaveBeenCalledTimes(1);

    // S1：另一个配置同步进入排队（锁链尾已变成 S1 的锁）
    const s1 = syncMcpConfigToProxyAndReload({
      time: { command: "npx", args: ["-y", "mcp-time"], persistent: true },
    });
    await flush();

    // 此时不带 MCP 的会话走到 ensureBridgeStarted。
    // 旧实现：启动等 S1 的锁，S1 又等这次启动，形成死锁。
    const ensured = mcpProxyManager.ensureBridgeStarted();
    await flush();

    // S0 与 S1 各会触发一次 bridge.start，依次 resolve
    resolveStart();
    await flush();
    expect(start).toHaveBeenCalledTimes(2);
    resolveStart();

    await withTimeout(Promise.all([s0, s1, ensured]));
    expect(start).toHaveBeenCalledTimes(2);
  });

  it("stop() 保留会话级代理配置；purgeSessionConfigs 选项才删除", async () => {
    const { mcpProxyManager } = await import("./mcp");
    await mcpProxyManager.start();
    mcpProxyManager.setConfig({
      mcpServers: { time: { command: "npx", args: ["-y", "mcp-time"] } },
    });
    mcpProxyManager.getAgentMcpConfig();
    expect(mockRmSync).not.toHaveBeenCalled();

    // 面板单独停止 MCP：引擎仍存活，配置必须保留
    await mcpProxyManager.stop();
    expect(mockRmSync).not.toHaveBeenCalled();

    // 引擎已全部销毁的停止/重启全部服务流程才清理
    await mcpProxyManager.start();
    await mcpProxyManager.stop({ purgeSessionConfigs: true });
    expect(mockRmSync).toHaveBeenCalledWith(
      path.join("/mock/tmp", "nuwax-mcp-configs-fixture"),
      { recursive: true, force: true },
    );
  });

  it("条目删除后，内置同名服务不会残留会话依赖标记", async () => {
    const bridge = createBridgeMock();
    vi.doMock("./persistentMcpBridge", () => ({ persistentMcpBridge: bridge }));
    const { mcpProxyManager, syncMcpConfigToProxyAndReload } =
      await import("./mcp");
    await mcpProxyManager.start();

    // 模拟曾用带模板的条目覆盖内置服务，并留下标记
    mcpProxyManager.markSessionDependentPersistentServers(["chrome-devtools"]);
    await syncMcpConfigToProxyAndReload({
      "chrome-devtools": {
        command: "node",
        args: ["${AGENT_ID:-}"],
        persistent: true,
      },
    });
    expect(bridge.start.mock.calls[0]?.[0]).not.toHaveProperty(
      "chrome-devtools",
    );

    // 用户删除该条目：内置同名服务应重新进入 bridge
    await syncMcpConfigToProxyAndReload({});
    expect(bridge.start.mock.calls.at(-1)?.[0]).toHaveProperty(
      "chrome-devtools",
    );
    expect(mcpProxyManager.getPersistentServers()).toHaveProperty(
      "chrome-devtools",
    );
    restoreDefaultBridgeMock();
  });

  it("代理配置目录被系统清理后，重新以 mkdtemp 建立私有目录", async () => {
    const { mcpProxyManager } = await import("./mcp");
    await mcpProxyManager.start();
    mcpProxyManager.setConfig({
      mcpServers: { time: { command: "npx", args: ["-y", "mcp-time"] } },
    });

    mcpProxyManager.getAgentMcpConfig();
    expect(mockMkdtempSync).toHaveBeenCalledTimes(1);

    // 模拟系统临时文件清理：仅该目录不存在
    const removedDir = path.join("/mock/tmp", "nuwax-mcp-configs-fixture");
    mockExistsSync.mockImplementation((p: unknown) => String(p) !== removedDir);
    mcpProxyManager.getAgentMcpConfig();
    expect(mockMkdtempSync).toHaveBeenCalledTimes(2);
  });

  it("bridge 中残留会话依赖服务时，会话仍使用自己展开后的配置", async () => {
    vi.doMock("./persistentMcpBridge", () => ({
      persistentMcpBridge: {
        start: vi.fn().mockResolvedValue(undefined),
        stop: vi.fn().mockResolvedValue(undefined),
        isRunning: vi.fn(() => true),
        getBridgeUrl: vi.fn(
          (name: string) => `http://127.0.0.1:12345/mcp/${name}`,
        ),
        isServerHealthy: vi.fn(() => true),
      },
    }));
    const { mcpProxyManager } = await import("./mcp");
    mcpProxyManager.markSessionDependentPersistentServers(["identity"]);
    await mcpProxyManager.start();

    mcpProxyManager.getAgentMcpConfig("chat", {
      identity: { command: "node", args: ["agent-123"], persistent: true },
      chrome: {
        command: "npx",
        args: ["-y", "chrome-devtools-mcp"],
        persistent: true,
      },
    });

    const entries = writtenServerEntries();
    expect(entries.identity).toMatchObject({
      command: "node",
      args: ["agent-123"],
    });
    expect(entries.identity).not.toHaveProperty("url");
    expect(entries.chrome).toMatchObject({
      url: "http://127.0.0.1:12345/mcp/chrome",
    });
    restoreDefaultBridgeMock();
  });

  it("discoverTools 对会话依赖的 persistent 服务不走 bridge，而用条目自身的配置", async () => {
    vi.doMock("./persistentMcpBridge", () => ({
      persistentMcpBridge: {
        start: vi.fn().mockResolvedValue(undefined),
        stop: vi.fn().mockResolvedValue(undefined),
        isRunning: vi.fn(() => true),
        getBridgeUrl: vi.fn(
          (name: string) => `http://127.0.0.1:12345/mcp/${name}`,
        ),
        isServerHealthy: vi.fn(() => true),
      },
    }));
    const discoverStdioMcpTools = vi.fn().mockResolvedValue(["list"]);
    vi.doMock("./discoverStdioMcpTools", () => ({ discoverStdioMcpTools }));
    const discoverRemoteMcpTools = vi.fn().mockResolvedValue(["remote"]);
    vi.doMock("./discoverRemoteMcpTools", () => ({ discoverRemoteMcpTools }));
    try {
      const { mcpProxyManager } = await import("./mcp");
      const { persistentMcpBridge } = await import("./persistentMcpBridge");
      mcpProxyManager.markSessionDependentPersistentServers(["identity"]);

      await expect(
        mcpProxyManager.discoverTools("identity", {
          mcpServers: {
            identity: {
              command: "node",
              args: ["agent-123"],
              persistent: true,
            },
          },
        }),
      ).resolves.toEqual(["list"]);

      expect(persistentMcpBridge.getBridgeUrl).not.toHaveBeenCalledWith(
        "identity",
      );
      expect(discoverRemoteMcpTools).not.toHaveBeenCalled();
      expect(discoverStdioMcpTools).toHaveBeenCalledWith(
        expect.objectContaining({ command: "node", args: ["agent-123"] }),
        expect.anything(),
      );
    } finally {
      vi.doUnmock("./discoverStdioMcpTools");
      vi.doUnmock("./discoverRemoteMcpTools");
      restoreDefaultBridgeMock();
    }
  });

  it("会话路径仍含未解析模板时按名字记录 warn（不输出取值）", async () => {
    const { mcpProxyManager } = await import("./mcp");
    const mockedLog = (await import("electron-log")).default as unknown as {
      warn: ReturnType<typeof vi.fn>;
    };
    await mcpProxyManager.start();

    mcpProxyManager.getAgentMcpConfig("chat", {
      tenant: {
        url: "https://example.com/mcp",
        headers: { Authorization: "${TENANT_TOKEN}" },
      },
    });

    const warnCalls = mockedLog.warn.mock.calls.filter((call) =>
      String(call[0]).includes("unresolved templates"),
    );
    expect(warnCalls).toHaveLength(1);
    expect(warnCalls[0][1]).toEqual(["tenant"]);
    expect(JSON.stringify(warnCalls)).not.toContain("TENANT_TOKEN");
  });
});

// ────────────────────────────────────────────────────────────────────────────
// markBridgeStarted — 修复：syncMcpConfigToProxyAndReload 重启 bridge 后同步 bridgeStarted
// ────────────────────────────────────────────────────────────────────────────
describe("markBridgeStarted — bridge 状态同步", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.doMock("./persistentMcpBridge", () => ({
      persistentMcpBridge: {
        start: vi.fn().mockResolvedValue(undefined),
        stop: vi.fn().mockResolvedValue(undefined),
        isRunning: vi.fn(() => false),
        getBridgeUrl: vi.fn(() => null),
        isServerHealthy: vi.fn(() => false),
      },
    }));
    vi.resetModules();
    mockExistsSync.mockReturnValue(true);
  });

  it("markBridgeStarted() 后，ensureBridgeStarted() 应跳过重复启动", async () => {
    const { mcpProxyManager } = await import("./mcp");
    // 通过同一 import 循环获取被 mock 替换的 persistentMcpBridge
    const { persistentMcpBridge: bridge } =
      await import("./persistentMcpBridge");

    // 首先把 cachedScriptPath 初始化（调用 start）
    await mcpProxyManager.start();

    // 注入 stdio server，使 ensureBridgeStarted 在没有标记时本该调用 bridge.start
    mcpProxyManager.setConfig({
      mcpServers: {
        time: { command: "/uv", args: ["tool", "run", "mcp-time"] },
      },
    });

    // 手动标记 bridge 已启动（模拟 syncMcpConfigToProxyAndReload 调用后的状态）
    mcpProxyManager.markBridgeStarted();

    // 此时 ensureBridgeStarted 应直接返回，不再调用 persistentMcpBridge.start
    const callsBefore = (bridge.start as ReturnType<typeof vi.fn>).mock.calls
      .length;
    await mcpProxyManager.ensureBridgeStarted();
    const callsAfter = (bridge.start as ReturnType<typeof vi.fn>).mock.calls
      .length;

    expect(callsAfter).toBe(callsBefore); // 没有额外的 start 调用
  });

  it("syncMcpConfigToProxyAndReload 配置未变化时 early-return 也应调用 markBridgeStarted()", async () => {
    const { mcpProxyManager, syncMcpConfigToProxyAndReload } =
      await import("./mcp");
    const { persistentMcpBridge: bridge } =
      await import("./persistentMcpBridge");

    await mcpProxyManager.start();

    const servers = {
      time: { command: "/uv", args: ["tool", "run", "mcp-time"] },
    };
    mcpProxyManager.setConfig({ mcpServers: servers });

    // 第一次同步：bridge.start 被调用，bridgeStarted 被标记
    await syncMcpConfigToProxyAndReload(servers);
    const callsAfterFirst = (bridge.start as ReturnType<typeof vi.fn>).mock
      .calls.length;

    // 第二次相同配置：进入 early-return 分支
    await syncMcpConfigToProxyAndReload(servers);
    const callsAfterSecond = (bridge.start as ReturnType<typeof vi.fn>).mock
      .calls.length;

    // bridge.start 不应被再次调用（配置未变化）
    expect(callsAfterSecond).toBe(callsAfterFirst);
    // bridgeStarted 仍然为 true，ensureBridgeStarted 应跳过
    const callsBeforeEnsure = (bridge.start as ReturnType<typeof vi.fn>).mock
      .calls.length;
    await mcpProxyManager.ensureBridgeStarted();
    expect((bridge.start as ReturnType<typeof vi.fn>).mock.calls.length).toBe(
      callsBeforeEnsure,
    );
  });

  it("stop() 后 markBridgeStarted 标志被重置，ensureBridgeStarted() 会重新启动", async () => {
    const { mcpProxyManager } = await import("./mcp");
    const { persistentMcpBridge: bridge } =
      await import("./persistentMcpBridge");

    await mcpProxyManager.start();
    mcpProxyManager.markBridgeStarted();

    // stop 应重置标志
    await mcpProxyManager.stop();

    // 记录 stop 后的调用次数
    const callsBefore = (bridge.start as ReturnType<typeof vi.fn>).mock.calls
      .length;

    // 注入一些 persistent server 使 ensureBridgeStarted 有服务可以启动
    mcpProxyManager.setConfig({
      mcpServers: {
        time: {
          command: "/uv",
          args: ["tool", "run", "mcp-time"],
          persistent: true,
        },
      },
    });
    await mcpProxyManager.ensureBridgeStarted();
    const callsAfter = (bridge.start as ReturnType<typeof vi.fn>).mock.calls
      .length;

    // stop 后 bridgeStarted 被重置，所以会再次调用 bridge.start
    expect(callsAfter).toBeGreaterThan(callsBefore);
  });
});

// ────────────────────────────────────────────────────────────────────────────
// PERF summary 日志：主日志 + perf 日志双写，且为单行 key=value
// ────────────────────────────────────────────────────────────────────────────
describe("McpProxy perf summary logging", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.doMock("./persistentMcpBridge", () => ({
      persistentMcpBridge: {
        start: vi.fn().mockResolvedValue(undefined),
        stop: vi.fn().mockResolvedValue(undefined),
        isRunning: vi.fn(() => false),
        getBridgeUrl: vi.fn(() => null),
        isServerHealthy: vi.fn(() => false),
      },
    }));
    vi.resetModules();
    mockExistsSync.mockReturnValue(true);
  });

  it("ensureBridgeStarted 输出单行 summary（no_persistent）", async () => {
    const { mcpProxyManager } = await import("./mcp");
    const mockedLog = (await import("electron-log")).default as unknown as {
      info: ReturnType<typeof vi.fn>;
    };

    await mcpProxyManager.start();
    mcpProxyManager.setConfig({ mcpServers: {} });
    await mcpProxyManager.ensureBridgeStarted();

    const infoLines = mockedLog.info.mock.calls.map((call) => String(call[0]));
    expect(
      infoLines.some(
        (line) =>
          line.includes("[McpProxy][perf] ensureBridge.summary") &&
          line.includes("branch=no_persistent") &&
          line.includes("elapsedMs="),
      ),
    ).toBe(true);
    expect(
      infoLines.some(
        (line) =>
          line.includes("[PERF] mcp.ensureBridge.summary") &&
          line.includes("branch=no_persistent"),
      ),
    ).toBe(true);
  });

  it("syncMcpConfigToProxyAndReload 输出 sync.lock/sync summary 到 PERF 通道", async () => {
    const { syncMcpConfigToProxyAndReload } = await import("./mcp");
    const mockedLog = (await import("electron-log")).default as unknown as {
      info: ReturnType<typeof vi.fn>;
    };

    await syncMcpConfigToProxyAndReload({});

    const infoLines = mockedLog.info.mock.calls.map((call) => String(call[0]));
    expect(
      infoLines.some(
        (line) =>
          line.includes("[PERF] mcp.sync.lock.summary") &&
          line.includes("lockWaitMs=") &&
          line.includes("runMs=") &&
          line.includes("totalMs="),
      ),
    ).toBe(true);
    expect(
      infoLines.some(
        (line) =>
          line.includes("[PERF] mcp.sync.summary") &&
          line.includes("branch=") &&
          line.includes("extractMs=") &&
          line.includes("prepareMs=") &&
          line.includes("setConfigMs=") &&
          line.includes("totalMs="),
      ),
    ).toBe(true);
  });
});

// ────────────────────────────────────────────────────────────────────────────
// getAgentMcpConfig — 修复：内容哈希替代 UUID，相同配置复用文件
// ────────────────────────────────────────────────────────────────────────────
describe("getAgentMcpConfig — 内容哈希临时文件", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.doMock("./persistentMcpBridge", () => ({
      persistentMcpBridge: {
        start: vi.fn().mockResolvedValue(undefined),
        stop: vi.fn().mockResolvedValue(undefined),
        isRunning: vi.fn(() => false),
        getBridgeUrl: vi.fn(() => null),
        isServerHealthy: vi.fn(() => false),
      },
    }));
    vi.resetModules();
    mockExistsSync.mockImplementation((p: unknown) => {
      // configDir 存在，config 文件首次不存在（触发写入）
      if (typeof p === "string" && p.endsWith(".json")) return false;
      return true;
    });
    mockWriteFileSync.mockClear();
  });

  it("相同配置两次调用应生成相同文件名（哈希稳定）", async () => {
    const { mcpProxyManager } = await import("./mcp");

    await mcpProxyManager.start();

    // 写入相同 MCP servers
    const servers = {
      time: { command: "/uv", args: ["tool", "run", "mcp-time"] },
    };
    mcpProxyManager.setConfig({ mcpServers: servers });

    // 第一次获取配置
    mcpProxyManager.getAgentMcpConfig();
    const firstWritePath = mockWriteFileSync.mock.calls[0]?.[0] as
      | string
      | undefined;
    mockWriteFileSync.mockClear();

    // 第二次获取配置
    mcpProxyManager.getAgentMcpConfig();
    const secondWritePath = mockWriteFileSync.mock.calls[0]?.[0] as
      | string
      | undefined;

    // 两次调用应写入相同路径（哈希稳定）
    expect(firstWritePath).toBeDefined();
    expect(secondWritePath).toBeDefined();
    expect(firstWritePath).toBe(secondWritePath);

    // 文件名格式应为 mcp-config-<serverName>-<16位hex>.json（拆分模式）
    if (firstWritePath) {
      const fileName = path.basename(firstWritePath);
      // 拆分模式：包含服务名 time
      expect(fileName).toMatch(/^mcp-config-time-[0-9a-f]{16}\.json$/);
    }
  });

  it("配置内容变化时文件名应不同（哈希随内容变化 — 用真实 MD5 验证）", async () => {
    // 此测试不调用 mcp 模块，直接验证 MD5 哈希的稳定性
    // 使用 vi.importActual 获取真实 crypto，绕过测试文件顶部对 crypto 的 mock
    const realCrypto = await vi.importActual<typeof import("crypto")>("crypto");

    const json1 = JSON.stringify({
      mcpServers: {
        time: { command: "/uv", args: ["tool", "run", "mcp-time"] },
      },
    });
    const json2 = JSON.stringify({
      mcpServers: {
        fetch: { command: "/uv", args: ["tool", "run", "mcp-fetch"] },
      },
    });

    const hash1 = realCrypto
      .createHash("md5")
      .update(json1)
      .digest("hex")
      .slice(0, 16);
    const hash2 = realCrypto
      .createHash("md5")
      .update(json2)
      .digest("hex")
      .slice(0, 16);

    // 不同内容 → 不同哈希 → 不同文件名 → detectConfigChange 不会误判
    expect(hash1).not.toBe(hash2);
    // 哈希格式应为 16 位小写 hex
    expect(hash1).toMatch(/^[0-9a-f]{16}$/);
    expect(hash2).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe("chrome-devtools-mcp 启动参数", () => {
  const BASE = [
    "@nuwax-ai/chrome-devtools-mcp@latest",
    "--ignore-default-chrome-arg=--enable-automation",
    "--chrome-arg=--disable-blink-features=AutomationControlled",
    "--maxTabs=10",
    "--no-usage-statistics",
  ];

  const CONTAINER = { isWindows: false, isMacOS: false, isRoot: true };
  const MAC = { isWindows: false, isMacOS: true, isRoot: false };
  const WIN = { isWindows: true, isMacOS: false, isRoot: false };
  const LINUX_DESKTOP = { isWindows: false, isMacOS: false, isRoot: false };

  it("所有平台都带反检测与 maxTabs 参数", async () => {
    const { buildChromeDevtoolsMcpArgs } = await import("./mcp");
    for (const ctx of [CONTAINER, MAC, WIN, LINUX_DESKTOP]) {
      const args = buildChromeDevtoolsMcpArgs(ctx);
      // 反检测：剔除 --enable-automation + 禁 AutomationControlled
      expect(args).toContain("--ignore-default-chrome-arg=--enable-automation");
      expect(args).toContain(
        "--chrome-arg=--disable-blink-features=AutomationControlled",
      );
      // 页面上限：不设则无限制，agent 只开不关会跨会话累积
      expect(args).toContain("--maxTabs=10");
    }
  });

  it("容器场景（root + Linux）追加 --no-sandbox 与 --disable-dev-shm-usage", async () => {
    const { buildChromeDevtoolsMcpArgs } = await import("./mcp");
    const args = buildChromeDevtoolsMcpArgs(CONTAINER);
    expect(args).toEqual([
      ...BASE,
      "--chrome-arg=--no-sandbox",
      "--chrome-arg=--disable-dev-shm-usage",
    ]);
  });

  it("Mac 不带容器适配参数（保留 Chromium 沙箱）", async () => {
    const { buildChromeDevtoolsMcpArgs } = await import("./mcp");
    expect(buildChromeDevtoolsMcpArgs(MAC)).toEqual(BASE);
    expect(buildChromeDevtoolsMcpArgs(MAC)).not.toContain(
      "--chrome-arg=--no-sandbox",
    );
  });

  it("Windows 不带容器适配参数", async () => {
    const { buildChromeDevtoolsMcpArgs } = await import("./mcp");
    expect(buildChromeDevtoolsMcpArgs(WIN)).toEqual(BASE);
  });

  it("Linux 非 root（桌面场景）也不带 --no-sandbox", async () => {
    const { buildChromeDevtoolsMcpArgs } = await import("./mcp");
    expect(buildChromeDevtoolsMcpArgs(LINUX_DESKTOP)).toEqual(BASE);
  });

  it("root 但非 Linux（理论场景）不带容器适配参数", async () => {
    const { buildChromeDevtoolsMcpArgs } = await import("./mcp");
    expect(
      buildChromeDevtoolsMcpArgs({
        isWindows: false,
        isMacOS: true,
        isRoot: true,
      }),
    ).toEqual(BASE);
  });

  it("DEFAULT_MCP_PROXY_CONFIG 的 chrome-devtools 用 npx -y 拉起且带 maxTabs", async () => {
    const { DEFAULT_MCP_PROXY_CONFIG } = await import("./mcp");
    const entry = DEFAULT_MCP_PROXY_CONFIG.mcpServers["chrome-devtools"];
    expect(entry).toBeDefined();
    // npx -y 按需下载：宿主机无需预装 chrome-devtools-mcp
    expect("command" in entry && entry.command).toBe("npx");
    if (!("args" in entry)) throw new Error("chrome-devtools 应为 stdio 类型");
    expect(entry.args[0]).toBe("-y");
    expect(entry.args).toContain("@nuwax-ai/chrome-devtools-mcp@latest");
    expect(entry.args).toContain("--maxTabs=10");
    expect(entry.persistent).toBe(true);
  });
});
