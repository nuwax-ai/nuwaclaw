import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({
  parseContextServers: vi.fn(),
  resolveRequestEngineParams: vi.fn(),
  resolveMcpServersForEngine: vi.fn(),
  buildEffectiveConfig: vi.fn(),
  syncMcpConfigToProxyAndReload: vi.fn(),
  markSessionDependentPersistentServers: vi.fn(),
  resolveChatEngineRegistryKey: vi.fn(() => "project-1"),
  perfDuration: vi.fn(),
  trace: vi.fn(),
}));

vi.mock("electron-log", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("electron", () => ({
  app: {
    getPath: vi.fn(() => "/mock/appdata"),
    getAppPath: vi.fn(() => "/mock/app"),
    isPackaged: false,
  },
  ipcMain: { on: vi.fn(), handle: vi.fn() },
}));
vi.mock("../intervention/approvalInterventionService", () => ({
  approvalInterventionService: { destroy: vi.fn() },
}));
vi.mock("../memory", () => ({
  memoryService: {
    isInitialized: vi.fn(() => false),
    ensureMemoryReadyForSession: vi.fn().mockResolvedValue(undefined),
  },
}));
vi.mock("./utils/buildModelConfig", () => ({ buildModelConfig: vi.fn() }));
vi.mock("./perf/perfEmitter", () => ({
  perfEmitter: { duration: h.perfDuration, point: vi.fn() },
}));
vi.mock("./perf/firstTokenTrace", () => ({
  firstTokenTrace: { trace: h.trace },
}));
vi.mock("./acp/isolatedHomePaths", () => ({
  pruneStaleProjectIsolatedHomes: vi.fn(),
  pruneOrphanEphemeralIsolatedHomes: vi.fn(),
  pruneProjectIsolatedHomeCaches: vi.fn(),
}));
vi.mock("../system/uvCacheMaintenance", () => ({
  maintainUvPackageCache: vi.fn(),
}));
vi.mock("../system/npmCacheMaintenance", () => ({
  maintainNpmPackageCache: vi.fn(),
}));
vi.mock("../system/mcpCacheWarmup", () => ({ warmupMcpNpxCache: vi.fn() }));
vi.mock("./acp/acpClient", () => ({
  loadAcpSdk: vi.fn().mockResolvedValue({}),
}));
vi.mock("./acp/acpEngine", () => ({ AcpEngine: vi.fn() }));
vi.mock("./requestConfigResolver", () => ({
  parseContextServers: h.parseContextServers,
  resolveRequestEngineParams: h.resolveRequestEngineParams,
  resolveMcpServersForEngine: h.resolveMcpServersForEngine,
  buildEffectiveConfig: h.buildEffectiveConfig,
}));
vi.mock("../computer/chatEngineKey", () => ({
  resolveChatEngineRegistryKey: h.resolveChatEngineRegistryKey,
}));
vi.mock("./configChangeDetector", () => ({
  detectEngineConfigChange: vi.fn(() => false),
}));
vi.mock("./engineEventForwarder", () => ({
  attachEngineEventForwarders: vi.fn(),
}));
vi.mock("../system/dependencies", () => ({
  default: { getAppDataDir: vi.fn(() => "/mock/appdata") },
  getAppEnv: vi.fn(() => ({})),
  getNodeBinPathWithFallback: vi.fn(() => "/mock/node"),
}));
vi.mock("../system/processRegistry", () => ({
  processRegistry: {
    killOrphans: vi.fn().mockResolvedValue(undefined),
    killAll: vi.fn().mockResolvedValue(undefined),
  },
}));
vi.mock("../system/workspaceAccessProbe", () => ({
  probeWorkspaceAccessWithPrompt: vi.fn(),
}));
vi.mock("../packages/mcp", () => ({
  syncMcpConfigToProxyAndReload: h.syncMcpConfigToProxyAndReload,
  mcpProxyManager: {
    markSessionDependentPersistentServers:
      h.markSessionDependentPersistentServers,
  },
}));

import { UnifiedAgentService } from "./unifiedAgent";

describe("UnifiedAgentService — MCP 会话模板", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.parseContextServers.mockResolvedValue({});
    h.resolveRequestEngineParams.mockReturnValue({
      requiredEngine: "nuwaxcode",
      resolvedEnv: { AGENT_ID: "agent-123", ANTHROPIC_API_KEY: "sk-resolved" },
      requestedModel: "model",
    });
    h.resolveMcpServersForEngine.mockResolvedValue({});
    h.buildEffectiveConfig.mockImplementation(({ freshMcpServers }) => ({
      engine: "nuwaxcode",
      workspaceDir: "",
      mcpServers: freshMcpServers,
    }));
    h.syncMcpConfigToProxyAndReload.mockResolvedValue(undefined);
  });

  it("passes session env to local MCP but keeps global sync raw", async () => {
    const svc = new UnifiedAgentService();
    const local = {
      context7: {
        command: "npx",
        args: ["-y", "@upstash/context7-mcp"],
        env: { AGENT_ID: "{env:AGENT_ID}", KEY: "${ANTHROPIC_API_KEY:-}" },
      },
      identity: {
        command: "node",
        args: ["${AGENT_ID:-unknown}"],
        env: { AGENT_ID: "${AGENT_ID:-}" },
        persistent: true,
      },
    };
    (svc as any).loadLocalMcpConfig = vi.fn().mockResolvedValue(local);
    (svc as any).getEngineForProject = vi.fn().mockReturnValue(null);
    const engine = { isReady: true, engineName: "nuwaxcode" };
    (svc as any).getOrCreateEngine = vi.fn().mockResolvedValue(engine);

    await svc.ensureEngineForRequest({
      request_id: "r",
      session_id: "s",
      project_id: "p",
      agent_config: {
        agent_server: {
          command: "nuwaxcode",
          env: {
            AGENT_ID: "{env:AGENT_ID}",
            ANTHROPIC_API_KEY: "{MODEL_PROVIDER_API_KEY}",
          },
        },
      },
    } as any);

    expect(h.resolveMcpServersForEngine).toHaveBeenCalledWith(
      expect.objectContaining({
        requestServers: expect.objectContaining({
          context7: expect.objectContaining({
            env: { AGENT_ID: "agent-123", KEY: "sk-resolved" },
          }),
          identity: expect.objectContaining({
            args: ["agent-123"],
            env: { AGENT_ID: "agent-123" },
            persistent: true,
          }),
        }),
      }),
    );
    expect(h.markSessionDependentPersistentServers).toHaveBeenCalledWith([
      "identity",
    ]);
    expect(h.syncMcpConfigToProxyAndReload).toHaveBeenCalledWith(
      expect.objectContaining({
        context7: expect.objectContaining({
          env: { AGENT_ID: "{env:AGENT_ID}", KEY: "${ANTHROPIC_API_KEY:-}" },
        }),
        identity: expect.objectContaining({
          args: ["${AGENT_ID:-unknown}"],
          env: { AGENT_ID: "${AGENT_ID:-}" },
          persistent: false,
        }),
      }),
    );
  });

  it("uses resolved env for platform MCP templates too", async () => {
    const svc = new UnifiedAgentService();
    (svc as any).loadLocalMcpConfig = vi.fn().mockResolvedValue({});
    (svc as any).getEngineForProject = vi.fn().mockReturnValue(null);
    (svc as any).getOrCreateEngine = vi
      .fn()
      .mockResolvedValue({ isReady: true, engineName: "nuwaxcode" });
    h.parseContextServers.mockResolvedValue({
      platform: {
        url: "https://example.com/mcp",
        headers: { "X-Key": "${ANTHROPIC_API_KEY}" },
      },
    });

    await svc.ensureEngineForRequest({
      request_id: "r",
      session_id: "s",
      project_id: "p",
      agent_config: {
        agent_server: {
          command: "nuwaxcode",
          env: { ANTHROPIC_API_KEY: "{MODEL_PROVIDER_API_KEY}" },
        },
      },
    } as any);

    expect(h.resolveMcpServersForEngine).toHaveBeenCalledWith(
      expect.objectContaining({
        requestServers: expect.objectContaining({
          platform: expect.objectContaining({
            headers: { "X-Key": "sk-resolved" },
          }),
        }),
      }),
    );
  });
});
