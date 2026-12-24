/**
 * AcpEngine — ACP protocol handler for claude-code & nuwaxcode.
 *
 * Both engines communicate via the Agent Client Protocol (NDJSON over stdin/stdout).
 * The only difference is the binary spawned:
 * - claude-code → claude-code-acp-ts
 * - nuwaxcode   → nuwaxcode acp
 */

import {
  readSessionFailureMeta,
  requestsNewSession,
  shouldFailTurn,
} from "./acpSessionFailure";
import {
  AcpSetupTimeoutError,
  getAcpSetupBudget,
  withAcpSetupTimeout,
} from "./acpSetupTimeout";
import { EventEmitter } from "events";
import * as os from "os";
import * as path from "path";
import * as fs from "fs";
import log from "electron-log";
import type { ChildProcess } from "child_process";
import { ACP_SESSION_CANCELLED_ERROR_CODE } from "@shared/constants";
import type { SandboxProcessConfig } from "@shared/types/sandbox";
import { getAcpEngineSandboxCapabilities } from "./sandbox/acpEngineSandbox";
import { resolveAcpSandboxProcessConfig } from "./sandbox/acpSandboxPolicy";
import { getBundledGitBashPath } from "@main/services/system/binaryLocator";
import {
  buildOpencodeSpawnConfig,
  describeOpencodeSandboxActive,
  resolveOpencodePermissionEnv,
  stripGuiMcpFromOpencodeConfigContent,
} from "./sandbox/opencodeAcpSpawnConfig";
import {
  modelsEquivalentForProvider,
  resolveOpenAICompatModel,
} from "./openAICompatRouting";
import {
  buildSessionModelSyncPlan,
  isAcpSessionModelSyncMethodNotFound,
  isSessionModelInSync,
  parseAcpCurrentModelId,
  resolveTargetModelForChat,
  normalizeModelSyncErrorMessage,
} from "./acpSessionModelSync";
import { normalizePromptErrorForDisplay } from "./acpPromptErrorNormalizer";
import {
  isPersistentIsolatedHome,
  type IsolatedHomeScope,
} from "./isolatedHomePaths";
import {
  createAcpConnection,
  getMcpTransportSnapshot,
  loadAcpSdk,
  resolveAcpBinary,
  type AcpClientSideConnection,
  type AcpClientHandler,
  type AcpSessionUpdate,
  type AcpPermissionRequest,
  type AcpPermissionResponse,
} from "./acpClient";
import {
  AcpTerminalManager,
  createTerminalManagerForSandbox,
} from "./acpTerminalManager";
import { AcpPermissionCoordinator } from "./permission/permissionCoordinator";
import {
  buildNewSessionParams,
  sanitizeMcpServersForLog,
  type NewSessionOpts,
} from "./acpNewSessionParams";
import {
  resolveSessionForChat,
  type SessionRestoredVia,
} from "./acpSessionSetup";
import {
  toErrorMessage,
  isPromptCancellation,
  createSessionCancelledError,
  isMcpReconnectFailure as isMcpReconnectFailureWith,
  executePromptWithRetry,
} from "./acpPromptRetry";
import {
  recordUserMessageToMemory,
  buildMemoryEnhancedPrompt,
} from "./acpChatMemory";
import { resolveCustomEngineDisplayName } from "../agentHelpers";
import { mapAcpUpdateToEvents } from "./acpUpdateMapper";
import type {
  AgentConfig,
  AgentEngineType,
  AcpSessionStatus,
  SdkSession,
  MessageWithParts,
  PromptOptions,
  AssistantMessage,
  TextPart,
} from "../types";
import type {
  AcpChatHttpResult,
  ComputerChatRequest,
  ComputerChatResponse,
  UnifiedSessionMessage,
  ModelProviderConfig,
  ToolApprovalRuleInput,
} from "@shared/types/computerTypes";
import { redactForLog, redactStringForLog } from "../../utils/logRedact";
import {
  killProcessTree,
  killProcessTreeGraceful,
} from "../../utils/processTree";
import { processRegistry } from "../../system/processRegistry";
import { t } from "../../i18n";
import type { DetailedSession } from "@shared/types/sessions";
import { ACP_ABORT_TIMEOUT } from "@shared/constants";
import { APP_DATA_DIR_NAME } from "../../constants";
import { perfEmitter } from "../perf/perfEmitter";
import { firstTokenTrace } from "../perf/firstTokenTrace";
import { resolveEffectiveMode, type AcpMode } from "@shared/types/acpMode";
import {
  approvalInterventionService,
  isComputerPermissionResolveRequest,
  toComputerPermissionProgressData,
} from "../../intervention";
import {
  normalizePermissionGatedToolUpdate,
  type PermissionGatedToolInputCache,
} from "./permission/permissionGatedToolUpdate";
import type {
  NotifyResolvedRequest,
  NotifyResolvedResponse,
  ComputerNotifyResolvedRequest,
} from "@shared/types/intervention";
import { safeStringify } from "../utils/safeStringify";
import { restoreFlowagentsSessions } from "../../computer/flowagentsSessionPersistence";
import {
  chatDispatchCoordinator,
  type ChatDispatchContext,
} from "../../computer/chatDispatchCoordinator";
import {
  formatAcpLoadError,
  snapshotOpencodePersistence,
} from "./opencodeSessionDiagnostics";
import { computeOpencodePermissionBridgeKey } from "./permission/opencodePermissionBridge";

/** AcpEngine.init() 返回结果 */
export interface EngineInitResult {
  ok: boolean;
  error?: string;
}

const MCP_RETRY_DELAY_MS = 1200;
const MCP_RECONNECT_WINDOW_MS = 4000;
// Claude Code 的 session/new 会在 MCP 子进程完成 tools/list 前返回。
// 首条 prompt 若立即发出，模型会在工具快照尚未包含慢启动的 npx MCP 时开始运行。
// 实测 OpenUI MCP 在已命中 npx 缓存时仍需约 2.2 秒完成工具发现，因此为
// Claude Code 新会话统一保留 3 秒预热窗口；后续复用会话不重复等待。
const CLAUDE_MCP_FIRST_PROMPT_WARMUP_DELAY_MS = 3000;
// 该文案会透传到上层调用方/界面，必须走 i18n，避免在非英文语言下出现硬编码英文提示。
// 使用函数延迟求值，避免模块加载时 t() 在 initI18n() 之前执行
function getMcpReconnectPromptMessage(): string {
  return t("Claw.Errors.mcpReconnectRetryLater");
}
const NUWAX_MCP_INIT_POLICY_DEFAULT: NonNullable<
  PromptOptions["mcpInitPolicy"]
> = "non_blocking";
const NUWAX_MCP_INIT_TIMEOUT_MS_DEFAULT = 500;

interface AcpSession {
  id: string;
  title?: string;
  acpSessionId?: string;
  /** Session working directory (ACP newSession cwd). */
  cwd?: string;
  createdAt: number;
  status: AcpSessionStatus;
  mcpServerCount?: number;
  projectId?: string;
  lastActivity?: number;
  openLongMemory?: boolean; // 记忆开关，用于事件处理器判断
  memoryModel?: string; // 记忆处理使用的模型名（来自 model_provider.default_model）
  /** session/resume 返回的初始 mode，chat 同步后清除 */
  resumedModeState?: { currentModeId?: string } | null;
  /** session/load|resume 返回的当前模型，chat 同步后继续作为运行时 hint 使用 */
  resumedModelId?: string | null;
  /** 上次与本地权限协调器对齐的 agent_mode（ask/yolo），不是引擎 ACP session mode */
  acpCurrentModeId?: AcpMode;
  /** 上次与 ACP Agent 对齐的 model（仅运行时跟踪，不做持久化） */
  acpCurrentModelId?: string | null;
}

// Session counter removed — ACP protocol UUID is used as canonical session.id

export class AcpEngine extends EventEmitter {
  private config: AgentConfig | null = null;
  private _ready = false;
  private acpConnection: AcpClientSideConnection | null = null;
  private acpProcess: ChildProcess | null = null;
  private isolatedHome: string | null = null;
  private isolatedHomeScope: IsolatedHomeScope | null = null;
  /** 🔧 FIX: Store cleanup function to properly dispose of event listeners */
  private processCleanup: (() => void) | null = null;
  /** Sandbox resource cleanup (temp profiles, etc.) */
  private sandboxCleanup: (() => void) | null = null;
  /** Terminal manager for ACP terminal/* methods (per-command sandboxing) */
  private terminalManager: AcpTerminalManager | null = null;
  /** Stored sandbox config for use in createSession (MCP Bash injection) */
  private storedSandboxConfig: SandboxProcessConfig | null = null;
  /** ACP initialize 返回的 agentCapabilities，用于 session/resume 决策 */
  private agentCapabilities: Record<string, unknown> | null = null;
  private sessions = new Map<string, AcpSession>();
  /** session/update 可能在 newSession 完成注册前到达，避免丢弃早期事件 */
  private pendingNewSessionRegistration = false;
  /** loadSession 历史 replay 期间不向 SSE 转发 */
  private suppressSessionReplayFor = new Set<string>();
  private pendingLoadSessionRegistration = false;
  private permissionGatedToolRawInputs = new Map<
    string,
    PermissionGatedToolInputCache
  >();
  /** 权限决策链与权限会话状态（决策逻辑见 permission/permissionCoordinator.ts） */
  private readonly permissions: AcpPermissionCoordinator;
  /**
   * 桥接到 OPENCODE_CONFIG_CONTENT.permission 的 tool_approval_rules（仅 ask 规则）。
   * 在 init / chat 前 reinit 时写入 spawn 配置。
   */
  private opencodePermissionBridgeRules: ToolApprovalRuleInput[] | undefined;
  private opencodePermissionBridgeKey = "";

  setEffectiveMode(acpSessionId: string, mode: AcpMode): void {
    this.permissions.setEffectiveMode(acpSessionId, mode);
  }

  /**
   * 将业务侧 agent_mode（ask/yolo）同步到本地权限协调器。
   *
   * 注意：不要与 ACP `session/set_mode` 搞混。
   * - agent_mode：控制本端对 `session/request_permission` 的审批策略
   *   （ask 弹窗 / yolo 自动放行），见 permissionCoordinator
   * - 引擎 ACP session mode：由 Agent 自行默认（如 claude 的 default/auto/plan），
   *   调用时保持引擎默认，不把 ask/yolo 当成 modeId 下发（OpenCode 无此 mode，
   *   claude 也不认 ask/yolo）
   */
  private syncSessionModeForChat(
    acpSessionId: string,
    targetMode: AcpMode,
  ): void {
    const session = this.sessions.get(acpSessionId);
    const previous = this.permissions.getEffectiveMode(acpSessionId);
    this.setEffectiveMode(acpSessionId, targetMode);
    if (session) {
      // 仅跟踪本地权限 mode，不是引擎 ACP mode
      session.acpCurrentModeId = targetMode;
    }
    if (previous !== targetMode) {
      log.info(
        `${this.logTag} agent_mode for permission: ${previous} → ${targetMode} (no ACP session/set_mode)`,
      );
    }
  }

  /**
   * OpenCode 会在 loadSession 后继续沿用历史 session 绑定的模型。
   * 当请求侧已切换 model_provider 时，需要在 prompt 前显式把 session model
   * 对齐到当前请求模型，否则会出现 ProviderModelNotFound / service failure。
   */
  private async syncSessionModelForChat(
    acpSessionId: string,
    targetModelId: string | null,
    currentEngineModelHint?: string | null,
  ): Promise<void> {
    const session = this.sessions.get(acpSessionId);
    const plan = buildSessionModelSyncPlan({
      targetModelId,
      currentEngineModelHint,
      session,
      supportsDedicatedModelSync:
        !!this.acpConnection?.unstable_setSessionModel,
      supportsConfigOptionSync: !!this.acpConnection?.setSessionConfigOption,
    });
    if (!plan) return;

    if (plan.kind === "noop") {
      if (session) {
        session.acpCurrentModelId = plan.currentModelId;
      }
      return;
    }

    if (plan.kind === "error") {
      throw new Error(plan.message);
    }

    const connection = this.acpConnection;
    if (!connection) {
      throw new Error("AcpEngine not initialized");
    }

    try {
      if (plan.method === "unstable_setSessionModel") {
        await connection.unstable_setSessionModel?.({
          sessionId: acpSessionId,
          modelId: plan.targetModelId,
        });
        log.info(
          `${this.logTag} setSessionModel: ${plan.currentModelId || "(unknown)"} → ${plan.targetModelId}`,
        );
      } else {
        await connection.setSessionConfigOption?.({
          sessionId: acpSessionId,
          configId: "model",
          value: plan.targetModelId,
        });
        log.info(
          `${this.logTag} setSessionConfigOption(model): ${plan.currentModelId || "(unknown)"} → ${plan.targetModelId}`,
        );
      }
    } catch (err) {
      log.warn(
        `${this.logTag} session model sync failed (${plan.currentModelId || "(unknown)"} → ${plan.targetModelId}):`,
        err,
      );
      // Agent 未实现 model sync RPC（Method not found）或拒绝其参数（Invalid params，
      // 如 部分 Harness 版本不接受 configId=model 的 set_config_option）时继续 prompt
      // （模型由 spawn env NUWAX_MODEL 注入）；勿虚标 acpCurrentModelId。
      const isInvalidParams =
        err &&
        typeof err === "object" &&
        (err as { code?: unknown }).code === -32602;
      if (
        isAcpSessionModelSyncMethodNotFound(err, plan.method) ||
        isInvalidParams
      ) {
        log.info(
          `${this.logTag} Agent rejected ${plan.method} (${isInvalidParams ? "Invalid params" : "not implemented"}); continuing with env-injected model (session model state unchanged)`,
        );
        return;
      }
      throw err;
    }

    if (session) {
      session.acpCurrentModelId = plan.targetModelId;
      session.resumedModelId = plan.targetModelId;
    }
  }

  /**
   * 引擎 session/new|load|resume 返回的 modes 是 Agent 自己的 ACP session mode
   * （如 default/auto/plan），与业务 agent_mode（ask/yolo）无关，禁止写入本地权限 mode。
   */
  private applyAcpModeFromRpc(
    _session: AcpSession,
    _modes: { currentModeId?: string } | null | undefined,
  ): void {
    // no-op：权限 mode 只由 chat 请求的 agent_mode → syncSessionModeForChat 设置
    void _session;
    void _modes;
  }

  private activePromptSessions = new Set<string>();
  private activePromptRejects = new Map<string, (reason: Error) => void>();
  /** 递增世代号，防止被 abort/新 chat 顶替的旧 prompt finally 误清新轮次状态 */
  private promptTurnBySession = new Map<string, number>();
  private logTag: string;

  private readonly _engineName: string;
  /** ACP initialize 返回的 agentInfo.name，用于自定义下发引擎的会话列表展示 */
  private _acpAgentName: string | null = null;
  /** 最近一次 init 耗时（ms），供 [startup.diag] 汇总 */
  private lastInitMs: number | null = null;
  /** 最近一次 session/new 诊断，供 [startup.diag] 汇总 */
  private lastNewSessionDiag: {
    createMs: number;
    mcpCount: number;
    mcpNames: string[];
  } | null = null;

  constructor(engineName: string = "claude-code") {
    super();
    this._engineName = engineName;
    this.logTag = `[AcpEngine:${engineName}]`;
    this.permissions = new AcpPermissionCoordinator(this.logTag);
  }

  get isReady(): boolean {
    return this._ready && this.acpConnection !== null;
  }

  /** Engine type (claude-code | nuwaxcode), used by UnifiedAgent for provider detection */
  get engineName(): AgentEngineType {
    return this._engineName as AgentEngineType;
  }

  /**
   * 会话列表展示名：内置引擎返回 undefined（由 UI 走 i18n）；
   * 自定义下发引擎返回 ACP agentInfo.name / agent_id / command 文件名。
   */
  getEngineDisplayName(): string | undefined {
    if (!this.config?.customEngineCommand) return undefined;
    return resolveCustomEngineDisplayName({
      acpAgentName: this._acpAgentName,
      agentId: this.config.customAgentId,
      customCommand: this.config.customEngineCommand,
    });
  }

  /** Number of active sessions in this engine */
  get sessionCount(): number {
    return this.sessions.size;
  }

  /** Get the current engine configuration */
  get currentConfig(): AgentConfig | null {
    return this.config;
  }

  /** The sandbox strictness mode used when this engine was initialized */
  get sandboxMode(): string {
    return this.storedSandboxConfig?.mode ?? "compat";
  }

  /**
   * 更新引擎配置（复用预热引擎时调用，确保 mcpServers 等与本请求的 effectiveConfig 一致，
   * 否则 createSession 会使用 init 时的旧 MCP 配置，导致动态 context_servers 不生效）。
   */
  updateConfig(config: AgentConfig): void {
    this.config = config;
  }

  getActivePromptCount(): number {
    return this.activePromptSessions.size;
  }

  // 错误分类与重试逻辑见 acpPromptRetry.ts；此处为绑定引擎上下文的薄封装。

  private isMcpReconnectFailure(errorMsg: string): boolean {
    return isMcpReconnectFailureWith(errorMsg, {
      // 与 sandboxCaps 一致：自定义 agent 即使 engineName fallback 为 nuwaxcode 也不走 OpenCode 重试语义
      isOpencodeEngine: this.sandboxCaps.usesOpencodeSpawnConfig,
      acpProcess: this.acpProcess,
      reconnectWindowMs: MCP_RECONNECT_WINDOW_MS,
    });
  }

  private buildPromptMeta(
    opts?: PromptOptions,
  ): Record<string, unknown> | undefined {
    const meta: Record<string, unknown> = {};
    if (opts?.messageID) {
      meta.requestId = opts.messageID;
      meta.request_id = opts.messageID;
    }
    if (this.sandboxCaps.usesOpencodeSpawnConfig) {
      const policy = opts?.mcpInitPolicy ?? NUWAX_MCP_INIT_POLICY_DEFAULT;
      if (policy) {
        meta.mcpInitPolicy = policy;
      }
      const timeoutMs =
        opts?.mcpInitTimeoutMs ?? NUWAX_MCP_INIT_TIMEOUT_MS_DEFAULT;
      if (
        typeof timeoutMs === "number" &&
        Number.isFinite(timeoutMs) &&
        timeoutMs >= 0
      ) {
        meta.mcpInitTimeoutMs = Math.floor(timeoutMs);
      }
    }
    return Object.keys(meta).length > 0 ? meta : undefined;
  }

  private async sleep(ms: number): Promise<void> {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, ms);
    });
  }

  private getEnabledContextServerNames(
    contextServers?: Record<string, { enabled?: boolean } | undefined>,
  ): string[] {
    if (!contextServers) return [];
    return Object.keys(contextServers).filter(
      (name) => contextServers[name]?.enabled !== false,
    );
  }

  private shouldDelayMcpFirstPrompt(params: {
    isNewSession: boolean;
    mcpServerCount: number;
  }): boolean {
    if (!params.isNewSession) return false;
    if (this.engineName !== "claude-code") return false;
    if (params.mcpServerCount <= 0) return false;
    return true;
  }

  private async waitForMcpFirstPromptWarmupIfNeeded(params: {
    sessionId: string;
    requestId?: string;
    isNewSession: boolean;
    mcpServerCount: number;
    contextServerNames: string[];
  }): Promise<void> {
    const shouldWait = this.shouldDelayMcpFirstPrompt({
      isNewSession: params.isNewSession,
      mcpServerCount: params.mcpServerCount,
    });

    log.debug(`${this.logTag} [DEBUG] MCP first prompt warmup decision`, {
      sessionId: params.sessionId,
      requestId: params.requestId,
      shouldWait,
      sandboxEnabled: this.storedSandboxConfig?.enabled === true,
      sandboxMode: this.storedSandboxConfig?.mode ?? "(none)",
      mcpServerCount: params.mcpServerCount,
      contextServerNames: params.contextServerNames,
      waitMs: shouldWait ? CLAUDE_MCP_FIRST_PROMPT_WARMUP_DELAY_MS : 0,
    });

    if (!shouldWait) return;

    const startedAt = Date.now();
    log.debug(`${this.logTag} [DEBUG] MCP first prompt warmup wait start`, {
      sessionId: params.sessionId,
      requestId: params.requestId,
      waitMs: CLAUDE_MCP_FIRST_PROMPT_WARMUP_DELAY_MS,
    });
    await this.sleep(CLAUDE_MCP_FIRST_PROMPT_WARMUP_DELAY_MS);
    log.debug(`${this.logTag} [DEBUG] MCP first prompt warmup wait done`, {
      sessionId: params.sessionId,
      requestId: params.requestId,
      waitMs: Date.now() - startedAt,
    });
  }

  private lifecycleEpoch = 0;
  private readonly harnessSessionSetups = new Map<
    string,
    ReturnType<typeof resolveSessionForChat>
  >();

  private get usesHarness(): boolean {
    return (
      this.engineName === "nuwax-harness" && !this.config?.customEngineCommand
    );
  }

  private async recycleHarnessAfterTimeout(
    error: AcpSetupTimeoutError,
  ): Promise<void> {
    const config = this.config;
    if (
      !config ||
      this.activePromptSessions.size > 0 ||
      this.harnessSessionSetups.size > 1
    ) {
      throw error;
    }
    log.warn(`${this.logTag} Recycling Harness after ${error.message}`);
    const epoch = this.lifecycleEpoch;
    await this.destroy();
    if (this.lifecycleEpoch !== epoch + 1) {
      throw new Error("Harness was stopped during session recovery");
    }
    const result = await this.init(config);
    if (!result.ok) throw new Error(result.error || "Harness restart failed");
  }

  private get sandboxCaps() {
    // 自定义下发 agent（如 command=node + bundle.mjs）不是 OpenCode 引擎。
    // mapAgentCommand 失败时 requiredEngine 会 fallback 到 nuwaxcode，
    // 若仍按 engineName 取 caps，会错误注入 OPENCODE_CONFIG_CONTENT。
    if (this.config?.customEngineCommand) {
      return getAcpEngineSandboxCapabilities("__custom_agent__");
    }
    return getAcpEngineSandboxCapabilities(this.engineName);
  }

  private isStrictSandboxActiveForEngine(): boolean {
    return (
      this.sandboxCaps.supportsStrictSessionGuard &&
      this.storedSandboxConfig?.enabled === true &&
      this.storedSandboxConfig.mode === "strict"
    );
  }

  private async authenticateHarnessWithEnv(
    connection: AcpClientSideConnection,
  ): Promise<void> {
    const methodId = "api-key";
    if (typeof connection.authenticate !== "function") {
      log.warn(
        `${this.logTag} ACP connection does not expose authenticate(); env API key may not be activated`,
      );
      return;
    }

    // 鉴权激活失败不阻断 init：模型 provider 已随 spawn env 下发，
    // accountLogin 失败时让引擎继续起，真实错误留到会话层暴露。
    try {
      await connection.authenticate({ methodId });
      log.info(`${this.logTag} ACP env auth activated`, { methodId });
    } catch (err) {
      log.warn(
        `${this.logTag} ACP env auth activate failed (continuing):`,
        err instanceof Error ? err.message : err,
      );
    }
  }

  /** Get the PID of the underlying ACP process (for process registry) */
  getProcessPid(): number | undefined {
    return this.acpProcess?.pid;
  }

  // === Lifecycle ===

  async init(config: AgentConfig): Promise<EngineInitResult> {
    const initEpoch = this.lifecycleEpoch;
    const timer = perfEmitter.start();
    firstTokenTrace.trace("acp.init.start", { engine: this.engineName });
    this.config = config;
    const envModel = config.env?.OPENCODE_MODEL || config.env?.ANTHROPIC_MODEL;
    log.info(`${this.logTag} 🚀 Init config`, {
      engine: this.engineName,
      config_model: config.model || "(not set)",
      env_model: envModel || "(not set)",
      baseUrl: config.baseUrl || "(default)",
      apiKey_set: !!config.apiKey,
      workspaceDir: config.workspaceDir,
      env_keys: config.env ? Object.keys(config.env) : [],
      mcpServers: config.mcpServers ? Object.keys(config.mcpServers) : [],
    });
    try {
      const configTimer = perfEmitter.start();

      // Resolve binary path and args for the engine type
      // For custom agents, use customEngineCommand; otherwise use engineName
      const resolveEngine = config.customEngineCommand || this.engineName;
      const {
        binPath,
        binArgs: resolvedBinArgs,
        isNative,
        harnessEnginePath,
        harnessAdapterVersion,
      } = resolveAcpBinary(resolveEngine);
      // For custom agents, append agent_server.args as spawn arguments
      const binArgs = config.customEngineArgs
        ? [...resolvedBinArgs, ...config.customEngineArgs]
        : resolvedBinArgs;

      // For nuwaxcode: inject config via OPENCODE_CONFIG_CONTENT env var
      const spawnEnv = { ...(config.env || {}) };

      if (this.sandboxCaps.usesOpencodeSpawnConfig) {
        spawnEnv.OPENCODE_PERMISSION = resolveOpencodePermissionEnv(
          spawnEnv.OPENCODE_PERMISSION,
        );
      }

      // Resolve sandbox policy early (OpenCode spawn config + process wrap + createSession).
      const sandboxResolved = await resolveAcpSandboxProcessConfig(
        config.workspaceDir,
        this.logTag,
      );
      if (sandboxResolved.unavailable) {
        throw sandboxResolved.unavailable;
      }
      const sandboxConfig = sandboxResolved.config;

      if (this.sandboxCaps.usesOpencodeSpawnConfig) {
        // MCP 只走 ACP session/new 的 mcpServers，不再写入 OPENCODE_CONFIG_CONTENT.mcp。
        // 旧「双路径」会让引擎 Instance 初始化先连一遍 cfg.mcp，registerMcpServers
        // 再 mcp.add 一遍；坏远程 MCP 各卡 ~20s → session/new 合计 ~40s。
        const { configObj, sandboxApply: opencodeSandboxApply } =
          buildOpencodeSpawnConfig({
            model: config.model,
            sandboxConfig,
            workspaceDir: config.workspaceDir,
            gitBashPath: getBundledGitBashPath() || undefined,
            toolApprovalRules: this.opencodePermissionBridgeRules,
            applySandbox: (opts) =>
              this.sandboxCaps.applyOpencodeSpawnSandbox(opts),
          });

        this.opencodePermissionBridgeKey = computeOpencodePermissionBridgeKey(
          this.opencodePermissionBridgeRules,
        );

        spawnEnv.OPENCODE_CONFIG_CONTENT = JSON.stringify(configObj);
        if (
          opencodeSandboxApply?.opencodeSandboxConfigInjected &&
          configObj.sandbox
        ) {
          spawnEnv.NUWAX_AGENT_SANDBOX_CONFIG = JSON.stringify(
            configObj.sandbox,
          );
        }
        const effectivePerm = configObj.permission as Record<string, string>;
        const injectedShell =
          typeof configObj.shell === "string" ? configObj.shell : undefined;
        log.info(
          `${this.logTag} 🔌 OpenCode ACP config injected (OPENCODE_CONFIG_CONTENT)`,
          {
            engine: this.engineName,
            // ACP session/new 仍会带上这些 server；此处仅表示未写入 CONFIG.mcp
            mcp_injection: "disabled (acp session/new only)",
            mcp_servers_via_acp: config.mcpServers
              ? Object.keys(config.mcpServers)
              : [],
            permission: effectivePerm,
            permission_bridge_key: this.opencodePermissionBridgeKey || "(none)",
            sandbox_active: describeOpencodeSandboxActive(opencodeSandboxApply),
            opencode_shell: injectedShell ?? "(default)",
            opencode_shell_injected: Boolean(injectedShell),
          },
        );
        if (!injectedShell && process.platform === "win32") {
          log.warn(
            `${this.logTag} Bundled Git Bash not found; OPENCODE_CONFIG_CONTENT.shell not injected. Run npm run prepare:git to avoid Windows .sh open-with dialog in nuwaxcode bash tool.`,
          );
        }
        if (opencodeSandboxApply) {
          if (opencodeSandboxApply.opencodeSandboxConfigInjected) {
            log.info(
              `${this.logTag} OPENCODE sandbox config injected (engine=${this.engineName}, v${opencodeSandboxApply.engineVersion})`,
            );
          } else {
            log.info(
              `${this.logTag} OpenCode ACP compat sandbox (engine=${this.engineName}, v${opencodeSandboxApply.engineVersion ?? "?"}): helper serve + sandboxed-bash/fs MCP`,
              {
                builtinBashDenied: opencodeSandboxApply.builtinBashDenied,
                builtinEditDenied: opencodeSandboxApply.builtinEditDenied,
              },
            );
          }
        }
      }

      // Spawn ACP binary and create ClientSideConnection
      configTimer.end("acp.init.config", { engine: this.engineName });

      // GUI MCP (gui-agent) and sandbox are mutually exclusive for now.
      if (this.sandboxCaps.usesOpencodeSpawnConfig && sandboxConfig?.enabled) {
        stripGuiMcpFromOpencodeConfigContent(spawnEnv, this.logTag);
      }

      // Create Terminal Manager for per-command sandboxing via ACP Terminal API.
      // claude-code-acp-ts uses terminal/create for bash execution.
      // On Windows, this routes through nuwax-sandbox-helper.exe run.
      // On macOS/Linux, commands are executed directly.
      this.terminalManager = createTerminalManagerForSandbox(
        sandboxConfig,
        this.logTag,
      );

      // Store sandbox config for use in createSession (MCP Bash injection)
      this.storedSandboxConfig = sandboxConfig ?? null;

      // Build ACP client handler AFTER terminalManager is initialized
      // so that getClientHandlers() spread includes terminal methods.
      const clientHandler = this.buildClientHandler();

      const spawnTimer = perfEmitter.start();
      const {
        connection,
        process: proc,
        isolatedHome,
        cleanup,
        sandboxCleanup: acpSandboxCleanup,
        harnessApiKeyAuth,
      } = await createAcpConnection(
        {
          binPath,
          binArgs,
          isNative,
          harnessEnginePath,
          harnessAdapterVersion,
          workspaceDir: config.workspaceDir,
          apiKey: config.apiKey,
          baseUrl: config.baseUrl,
          model: config.model,
          apiProtocol: config.apiProtocol,
          env: spawnEnv,
          engineType: this.engineName,
          purpose: config.purpose ?? "engine",
          sandbox: sandboxConfig,
          isolatedHomeScope: config.__isolatedHomeScope,
        },
        clientHandler,
      );

      spawnTimer.end("acp.init.spawn", { engine: this.engineName });

      if (this.lifecycleEpoch !== initEpoch) {
        try {
          cleanup();
          if (proc.pid) {
            processRegistry.unregister(proc.pid);
            await killProcessTreeGraceful(proc.pid, 5000);
          } else {
            proc.kill();
          }
          acpSandboxCleanup?.();
          if (isolatedHome && !isPersistentIsolatedHome(isolatedHome)) {
            fs.rmSync(isolatedHome, { recursive: true, force: true });
          }
        } catch (error) {
          log.warn(
            `${this.logTag} Could not clean up superseded ACP setup`,
            error,
          );
        }
        return {
          ok: false,
          error: "ACP process was stopped during initialization",
        };
      }

      this.acpConnection = connection;
      this.acpProcess = proc;
      this.isolatedHome = isolatedHome;
      this.isolatedHomeScope = config.__isolatedHomeScope ?? null;
      this.processCleanup = cleanup; // 🔧 FIX: Store cleanup function
      this.sandboxCleanup = acpSandboxCleanup ?? null;

      // Handle process exit
      proc.on("exit", (code, signal) => {
        const exitPid = proc.pid;
        log.info(`${this.logTag} ACP process exited`, { code, signal });
        // Unregister from process registry
        if (exitPid) {
          processRegistry.unregister(exitPid);
          // Kill remaining child processes (MCP proxy + MCP servers).
          // The parent ACP process is already dead, but children may still be alive.
          // Use killProcessTree which handles both process group kill and
          // recursive descendant kill (for when detached didn't create a new PGID).
          killProcessTree(exitPid, "SIGTERM").catch(() => {});
        }
        if (this._ready) {
          this._ready = false;
          this.acpConnection = null;
          this.acpProcess = null;

          // Reject all active prompts so they don't hang
          for (const [, reject] of this.activePromptRejects) {
            reject(new Error(`ACP process exited unexpectedly (code=${code})`));
          }
          this.activePromptRejects.clear();

          this.emit(
            "error",
            new Error(`ACP process exited unexpectedly (code=${code})`),
          );
        }
      });

      // Initialize ACP protocol handshake
      const handshakeTimer = perfEmitter.start();
      const acp = await loadAcpSdk();
      const handshake = async () => {
        const result = await connection.initialize({
          protocolVersion: acp.PROTOCOL_VERSION,
          clientCapabilities: { terminal: true },
        });
        // authenticate 会清空适配器从环境注入的网关配置，仅直连时调用。
        if (harnessApiKeyAuth && this.lifecycleEpoch === initEpoch) {
          await this.authenticateHarnessWithEnv(connection);
        }
        return result;
      };
      const initResult = await (this.usesHarness
        ? withAcpSetupTimeout(
            handshake(),
            "ACP initialize",
            getAcpSetupBudget("handshakeHardMs"),
          )
        : handshake());
      if (
        this.acpConnection !== connection ||
        this.lifecycleEpoch !== initEpoch
      ) {
        return {
          ok: false,
          error: "ACP process was stopped during initialization",
        };
      }

      handshakeTimer.end("acp.init.handshake", { engine: this.engineName });

      // 记录 ACP 侧自报的 agent 名称，供自定义引擎在会话列表展示
      const acpAgentName = initResult.agentInfo?.name?.trim();
      if (acpAgentName) {
        this._acpAgentName = acpAgentName;
        log.info(`${this.logTag} ACP agentInfo.name=${acpAgentName}`);
      }

      log.info(`${this.logTag} ACP initialized`, {
        protocolVersion: initResult.protocolVersion,
        agentCapabilities: initResult.agentCapabilities,
        agentInfoName: acpAgentName || undefined,
      });

      this.agentCapabilities =
        (initResult.agentCapabilities as Record<string, unknown> | undefined) ??
        null;

      this._ready = true;
      this.emit("ready");
      this.lastInitMs = timer.end("acp.init.total", {
        engine: this.engineName,
      });
      firstTokenTrace.trace("acp.init.ready", { engine: this.engineName });
      return { ok: true };
    } catch (error) {
      const reason =
        error instanceof Error
          ? error.message
          : typeof error === "object"
            ? safeStringify(error)
            : String(error);
      log.error(`${this.logTag} Init failed:`, error);
      firstTokenTrace.trace(
        "acp.init.failed",
        { engine: this.engineName },
        { error: reason },
      );
      // Ensure spawned process is cleaned up on init failure.
      if (this.lifecycleEpoch === initEpoch) {
        await this.destroy().catch(() => {});
        if (this.listenerCount("error") > 0) {
          this.emit(
            "error",
            error instanceof Error ? error : new Error(String(error)),
          );
        }
      }
      return { ok: false, error: reason };
    }
  }

  async destroy(): Promise<void> {
    this.lifecycleEpoch++;
    this._ready = false;
    // Cancel this engine's sessions and approvals.
    for (const [, session] of this.sessions) {
      if (session.acpSessionId) {
        approvalInterventionService.cancelByAcpSession(session.acpSessionId);
      }
      if (session.acpSessionId && this.activePromptSessions.has(session.id)) {
        try {
          await this.acpConnection?.cancel({ sessionId: session.acpSessionId });
        } catch (e) {
          log.warn(`${this.logTag} Cancel session error on destroy:`, e);
        }
      }
    }

    // Reject all pending permissions (session-mode state is cleared at the
    // end of destroy — see permissions.destroy() below)
    this.permissions.cancelAllPending();

    // Reject all active prompts
    for (const [sessionId, reject] of this.activePromptRejects) {
      reject(new Error("AcpEngine destroyed"));
      this.activePromptRejects.delete(sessionId);
    }
    this.permissionGatedToolRawInputs.clear();

    // Kill ACP process tree (prevents zombie child processes)
    if (this.acpProcess) {
      const pid = this.acpProcess.pid;
      log.info(`${this.logTag} Killing ACP process tree, pid=${pid}`);
      // Unregister from process registry before killing
      if (pid) {
        processRegistry.unregister(pid);
      }
      try {
        // 🔧 FIX: Call cleanup function first to remove all event listeners
        // This prevents handle leaks by releasing references to stdout/stderr/stdin
        if (this.processCleanup) {
          this.processCleanup();
          this.processCleanup = null;
        }

        // Additional safety: remove listeners directly
        this.acpProcess.stdout?.removeAllListeners();
        this.acpProcess.stderr?.removeAllListeners();
        this.acpProcess.stdin?.removeAllListeners();
        this.acpProcess.removeAllListeners();

        if (pid) {
          // Use process tree kill to ensure all child processes are cleaned up
          await killProcessTreeGraceful(pid, 5000);
          log.info(
            `${this.logTag} killProcessTreeGraceful completed for pid=${pid}`,
          );
        } else {
          this.acpProcess.kill();
        }
      } catch (e) {
        log.warn(`${this.logTag} Process kill error:`, e);
      }
      this.acpProcess = null;
    }

    // Cleanup isolated HOME directory (preserve project-stable paths)
    this.cleanupIsolatedHomeDirectory();
    this.isolatedHomeScope = null;

    // Cleanup sandbox resources (temp seatbelt profiles, etc.)
    if (this.sandboxCleanup) {
      try {
        this.sandboxCleanup();
      } catch (e) {
        log.warn(`${this.logTag} Sandbox resource cleanup failed:`, e);
      }
      this.sandboxCleanup = null;
    }

    // Cleanup terminal manager (kill running processes, release resources)
    if (this.terminalManager) {
      try {
        await this.terminalManager.releaseAll();
      } catch (e) {
        log.warn(`${this.logTag} Terminal manager cleanup failed:`, e);
      }
      this.terminalManager = null;
    }

    this.acpConnection = null;
    this.agentCapabilities = null;
    this.suppressSessionReplayFor.clear();
    this.pendingLoadSessionRegistration = false;
    this.sessions.clear();
    this.activePromptSessions.clear();
    this.activePromptRejects.clear();
    this.promptTurnBySession.clear();
    this.permissions.destroy();
    this.config = null;
    this._acpAgentName = null;
    this._ready = false;
    log.info(`${this.logTag} Destroyed`);
    this.emit("destroyed");
  }

  private cleanupIsolatedHomeDirectory(): void {
    if (!this.isolatedHome) return;
    const home = this.isolatedHome;

    if (isPersistentIsolatedHome(home)) {
      log.info(`${this.logTag} Preserved persistent isolated HOME: ${home}`);
      this.isolatedHome = null;
      return;
    }

    try {
      fs.rmSync(home, { recursive: true, force: true });
      log.info(
        `${this.logTag} 🧹 Cleaned ephemeral isolated directory: ${home}`,
      );
    } catch (e) {
      log.warn(`${this.logTag} Isolated directory cleanup failed:`, e);
    }
    this.isolatedHome = null;
  }

  getIsolatedHome(): string | null {
    return this.isolatedHome;
  }

  getAgentCapabilities(): Record<string, unknown> | null {
    return this.agentCapabilities;
  }

  // === Session Management ===

  async resumeAcpSession(
    sessionId: string,
    opts?: NewSessionOpts,
  ): Promise<SdkSession> {
    if (!this.acpConnection || !this.config) {
      throw new Error("AcpEngine not initialized");
    }
    if (!this.acpConnection.resumeSession) {
      throw new Error("ACP connection does not support resumeSession");
    }

    const { sessionCwd, mcpServers, _meta } = buildNewSessionParams(opts, {
      config: this.config,
      storedSandboxConfig: this.storedSandboxConfig,
      engineName: this.engineName,
      logTag: this.logTag,
    });

    log.info(
      `${this.logTag} resumeSession: sessionId=${sessionId}, cwd=${sessionCwd}, mcpServers=${mcpServers.length}`,
    );

    restoreFlowagentsSessions(this.isolatedHome, sessionCwd);

    const timer = perfEmitter.start();
    const resumeResult = await this.acpConnection.resumeSession({
      sessionId,
      cwd: sessionCwd,
      mcpServers,
      _meta,
    });
    timer.end("acp.session.resume", { mcpCount: mcpServers.length });

    const existing = this.sessions.get(sessionId);
    const session: AcpSession = existing ?? {
      id: sessionId,
      acpSessionId: sessionId,
      createdAt: Date.now(),
      status: "idle",
    };
    session.title = opts?.title ?? session.title;
    session.cwd = sessionCwd;
    session.mcpServerCount = mcpServers.length;
    session.lastActivity = Date.now();
    session.resumedModeState = resumeResult.modes ?? null;
    session.resumedModelId = parseAcpCurrentModelId(resumeResult.configOptions);
    this.applyAcpModeFromRpc(session, resumeResult.modes ?? null);
    if (session.resumedModelId) {
      session.acpCurrentModelId = session.resumedModelId;
    }
    if (session.status === undefined) session.status = "idle";
    this.sessions.set(sessionId, session);

    log.info(`${this.logTag} Session resumed`, {
      sessionId,
      resumedModelId: session.resumedModelId || "(unknown)",
    });

    return {
      id: sessionId,
      title: session.title,
      time: { created: session.createdAt },
    };
  }

  async loadAcpSession(
    sessionId: string,
    opts?: NewSessionOpts,
  ): Promise<SdkSession> {
    if (!this.acpConnection || !this.config) {
      throw new Error("AcpEngine not initialized");
    }
    if (!this.acpConnection.loadSession) {
      throw new Error("ACP connection does not support loadSession");
    }

    const { sessionCwd, mcpServers, _meta } = buildNewSessionParams(opts, {
      config: this.config,
      storedSandboxConfig: this.storedSandboxConfig,
      engineName: this.engineName,
      logTag: this.logTag,
    });

    log.info(
      `${this.logTag} loadSession (SSE replay suppressed): sessionId=${sessionId}, cwd=${sessionCwd}`,
    );

    const persistenceBefore = snapshotOpencodePersistence(
      this.isolatedHome,
      sessionCwd,
    );
    log.info(`${this.logTag} loadSession persistence snapshot (before RPC)`, {
      sessionId,
      ...persistenceBefore,
    });

    restoreFlowagentsSessions(this.isolatedHome, sessionCwd);

    this.suppressSessionReplayFor.add(sessionId);
    this.pendingLoadSessionRegistration = true;
    const timer = perfEmitter.start();
    let loadResult: { modes?: unknown; configOptions?: unknown };
    try {
      const connection = this.acpConnection;
      const epoch = this.lifecycleEpoch;
      const load = connection.loadSession!({
        sessionId,
        cwd: sessionCwd,
        mcpServers,
        _meta,
      });
      loadResult = await (this.usesHarness
        ? withAcpSetupTimeout(
            load,
            "session/load",
            getAcpSetupBudget("loadHardMs"),
            {
              ms: getAcpSetupBudget("loadSoftMs"),
              onTimeout: () =>
                log.warn(
                  `${this.logTag} Harness is still restoring ${sessionId}`,
                ),
            },
          )
        : load);
      if (this.acpConnection !== connection || this.lifecycleEpoch !== epoch) {
        throw new Error("ACP connection changed during session/load");
      }
    } catch (err) {
      log.warn(`${this.logTag} loadSession RPC failed`, {
        sessionId,
        cwd: sessionCwd,
        isolatedHome: this.isolatedHome,
        error: formatAcpLoadError(err),
        persistence: persistenceBefore,
        hint:
          "nuwaxcode load calls sdk.session.get; session data lives in isolatedHome/.local/share/opencode. " +
          "If session is missing after restart, verify the engine uses a persistent project isolated HOME.",
      });
      throw err;
    } finally {
      this.pendingLoadSessionRegistration = false;
      this.suppressSessionReplayFor.delete(sessionId);
    }
    timer.end("acp.session.load", { mcpCount: mcpServers.length });

    const existing = this.sessions.get(sessionId);
    const session: AcpSession = existing ?? {
      id: sessionId,
      acpSessionId: sessionId,
      createdAt: Date.now(),
      status: "idle",
    };
    session.title = opts?.title ?? session.title;
    session.cwd = sessionCwd;
    session.mcpServerCount = mcpServers.length;
    session.lastActivity = Date.now();
    session.resumedModeState =
      (loadResult.modes as { currentModeId?: string } | null | undefined) ??
      null;
    session.resumedModelId = parseAcpCurrentModelId(loadResult.configOptions);
    this.applyAcpModeFromRpc(
      session,
      loadResult.modes as { currentModeId?: string } | null | undefined,
    );
    if (session.resumedModelId) {
      session.acpCurrentModelId = session.resumedModelId;
    }
    if (session.status === undefined) session.status = "idle";
    this.sessions.set(sessionId, session);

    log.info(`${this.logTag} Session loaded`, {
      sessionId,
      resumedModelId: session.resumedModelId || "(unknown)",
    });

    return {
      id: sessionId,
      title: session.title,
      time: { created: session.createdAt },
    };
  }

  async createSession(opts?: NewSessionOpts): Promise<SdkSession> {
    if (!this.acpConnection || !this.config) {
      throw new Error("AcpEngine not initialized");
    }

    // MCP 聚合、GUI MCP 注入/互斥、沙箱 MCP 注入、_meta 构建
    // 见 acpNewSessionParams.ts
    const { sessionCwd, mcpServers, _meta } = buildNewSessionParams(opts, {
      config: this.config,
      storedSandboxConfig: this.storedSandboxConfig,
      engineName: this.engineName,
      logTag: this.logTag,
    });

    const systemPromptTrimmed = opts?.systemPrompt?.trim();
    const requestId = opts?.requestId;

    const newSessionParams = {
      cwd: sessionCwd,
      mcpServers,
      _meta,
    };
    firstTokenTrace.trace(
      "acp.new_session.sent",
      { projectId: opts?.title, engine: this.engineName, requestId },
      {
        cwd: sessionCwd,
        mcpCount: mcpServers.length,
        hasMetaRequestId: !!requestId,
      },
    );
    log.info(
      `${this.logTag} newSession: cwd=${sessionCwd}, mcpServers=${mcpServers.length}, hasSystemPrompt=${!!opts?.systemPrompt}`,
    );
    // session/new 明细仅 debug；汇总见 sessionSetup.summary
    const mcpNames = mcpServers.map((m) => m.name);
    log.debug(`${this.logTag} [startup.diag] newSession.start`, {
      engine: this.engineName,
      mcpCount: mcpServers.length,
      mcpNames,
    });
    log.debug(`${this.logTag} newSession debug`, {
      systemPrompt: systemPromptTrimmed,
      systemPromptLength: systemPromptTrimmed?.length ?? 0,
      mcpServersJson: JSON.stringify(
        sanitizeMcpServersForLog(mcpServers, this.config.env),
        null,
        2,
      ),
    });
    const timer = perfEmitter.start();
    let acpResult: {
      sessionId: string;
      modes?: { currentModeId?: string } | null;
    };
    this.pendingNewSessionRegistration = true;
    try {
      const connection = this.acpConnection;
      const epoch = this.lifecycleEpoch;
      const create = connection.newSession(newSessionParams);
      acpResult = await (this.usesHarness
        ? withAcpSetupTimeout(
            create,
            "session/new",
            getAcpSetupBudget("newSessionHardMs"),
          )
        : create);
      if (this.acpConnection !== connection || this.lifecycleEpoch !== epoch) {
        throw new Error("ACP connection changed during session/new");
      }
    } catch (err) {
      log.error(`${this.logTag} ❌ ACP newSession failed:`, err);
      throw err;
    } finally {
      this.pendingNewSessionRegistration = false;
    }
    const createMs = timer.end("acp.session.create", {
      mcpCount: mcpServers.length,
    });

    // ≥15s 基本可定性为 MCP/服务冷启动（相对 claude ~1s）
    const verdict = createMs >= 15_000 ? "mcp_cold_start" : "normal";
    this.lastNewSessionDiag = {
      createMs,
      mcpCount: mcpServers.length,
      mcpNames,
    };
    log.info(
      `${this.logTag} ✅ ACP newSession completed (${createMs}ms), acpSessionId=${acpResult.sessionId}`,
    );
    log.debug(`${this.logTag} [startup.diag] newSession.done`, {
      engine: this.engineName,
      createMs,
      mcpCount: mcpServers.length,
      mcpNames,
      verdict,
      acpSessionId: acpResult.sessionId,
    });

    firstTokenTrace.trace(
      "acp.new_session.done",
      {
        sessionId: acpResult.sessionId,
        projectId: opts?.title,
        engine: this.engineName,
      },
      { createMs, mcpCount: mcpServers.length },
    );

    const sessionId = acpResult.sessionId;
    const existing = this.sessions.get(sessionId);
    const session: AcpSession = existing ?? {
      id: sessionId,
      acpSessionId: sessionId,
      createdAt: Date.now(),
      status: "idle",
    };
    session.title = opts?.title;
    session.cwd = sessionCwd;
    session.mcpServerCount = mcpServers.length;
    session.lastActivity = Date.now();
    if (session.status === undefined) session.status = "idle";
    this.applyAcpModeFromRpc(session, acpResult.modes ?? null);
    this.sessions.set(sessionId, session);

    log.info(`${this.logTag} Session created`, {
      sessionId,
    });

    return {
      id: sessionId,
      title: session.title,
      time: { created: session.createdAt },
    };
  }

  async listSessions(): Promise<SdkSession[]> {
    return Array.from(this.sessions.values()).map((s) => ({
      id: s.id,
      title: s.title,
      time: { created: s.createdAt },
    }));
  }

  /**
   * List sessions with detailed status info (for Sessions tab).
   */
  listSessionsDetailed(): DetailedSession[] {
    const engineDisplayName = this.getEngineDisplayName();
    return Array.from(this.sessions.values()).map((s) => ({
      id: s.id,
      title: s.title,
      engineType: this._engineName as AgentEngineType,
      engineDisplayName,
      projectId: s.projectId,
      status: s.status,
      createdAt: s.createdAt,
      lastActivity: s.lastActivity,
    }));
  }

  async getSession(id: string): Promise<SdkSession> {
    const s = this.sessions.get(id);
    if (!s) throw new Error(`Session not found: ${id}`);
    return { id: s.id, title: s.title, time: { created: s.createdAt } };
  }

  async deleteSession(id: string): Promise<boolean> {
    return this.sessions.delete(id);
  }

  async abortSession(id?: string): Promise<boolean> {
    if (!this.acpConnection) return false;

    const cancelOne = async (
      sessionId: string,
      session: AcpSession,
    ): Promise<void> => {
      if (!session.acpSessionId) {
        log.warn(
          `${this.logTag} Session ${sessionId} has no acpSessionId, skip cancel`,
        );
        return;
      }

      session.status = "terminating";

      // 0. Kill any terminals associated with this session
      if (this.terminalManager) {
        try {
          await this.terminalManager.releaseForSession(sessionId);
        } catch (e) {
          log.warn(
            `${this.logTag} Terminal cleanup for session ${sessionId} failed:`,
            e,
          );
        }
      }

      // 1. Send cancel to ACP binary first, so the agent can stop processing
      //    and return stopReason: "cancelled" before we reject the local prompt.
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          this.acpConnection!.cancel({ sessionId: session.acpSessionId }),
          new Promise<void>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error("Abort timeout")),
              ACP_ABORT_TIMEOUT,
            );
          }),
        ]);
      } catch (e) {
        log.warn(`${this.logTag} Cancel error/timeout for ${sessionId}:`, e);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }

      // 2. Reject local prompt after ACP binary has received the cancel.
      this.bumpPromptTurn(sessionId);
      const reject = this.activePromptRejects.get(sessionId);
      if (reject) {
        reject(createSessionCancelledError());
        this.activePromptRejects.delete(sessionId);
      }

      this.activePromptSessions.delete(sessionId);

      const acpKey = session.acpSessionId ?? sessionId;
      approvalInterventionService.cancelByAcpSession(acpKey);
      this.permissions.clearSession(acpKey);

      session.status = "idle";
      session.lastActivity = Date.now();
    };

    if (id) {
      const session = this.sessions.get(id);
      if (!session || !this.activePromptSessions.has(id)) {
        return false;
      }
      await cancelOne(id, session);
      return true;
    } else {
      const cancellable = Array.from(this.sessions.entries()).filter(
        ([sessionId, session]) =>
          session.acpSessionId && this.activePromptSessions.has(sessionId),
      );
      const cancelled = cancellable.length > 0;
      await Promise.all(
        cancellable.map(([sessionId, session]) =>
          cancelOne(sessionId, session),
        ),
      );
      return cancelled;
    }
  }

  // === Prompt (Core) ===

  async prompt(
    sessionId: string,
    parts: Array<{ type: string; text?: string; [key: string]: unknown }>,
    _opts?: PromptOptions,
  ): Promise<MessageWithParts> {
    const timer = perfEmitter.start();
    if (!this.acpConnection || !this.config) {
      throw new Error("AcpEngine not initialized");
    }

    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    if (!session.acpSessionId)
      throw new Error(`Session has no ACP session: ${sessionId}`);
    if (session.status === "terminating") {
      throw new Error("Session is terminating");
    }

    const promptContent: Array<{
      type: string;
      text?: string;
      uri?: string;
      mimeType?: string;
    }> = [];
    for (const part of parts) {
      if (part.type === "text" && part.text) {
        promptContent.push({ type: "text", text: part.text });
      }
    }

    if (promptContent.length === 0) throw new Error("Empty prompt");

    const promptTurn = this.bumpPromptTurn(sessionId);
    this.activePromptSessions.add(sessionId);
    session.status = "active";
    session.lastActivity = Date.now();

    const waitTimer = perfEmitter.start();
    timer.end("acp.prompt.prepare", { sessionId });

    this.emit("computer:promptStart", {
      sessionId,
      acpSessionId: session.acpSessionId,
      requestId: _opts?.messageID,
    });
    firstTokenTrace.trace(
      "acp.prompt.start_event",
      {
        requestId: _opts?.messageID,
        sessionId,
        projectId: session.projectId,
        engine: this.engineName,
      },
      { acpSessionId: session.acpSessionId },
    );

    let resultText = "";
    const promptSentAt = Date.now();
    let firstUpdateAt: number | undefined;
    const onProgress = (message: UnifiedSessionMessage) => {
      if (message.sessionId !== sessionId) return;
      if (message.subType !== "agent_message_chunk") return;
      if (firstUpdateAt !== undefined) return;
      firstUpdateAt = Date.now();
      firstTokenTrace.trace(
        "acp.prompt.first_update",
        {
          requestId: _opts?.messageID,
          sessionId,
          projectId: session.projectId,
          engine: this.engineName,
        },
        { latencyMs: firstUpdateAt - promptSentAt },
      );
      perfEmitter.duration(
        "acp.prompt.sendToFirstUpdate",
        firstUpdateAt - promptSentAt,
        {
          sessionId,
        },
      );
      perfEmitter.point("acp.prompt.firstUpdate", { sessionId });
    };
    this.on("computer:progress", onProgress);

    try {
      log.info(`${this.logTag} Starting prompt`, {
        sessionId,
        acpSessionId: session.acpSessionId,
        promptLength: promptContent.length,
        promptPreview: promptContent
          .map((p) => p.text?.substring(0, 100))
          .join(", "),
      });

      const promptStartTime = Date.now();
      perfEmitter.point("acp.prompt.sent", { sessionId });
      log.info(`${this.logTag} 📤 ACP prompt sending...`);
      firstTokenTrace.trace("acp.prompt.sent", {
        requestId: _opts?.messageID,
        sessionId,
        projectId: session.projectId,
        engine: this.engineName,
      });

      const result = await new Promise<{
        stopReason: string;
        _meta?: Record<string, unknown>;
      }>((resolve, reject) => {
        this.activePromptRejects.set(sessionId, reject);

        const promptParams = {
          sessionId: session.acpSessionId!,
          prompt: promptContent,
          _meta: this.buildPromptMeta(_opts),
        };
        if (this.sandboxCaps.usesOpencodePromptBehaviors) {
          log.info(`${this.logTag} acp.prompt.meta`, {
            sessionId,
            requestId: _opts?.messageID,
            mcpInitPolicy: promptParams._meta?.mcpInitPolicy,
            mcpInitTimeoutMs: promptParams._meta?.mcpInitTimeoutMs,
          });
        }

        executePromptWithRetry(() => this.acpConnection!.prompt(promptParams), {
          maxAttempts: this.sandboxCaps.usesOpencodePromptBehaviors ? 2 : 1,
          retryDelayMs: MCP_RETRY_DELAY_MS,
          logTag: this.logTag,
          sessionId,
          promptStartTime,
          shouldRetry: (err, errMsg) =>
            !isPromptCancellation(err) && this.isMcpReconnectFailure(errMsg),
          getRetryTelemetry: () => getMcpTransportSnapshot(this.acpProcess),
          onRetry: (info) => {
            firstTokenTrace.trace(
              "acp.prompt.retry.mcp_reconnect",
              {
                requestId: _opts?.messageID,
                sessionId,
                projectId: session.projectId,
                engine: this.engineName,
              },
              { ...info },
            );
          },
        })
          .then(resolve)
          .catch(reject);
      });

      if (this.usesHarness) {
        const failure = readSessionFailureMeta(result._meta);
        if (failure) {
          this.emit("computer:progress", {
            sessionId,
            acpSessionId: session.acpSessionId,
            messageType: "agentSessionUpdate",
            subType: "session_context_exhausted",
            data: {
              category: failure.category,
              actions: failure.actions,
              message: failure.message ?? null,
              needsNewSession: requestsNewSession(failure),
            },
            timestamp: new Date().toISOString(),
          });
          if (shouldFailTurn(failure)) {
            throw new Error(
              failure.message ||
                "The request did not fit the model's context window. Retry, shorten the input, or switch to a model with a larger window.",
            );
          }
        }
        if (
          result.stopReason !== "end_turn" &&
          result.stopReason !== "cancelled"
        ) {
          const reasons: Record<string, string> = {
            max_tokens: "The model response reached the output token limit.",
            max_turn_requests:
              "The agent reached the request limit for this turn.",
            refusal: "The model refused the request.",
          };
          throw new Error(
            reasons[result.stopReason] ||
              `Harness stopped without completing the turn (${result.stopReason ?? "missing stopReason"}).`,
          );
        }
      }

      const completedAt = Date.now();
      waitTimer.end("acp.prompt.wait", {
        sessionId,
        stopReason: result.stopReason,
      });
      perfEmitter.point("acp.prompt.completed", {
        sessionId,
        stopReason: result.stopReason,
      });
      firstTokenTrace.trace(
        "acp.prompt.completed",
        {
          requestId: _opts?.messageID,
          sessionId,
          projectId: session.projectId,
          engine: this.engineName,
        },
        {
          stopReason: result.stopReason,
          totalMs: completedAt - promptSentAt,
          firstUpdateToDoneMs:
            firstUpdateAt !== undefined
              ? completedAt - firstUpdateAt
              : undefined,
        },
      );
      if (firstUpdateAt !== undefined) {
        perfEmitter.duration(
          "acp.prompt.firstUpdateToDone",
          completedAt - firstUpdateAt,
          {
            sessionId,
            stopReason: result.stopReason,
          },
        );
      }

      log.info(`${this.logTag} Prompt completed`, {
        sessionId,
        stopReason: result.stopReason,
      });

      this.emit("computer:promptEnd", {
        sessionId,
        acpSessionId: session.acpSessionId,
        reason: result.stopReason,
        description: `Prompt completed: ${result.stopReason}`,
        openLongMemory: session.openLongMemory,
        memoryModel: session.memoryModel,
      });

      this.emit("session.idle", {
        sessionId,
        openLongMemory: session.openLongMemory,
        memoryModel: session.memoryModel,
      });
    } catch (error) {
      log.error(`${this.logTag} Prompt failed:`, error);
      const currentSession = this.sessions.get(sessionId);
      const errMsg = normalizePromptErrorForDisplay({
        error,
        engineName: this.engineName,
        currentModelId: currentSession?.acpCurrentModelId,
        resumedModelId: currentSession?.resumedModelId,
        targetModelId:
          this.config?.model || this.config?.env?.OPENCODE_MODEL || null,
      });
      const isMcpReconnect = this.isMcpReconnectFailure(errMsg);
      const isCancelled = isPromptCancellation(error);
      const promptEndReason = isMcpReconnect
        ? "mcp_reconnecting"
        : isCancelled
          ? "cancelled"
          : "error";
      const promptEndDescription = isMcpReconnect
        ? getMcpReconnectPromptMessage()
        : errMsg;
      firstTokenTrace.trace(
        "acp.prompt.failed",
        {
          requestId: _opts?.messageID,
          sessionId,
          projectId: session.projectId,
          engine: this.engineName,
        },
        {
          error: errMsg,
          reason: promptEndReason,
        },
      );

      this.emit("computer:promptEnd", {
        sessionId,
        acpSessionId: session.acpSessionId,
        reason: promptEndReason,
        description: promptEndDescription,
        openLongMemory: session.openLongMemory,
        memoryModel: session.memoryModel,
      });

      this.emit("session.error", {
        sessionId,
        error: errMsg,
        reason: promptEndReason,
      });
    } finally {
      this.off("computer:progress", onProgress);
      if (this.isCurrentPromptTurn(sessionId, promptTurn)) {
        this.activePromptSessions.delete(sessionId);
        this.activePromptRejects.delete(sessionId);
        // Always set idle: normal completion or after cancel (cancelOne may have set terminating).
        session.status = "idle";
        session.lastActivity = Date.now();
      }
    }

    return {
      info: {
        role: "assistant",
        content: [{ type: "text", text: resultText }],
      } as unknown as AssistantMessage,
      parts: [{ type: "text", text: resultText } as unknown as TextPart],
    };
  }

  async promptAsync(
    sessionId: string,
    parts: Array<{ type: string; text?: string; [key: string]: unknown }>,
    opts?: PromptOptions,
  ): Promise<void> {
    this.prompt(sessionId, parts, opts).catch((error) => {
      log.error(`${this.logTag} promptAsync error:`, error);
    });
  }

  // === Permission Response ===

  respondPermission(
    permissionId: string,
    response: "once" | "always" | "reject",
  ): void {
    this.permissions.respond(permissionId, response);
  }

  // === Legacy compat ===

  async claudePrompt(message: string): Promise<string> {
    const session = await this.createSession({ title: "temp" });
    try {
      const result = await this.prompt(session.id, [
        { type: "text", text: message },
      ]);
      const text = result.parts
        .filter((p) => (p as any).type === "text")
        .map((p) => (p as any).text || "")
        .join("");
      return text;
    } finally {
      this.deleteSession(session.id);
    }
  }

  // === Session Status & rcoder-compat Methods ===

  getSessionStatus(sessionId: string): AcpSessionStatus | null {
    const session = this.sessions.get(sessionId);
    return session?.status ?? null;
  }

  findSessionByProjectId(projectId: string): AcpSession | null {
    if (!projectId) return null;
    for (const [, session] of this.sessions) {
      // Match by explicit projectId, internal session id, or ACP session id
      if (
        session.projectId === projectId ||
        session.id === projectId ||
        session.acpSessionId === projectId
      ) {
        return session;
      }
    }
    return null;
  }

  private shouldReinitForModelProvider(mp: ModelProviderConfig): boolean {
    if (!this.config) return false;

    const apiKey = mp.api_key || "";
    const baseUrl = mp.base_url || "";
    const requestModel = mp.model || mp.default_model || "";

    if (!apiKey && !baseUrl && !requestModel) return false;

    const currentKey = this.config.apiKey || "";
    const currentUrl = this.config.baseUrl || "";
    const currentModel =
      this.config.model ||
      this.config.env?.OPENCODE_MODEL ||
      this.config.env?.ANTHROPIC_MODEL ||
      "";

    const modelChanged =
      !!requestModel &&
      !modelsEquivalentForProvider(requestModel, currentModel);

    return (
      (!!apiKey && apiKey !== currentKey) ||
      (!!baseUrl && baseUrl !== currentUrl) ||
      modelChanged
    );
  }

  private resolveModelForReinit(mp: ModelProviderConfig): string | undefined {
    const envModel =
      this.config?.env?.OPENCODE_MODEL || this.config?.env?.ANTHROPIC_MODEL;
    const resolved = resolveOpenAICompatModel({
      model: mp.model,
      defaultModel: mp.default_model,
      envModel,
    });
    return (
      resolved?.rawModel || mp.model || mp.default_model || this.config?.model
    );
  }

  /**
   * tool_approval_rules 的 ask 规则需写入 OPENCODE_CONFIG_CONTENT.permission，
   * nuwaxcode 仅在 spawn 时读取。规则变化且无活跃 prompt 时 reinit 子进程。
   */
  private async ensureOpencodePermissionBridge(
    rules: ToolApprovalRuleInput[] | undefined,
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    if (!this.sandboxCaps.usesOpencodeSpawnConfig || !this.config) {
      return { ok: true };
    }

    const nextKey = computeOpencodePermissionBridgeKey(rules);
    if (nextKey === this.opencodePermissionBridgeKey) {
      return { ok: true };
    }

    if (this.activePromptSessions.size > 0) {
      log.warn(
        `${this.logTag} tool_approval_rules permission bridge skipped: ${this.activePromptSessions.size} active prompt(s); OPENCODE_CONFIG_CONTENT unchanged until idle`,
        { bridgeKey: nextKey },
      );
      // 引擎层 permission 保持旧值直至空闲后 reinit；client 层仍通过 setSessionApprovalRules 生效。
      return { ok: true };
    }

    log.info(
      `${this.logTag} 🔄 tool_approval_rules ask patterns changed, reinitializing OpenCode engine for permission bridge`,
      {
        previousKey: this.opencodePermissionBridgeKey || "(none)",
        nextKey: nextKey || "(none)",
      },
    );

    this.opencodePermissionBridgeRules = rules;
    const savedConfig = this.config;
    await this.destroy();
    const initResult = await this.init(savedConfig);
    if (!initResult.ok) {
      return {
        ok: false,
        error: initResult.error || "permission bridge reinit failed",
      };
    }
    return { ok: true };
  }

  /** 将本请求的 OPENCODE_PERMISSION 同步进 config，避免 bridge reinit 使用陈旧 env。 */
  private syncOpencodePermissionFromRequest(
    request: ComputerChatRequest,
  ): void {
    if (!this.sandboxCaps.usesOpencodeSpawnConfig || !this.config) return;
    const perm = resolveOpencodePermissionEnv(
      request.agent_config?.agent_server?.env?.OPENCODE_PERMISSION,
    );
    this.config = {
      ...this.config,
      env: { ...this.config.env, OPENCODE_PERMISSION: perm },
    };
  }

  private async resolveChatSession(
    request: ComputerChatRequest,
    config: AgentConfig,
  ) {
    const resolve = () =>
      resolveSessionForChat(
        {
          logTag: this.logTag,
          workspaceDir: config.workspaceDir,
          // 用于跨引擎 sessionId 形态校验（ses_* vs UUID），避免异引擎 load 挂起
          engineName: this.engineName,
          agentCapabilities: this.agentCapabilities,
          getSession: (id) => this.sessions.get(id),
          findSessionByProjectId: (pid) => this.findSessionByProjectId(pid),
          loadSession: async (sessionId, opts) => {
            const sdk = await this.loadAcpSession(sessionId, opts);
            return this.sessions.get(sdk.id)!;
          },
          createSession: async (opts) => {
            const sdk = await this.createSession(opts);
            return { id: sdk.id };
          },
          getSessionRecord: (id) => this.sessions.get(id)!,
          recoverFromTimeout: this.usesHarness
            ? (error) => this.recycleHarnessAfterTimeout(error)
            : undefined,
        },
        request,
        {
          systemPrompt: request.system_prompt,
          requestId: request.request_id,
        },
      );
    if (!this.usesHarness) return resolve();

    const key = JSON.stringify([
      request.user_id,
      request.project_id || request.agent_work_dir || request.session_id,
    ]);
    const pending = this.harnessSessionSetups.get(key);
    if (pending) return pending;
    const setup = resolve();
    this.harnessSessionSetups.set(key, setup);
    try {
      return await setup;
    } finally {
      this.harnessSessionSetups.delete(key);
    }
  }

  async chat(
    request: ComputerChatRequest,
    dispatch?: ChatDispatchContext,
  ): Promise<AcpChatHttpResult> {
    const timer = perfEmitter.start();
    firstTokenTrace.trace("acp.chat.enter", {
      requestId: request.request_id,
      sessionId: request.session_id,
      projectId: request.project_id,
      engine: this.engineName,
    });
    if (!this.acpConnection || !this.config) {
      return {
        code: "5000",
        message: "Agent not initialized",
        data: null,
        tid: null,
        success: false,
      };
    }

    try {
      const { mode: effectiveMode, isFallback } = resolveEffectiveMode(
        request.agent_config?.agent_server?.agent_mode,
      );
      if (isFallback) {
        log.warn(
          `${this.logTag} Unknown agent_mode "${request.agent_config?.agent_server?.agent_mode}", fail-safe to "ask"`,
        );
      }
      const envModel =
        this.config.env?.OPENCODE_MODEL || this.config.env?.ANTHROPIC_MODEL;
      log.info(`${this.logTag} 📨 chat() request received`, {
        user_id: request.user_id,
        project_id: request.project_id,
        session_id: request.session_id,
        request_id: request.request_id,
        agent_config: redactStringForLog(
          safeStringify(redactForLog(request.agent_config)),
        ),
        model_provider: redactForLog(request.model_provider),
        config_model: this.config.model || "(not set)",
        env_model: envModel || "(not set)",
        baseUrl_set: !!this.config.baseUrl,
        apiKey_set: !!this.config.apiKey,
        env_keys: this.config.env ? Object.keys(this.config.env) : [],
        system_prompt_length: request.system_prompt
          ? request.system_prompt.length
          : 0,
        prompt_length: request.prompt?.length ?? 0,
        has_original_user_prompt: !!request.original_user_prompt,
        open_long_memory: request.open_long_memory === true,
      });

      if (
        request.model_provider &&
        this.shouldReinitForModelProvider(request.model_provider)
      ) {
        if (this.activePromptSessions.size > 0) {
          log.warn(
            `${this.logTag} ⚠️ model_provider changed with ${this.activePromptSessions.size} active prompt(s); skipping reinit, keeping current config`,
          );
        } else {
          log.info(
            `${this.logTag} 🔄 model_provider changed, reinitializing ACP connection...`,
          );
          const newConfig: AgentConfig = {
            ...this.config,
            apiKey: request.model_provider.api_key || this.config.apiKey,
            baseUrl: request.model_provider.base_url || this.config.baseUrl,
            model: this.resolveModelForReinit(request.model_provider),
            apiProtocol:
              request.model_provider.api_protocol || this.config.apiProtocol,
          };
          await this.destroy();
          const initResult = await this.init(newConfig);
          if (!initResult.ok) {
            return {
              code: "5000",
              message: `Failed to reinit with new model_provider: ${initResult.error || "unknown reason"}`,
              data: null,
              tid: null,
              success: false,
            };
          }
        }
      }

      this.syncOpencodePermissionFromRequest(request);

      const bridgeResult = await this.ensureOpencodePermissionBridge(
        request.agent_config?.agent_server?.tool_approval_rules,
      );
      if (!bridgeResult.ok) {
        return {
          code: "5000",
          message: `Failed to apply tool_approval_rules permission bridge: ${bridgeResult.error}`,
          data: null,
          tid: null,
          success: false,
        };
      }

      // 1. Resolve session: memory → load → new
      let restoredVia: SessionRestoredVia = "memory";
      const setup = await this.resolveChatSession(request, this.config);

      const session = setup.session as AcpSession;
      const isNewSession = setup.isNewSession;
      restoredVia = setup.restoredVia;
      const setupPath = setup.setupPath;

      if (request.agent_config?.context_servers && restoredVia === "new") {
        const servers = request.agent_config.context_servers;
        const serverNames = Object.keys(servers).filter(
          (n) => servers[n]?.enabled !== false,
        );
        log.info(
          `${this.logTag} 🔌 context_servers (aggregated by proxy): ${serverNames.join(", ") || "(none)"}`,
        );
      }

      if (restoredVia === "new") {
        firstTokenTrace.trace(
          "acp.chat.session_created",
          {
            requestId: request.request_id,
            sessionId: session.id,
            projectId: request.project_id,
            agentWorkDir: request.agent_work_dir,
            engine: this.engineName,
          },
          { projectDir: session.cwd },
        );
      } else {
        firstTokenTrace.trace(
          "acp.chat.session_reused",
          {
            requestId: request.request_id,
            sessionId: session.id,
            projectId: request.project_id,
            agentWorkDir: request.agent_work_dir,
            engine: this.engineName,
          },
          { restoredVia },
        );
      }

      if (session.acpSessionId) {
        // agent_mode → 本地权限审批；不调用 ACP session/set_mode（引擎保持默认 mode）
        this.syncSessionModeForChat(session.acpSessionId, effectiveMode);
        const targetModelId = resolveTargetModelForChat(request, this.config, {
          stripProviderPrefix: this.usesHarness,
        });
        const syncModel = this.syncSessionModelForChat(
          session.acpSessionId,
          targetModelId,
          session.resumedModelId ?? session.acpCurrentModelId ?? null,
        );
        await (this.usesHarness
          ? withAcpSetupTimeout(
              syncModel,
              "session model sync",
              getAcpSetupBudget("configOptionHardMs"),
            )
          : syncModel);
        session.resumedModeState = null;
        session.resumedModelId = null;
        // 每次 chat 请求刷新该会话的 tool_approval_rules（不传则清除，保持向后兼容）
        this.permissions.setSessionApprovalRules(
          session.acpSessionId,
          request.agent_config?.agent_server?.tool_approval_rules,
        );
      }

      const totalSetupMs = timer.end("acp.chat.sessionSetup", {
        stage: "session_setup",
        sessionId: session.id,
        isNewSession,
        engine: this.engineName,
        model: this.config.model || envModel || "(not set)",
      });
      // info 只保留汇总；慢启动时一眼能看 dominant / createMs / mcpCount
      const createMs = this.lastNewSessionDiag?.createMs ?? 0;
      const initMs = this.lastInitMs ?? 0;
      const mcpCount =
        this.lastNewSessionDiag?.mcpCount ?? session.mcpServerCount ?? 0;
      let dominant: "init" | "newSession" | "other" | "memory" = "other";
      if (setupPath === "memory") {
        dominant = "memory";
      } else if (createMs >= initMs && createMs >= totalSetupMs * 0.5) {
        dominant = "newSession";
      } else if (initMs > createMs && initMs >= totalSetupMs * 0.5) {
        dominant = "init";
      }
      log.info(`${this.logTag} [startup.diag] sessionSetup.summary`, {
        engine: this.engineName,
        restoredVia,
        setupPath,
        initMs,
        createMs,
        totalSetupMs,
        mcpCount,
        dominant,
        requestId: request.request_id,
        projectId: request.project_id,
      });
      firstTokenTrace.trace(
        "acp.chat.session_ready",
        {
          requestId: request.request_id,
          sessionId: session.id,
          projectId: request.project_id,
          engine: this.engineName,
        },
        { isNewSession },
      );

      if (
        dispatch &&
        !chatDispatchCoordinator.isLatest(
          dispatch.dispatchKey,
          dispatch.turnGeneration,
        )
      ) {
        return this.finalizeSupersededChat(
          session,
          request,
          dispatch,
          isNewSession,
          timer,
        );
      }

      const contextServerNames = this.getEnabledContextServerNames(
        request.agent_config?.context_servers as
          | Record<string, { enabled?: boolean } | undefined>
          | undefined,
      );

      const dispatchPrompt = async (
        isLatest?: () => boolean,
      ): Promise<"dispatched" | "superseded"> => {
        if (isLatest && !isLatest()) {
          return "superseded";
        }
        await this.abortActiveTurnBeforeNewChat(session);
        if (isLatest && !isLatest()) {
          return "superseded";
        }

        const pureUserPrompt = request.original_user_prompt || "";
        const enableMemory = request.open_long_memory === true;

        session.openLongMemory = enableMemory;
        session.memoryModel =
          request.model_provider?.default_model || this.config!.model || "";

        recordUserMessageToMemory({
          sessionId: session.id,
          requestId: request.request_id,
          pureUserPrompt,
          enableMemory,
          modelProvider: request.model_provider,
          engineName: this.engineName,
          config: this.config!,
          logTag: this.logTag,
        });

        const memoryTimer = perfEmitter.start();
        const enhancedPrompt = await buildMemoryEnhancedPrompt({
          prompt: request.prompt,
          pureUserPrompt,
          enableMemory,
          logTag: this.logTag,
        });
        memoryTimer.end("acp.chat.memoryInject", {
          stage: "memory_injection",
          enabled: enableMemory,
        });

        await this.waitForMcpFirstPromptWarmupIfNeeded({
          sessionId: session.id,
          requestId: request.request_id,
          isNewSession,
          mcpServerCount: session.mcpServerCount ?? 0,
          contextServerNames,
        });

        const promptOptions: PromptOptions = {
          messageID: request.request_id,
        };
        if (this.sandboxCaps.usesOpencodePromptBehaviors) {
          promptOptions.mcpInitPolicy = NUWAX_MCP_INIT_POLICY_DEFAULT;
          promptOptions.mcpInitTimeoutMs = NUWAX_MCP_INIT_TIMEOUT_MS_DEFAULT;
        }
        this.promptAsync(session.id, [{ type: "text", text: enhancedPrompt }], {
          ...promptOptions,
        });
        firstTokenTrace.trace("acp.prompt.dispatched", {
          requestId: request.request_id,
          sessionId: session.id,
          projectId: request.project_id,
          engine: this.engineName,
        });
        return "dispatched";
      };

      let promptOutcome: "dispatched" | "superseded";
      if (dispatch) {
        const runResult = await chatDispatchCoordinator.runDispatch(
          dispatch.dispatchKey,
          dispatch.turnGeneration,
          async (isLatest) => dispatchPrompt(isLatest),
        );
        promptOutcome =
          runResult === undefined || runResult === "superseded"
            ? "superseded"
            : "dispatched";
      } else {
        promptOutcome = await dispatchPrompt();
      }

      if (promptOutcome === "superseded") {
        return this.finalizeSupersededChat(
          session,
          request,
          dispatch,
          isNewSession,
          timer,
        );
      }

      timer.end("acp.chat.total", {
        stage: "total",
        sessionId: session.id,
        isNewSession,
        engine: this.engineName,
        model: this.config.model || "(not set)",
        promptOutcome,
      });

      const chatResponse: ComputerChatResponse = {
        project_id: request.project_id || session.id,
        session_id: session.id,
        error: null,
        request_id: request.request_id,
        is_new_session: isNewSession,
      };

      log.info(`${this.logTag} ✅ chat() response: session_id=${session.id}`);
      firstTokenTrace.trace(
        "acp.chat.return",
        {
          requestId: request.request_id,
          sessionId: session.id,
          projectId: request.project_id,
          engine: this.engineName,
        },
        { success: true },
      );

      return {
        code: "0000",
        message: "success",
        data: chatResponse,
        tid: null,
        success: true,
        /** Electron-internal; stripped before HTTP JSON (see router handleComputerChat) */
        promptDispatched: true,
      };
    } catch (error) {
      if (
        error instanceof AcpSetupTimeoutError &&
        this.usesHarness &&
        this.activePromptSessions.size === 0 &&
        this.harnessSessionSetups.size === 0 &&
        this.acpConnection
      ) {
        await this.destroy().catch((destroyError) => {
          log.warn(
            `${this.logTag} Could not close the timed-out Harness connection`,
            destroyError,
          );
        });
      }
      const rawErrorMsg = toErrorMessage(error);
      const errorMsg = this.isMcpReconnectFailure(rawErrorMsg)
        ? getMcpReconnectPromptMessage()
        : rawErrorMsg;
      log.error(`${this.logTag} ❌ chat() failed: ${rawErrorMsg}`);
      firstTokenTrace.trace(
        "acp.chat.failed",
        {
          requestId: request.request_id,
          sessionId: request.session_id,
          projectId: request.project_id,
          engine: this.engineName,
        },
        { error: rawErrorMsg, userMessage: errorMsg },
      );
      return {
        code: "5000",
        message: errorMsg,
        data: null,
        tid: null,
        success: false,
      };
    }
  }

  // === Internal: Build ACP Client Handler ===

  private finalizeSupersededChat(
    session: AcpSession,
    request: ComputerChatRequest,
    dispatch: ChatDispatchContext | undefined,
    isNewSession: boolean,
    timer: ReturnType<typeof perfEmitter.start>,
  ): AcpChatHttpResult {
    timer.end("acp.chat.total", {
      stage: "total",
      sessionId: session.id,
      isNewSession,
      engine: this.engineName,
      model: this.config?.model || "(not set)",
      promptOutcome: "superseded",
    });
    log.info(
      `${this.logTag} chat() superseded (no prompt dispatched): session_id=${session.id} request_id=${request.request_id}`,
    );
    firstTokenTrace.trace(
      "chat.superseded",
      {
        requestId: request.request_id,
        sessionId: session.id,
        projectId: request.project_id,
        engine: this.engineName,
      },
      {
        dispatchKey: dispatch?.dispatchKey,
        turnGeneration: dispatch?.turnGeneration,
      },
    );
    return {
      code: "0000",
      message: "success",
      data: {
        project_id: request.project_id || session.id,
        session_id: session.id,
        error: null,
        request_id: request.request_id,
        is_new_session: isNewSession,
      },
      tid: null,
      success: true,
      promptDispatched: false,
    };
  }

  private buildClientHandler(): AcpClientHandler {
    if (!this.terminalManager) {
      log.warn(
        `${this.logTag} ⚠️ buildClientHandler called with no terminalManager — terminal methods will be missing`,
      );
    }
    return {
      sessionUpdate: async (params: {
        sessionId: string;
        update: AcpSessionUpdate;
      }): Promise<void> => {
        this.handleAcpSessionUpdate(params.sessionId, params.update);
      },

      requestPermission: async (
        params: AcpPermissionRequest,
      ): Promise<AcpPermissionResponse> => {
        return this.handlePermissionRequest(params);
      },

      // Terminal API handlers — delegated to AcpTerminalManager
      ...(this.terminalManager?.getClientHandlers() ?? {}),
    };
  }

  // === Internal: ACP → SSE Event Mapping ===

  private handleAcpSessionUpdate(
    acpSessionId: string,
    update: AcpSessionUpdate,
  ): void {
    const session = this.sessions.get(acpSessionId);
    if (!session) {
      if (
        this.pendingNewSessionRegistration ||
        this.pendingLoadSessionRegistration
      ) {
        const early: AcpSession = {
          id: acpSessionId,
          acpSessionId,
          createdAt: Date.now(),
          status: "idle",
          lastActivity: Date.now(),
        };
        this.sessions.set(acpSessionId, early);
        log.info(
          `${this.logTag} Pre-registered session for early sessionUpdate: ${acpSessionId}`,
        );
        return this.handleAcpSessionUpdate(acpSessionId, update);
      }
      log.warn(`${this.logTag} Unknown ACP session:`, acpSessionId);
      return;
    }

    session.lastActivity = Date.now();

    if (this.suppressSessionReplayFor.has(acpSessionId)) {
      log.debug(
        `${this.logTag} Suppress session/update during loadSession replay: ${update.sessionUpdate}`,
      );
      return;
    }

    const shouldSuppressUpdates =
      session.status === "terminating" &&
      update.sessionUpdate !== "session_end" &&
      update.sessionUpdate !== "error";
    if (shouldSuppressUpdates) {
      log.debug(
        `${this.logTag} Suppress update while terminating: ${update.sessionUpdate}`,
      );
      return;
    }

    // Debug: log every ACP session update event
    log.info(
      `${this.logTag} 📩 ACP sessionUpdate: type=${update.sessionUpdate}, sessionId=${acpSessionId}`,
    );

    const { update: normalizedUpdate, delay } =
      normalizePermissionGatedToolUpdate(
        update,
        this.permissionGatedToolRawInputs,
      );
    if (delay) {
      log.debug(
        `${this.logTag} Delay permission-gated tool update until completed result`,
        {
          sessionId: acpSessionId,
          sessionUpdate: normalizedUpdate.sessionUpdate,
          toolCallId: (normalizedUpdate as any).toolCallId,
          status: (normalizedUpdate as any).status,
        },
      );
      return;
    }

    // sessionId and acpSessionId are the same UUID
    this.emit("computer:progress", {
      sessionId: acpSessionId,
      acpSessionId: acpSessionId,
      messageType: "agentSessionUpdate",
      subType: normalizedUpdate.sessionUpdate,
      data: normalizedUpdate,
      timestamp: new Date().toISOString(),
    } satisfies UnifiedSessionMessage);

    // ACP update → 内部事件映射见 acpUpdateMapper.ts
    const mapped = mapAcpUpdateToEvents(
      acpSessionId,
      normalizedUpdate,
      this.logTag,
    );
    if (mapped.sessionTitle) {
      session.title = mapped.sessionTitle;
    }
    for (const { event, payload } of mapped.events) {
      this.emit(event, payload);
    }
  }

  /**
   * 新 /computer/chat 到达时取消上一轮未完成的 prompt 与 pending 权限审批。
   * 活跃 prompt 走完整 abortSession（ACP cancel + 本地 reject + pending 清理）；
   * 仅残留 pending 时单独 cancel，避免旧审批在下一轮仍被 resolve。
   *
   * A2 作用域已收敛到「对话级」：session 由 resolveSessionForChat 按 conversationId
   * (project_id) 独立解析，同一常规项目下不同对话各自持有独立 session，故本方法
   * 只会 cancel 当前对话自身的旧 turn；跨对话不再互相抢占（历史上按 agent_work_dir
   * 归并同一 session 才会误伤，见 chatEngineKey.ts / acpSessionSetup.findSessionInMemory）。
   */
  private async abortActiveTurnBeforeNewChat(
    session: AcpSession,
  ): Promise<void> {
    const sessionId = session.id;
    const acpSessionId = session.acpSessionId ?? sessionId;
    const hasActivePrompt = this.activePromptSessions.has(sessionId);
    const hasPendingPermissions =
      approvalInterventionService.hasPendingForAcpSession(acpSessionId);

    if (!hasActivePrompt && !hasPendingPermissions) {
      return;
    }

    log.info(
      `${this.logTag} New chat supersedes in-flight turn: session=${sessionId} acpSession=${acpSessionId} activePrompt=${hasActivePrompt} pendingPermissions=${hasPendingPermissions}`,
    );

    if (hasActivePrompt) {
      await this.abortSession(sessionId);
      return;
    }

    approvalInterventionService.cancelByAcpSession(acpSessionId, "new_chat");
    this.permissions.clearSession(acpSessionId);
  }

  private bumpPromptTurn(sessionId: string): number {
    const next = (this.promptTurnBySession.get(sessionId) ?? 0) + 1;
    this.promptTurnBySession.set(sessionId, next);
    return next;
  }

  private isCurrentPromptTurn(sessionId: string, turn: number): boolean {
    return this.promptTurnBySession.get(sessionId) === turn;
  }

  // === Internal: Permission Handling ===

  private async handlePermissionRequest(
    params: AcpPermissionRequest,
  ): Promise<AcpPermissionResponse> {
    const acpSessionId = params.sessionId;
    if (!this.sessions.has(acpSessionId)) {
      return { outcome: { outcome: "cancelled" } };
    }

    // 决策链（question 拒绝 → strict guard → tool_approval_rules → agent_mode）
    // 见 permission/permissionCoordinator.ts
    const decision = this.permissions.evaluate(params, {
      strictEnabled: this.isStrictSandboxActiveForEngine(),
      sandboxMode: this.sandboxMode,
      workspaceDir: this.config?.workspaceDir,
      projectWorkspaceDir: this.storedSandboxConfig?.projectWorkspaceDir,
      sessionWorkspaceDir: this.sessions.get(acpSessionId)?.cwd,
      isolatedHome: this.isolatedHome,
      appDataDir: path.join(os.homedir(), APP_DATA_DIR_NAME),
      tempDirs: [
        os.tmpdir(),
        process.env.TMPDIR,
        process.env.TMP,
        process.env.TEMP,
      ].filter(Boolean) as string[],
    });

    if (decision.kind === "cancel") {
      return { outcome: { outcome: "cancelled" } };
    }
    if (decision.kind === "select") {
      return {
        outcome: { outcome: "selected", optionId: decision.optionId },
      };
    }

    // ask：走 approvalInterventionService 人工审批
    const appSessionId = acpSessionId;

    const { interventionRequest, acpResponsePromise } =
      approvalInterventionService.createPending({
        engine: this.engineName,
        appSessionId,
        acpSessionId,
        acpRequest: params,
      });

    log.info(
      `${this.logTag} 📋 Permission pending (ask mode): id=${interventionRequest.id} tool=${params.toolCall.title}`,
    );

    this.emit("computer:progress", {
      sessionId: appSessionId,
      acpSessionId,
      messageType: "acpRequestPermission",
      subType: "request_permission",
      data: {
        ...toComputerPermissionProgressData({
          acpRequest: params,
          interventionId: interventionRequest.id,
          revision: interventionRequest.revision,
        }),
        // Keep the product envelope at the host boundary. The web client can
        // reconstruct it from the ACP request, but forwarding layers may
        // normalize/drop fields before the SSE reaches the embedded page.
        // Shipping the authoritative envelope makes permission rendering
        // independent of that lossy reconstruction while agent-kit continues
        // to own only the isomorphic wire core.
        _intervention: interventionRequest,
        _engine: this.engineName,
      },
      timestamp: new Date().toISOString(),
    });

    return acpResponsePromise;
  }

  resolvePermissionIntervention(
    payload: NotifyResolvedRequest | ComputerNotifyResolvedRequest,
  ): NotifyResolvedResponse {
    if (isComputerPermissionResolveRequest(payload)) {
      return approvalInterventionService.resolveFromComputerPermissionCallback(
        payload,
      );
    }
    return approvalInterventionService.resolveFromCallback(payload);
  }
}
