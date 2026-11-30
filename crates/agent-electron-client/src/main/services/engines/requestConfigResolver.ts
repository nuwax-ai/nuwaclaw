/**
 * chat 请求 → 引擎配置解析（从 UnifiedAgentService.ensureEngineForRequest 提取）
 *
 * - parseContextServers：ACP context_servers → 原始 MCP server 表（mcp-proxy 提取 / uv 解析）
 * - resolveRequestEngineParams：引擎类型 / env 模板 / 模型归一化
 * - resolveMcpServersForEngine：bridge 提取 + proxy bridge 启动 + agent 视角 MCP 配置
 * - buildEffectiveConfig：合成引擎有效配置（env 合并、日志目录本地化、Harness cwd 覆盖）
 *
 * ensureEngineForRequest 仅保留编排骨架（快速路径、变更检测、引擎重建）。
 */

import * as fs from "fs";
import * as path from "path";
import log from "electron-log";

/** 已确认存在的目录缓存，避免热路径重复 mkdirSync syscall */
const ensuredDirs = new Set<string>();
import type {
  ComputerChatRequest,
  ModelProviderConfig,
} from "@shared/types/computerTypes";
import type { McpServerEntry } from "../packages/mcp";
import { APP_DATA_DIR_NAME } from "../constants";
import { normalizeLogDirInEnv } from "./utils/normalizeLogDir";
import {
  resolveAgentProjectDir,
  resolveComputerProjectWorkspaceDir,
} from "../workspacePaths";
import { extractNormalProjectContainerPid } from "../computer/agentWorkDir";
import { perfEmitter } from "./perf/perfEmitter";
import { mapAgentCommand, resolveAgentEnv } from "./agentHelpers";
import { resolveOpenAICompatModel } from "./acp/openAICompatRouting";
import { isOpencodeAcpEngine } from "./acp/sandbox/acpEngineSandbox";
import { resolveOpencodePermissionEnv } from "./acp/sandbox/opencodeAcpSpawnConfig";
import type { AgentConfig, AgentEngineType } from "./types";

export function resolveRequiredAgentEngine(args: {
  agentCommand?: string | null;
  apiProtocol?: string | null;
  fallbackEngine?: AgentEngineType | null;
}): AgentEngineType | null {
  const acpEngine = args.agentCommand
    ? mapAgentCommand(args.agentCommand)
    : null;
  if (acpEngine) return acpEngine;
  if (!args.agentCommand && args.fallbackEngine === "nuwax-harness") {
    return args.fallbackEngine;
  }

  const apiProtocol = (args.apiProtocol || "").trim().toLowerCase();
  if (apiProtocol === "anthropic") return "claude-code";

  return args.fallbackEngine ?? null;
}

function shouldNormalizeHarnessModelToOpenAICompat(args: {
  engine: AgentEngineType | null | undefined;
  apiProtocol?: string | null;
  baseUrl?: string | null;
  model?: string | null;
}): boolean {
  if (args.engine !== "nuwax-harness") return false;
  const model = (args.model || "").trim();
  if (!model || model.includes("/")) return false;
  const protocol = (args.apiProtocol || "").trim().toLowerCase();
  if (protocol !== "anthropic") return false;
  const baseUrl = (args.baseUrl || "").trim().toLowerCase();
  return baseUrl.includes("open.bigmodel.cn/api/anthropic");
}

/**
 * 解析 ACP context_servers 为原始 MCP server 表。
 * mcp-proxy bridge 入口会展开为内部真实 server；uv 命令做本地路径解析。
 */
export async function parseContextServers(
  contextServers:
    | NonNullable<ComputerChatRequest["agent_config"]>["context_servers"]
    | undefined,
): Promise<Record<string, McpServerEntry>> {
  const requestMcpServersEarly: Record<string, McpServerEntry> = {};
  if (!contextServers) return requestMcpServersEarly;

  let mcpModule: {
    resolveUvCommand: (
      cmd: string,
      args: string[],
      dir?: string,
    ) => { command: string; args: string[] };
    extractRealMcpServers: (
      cmd: string,
      args: string[],
      env?: Record<string, string>,
      dir?: string,
    ) => Record<string, McpServerEntry> | null;
  } | null = null;
  try {
    mcpModule = await import("../packages/mcp");
  } catch {
    // mcp module not available, proceed without resolution
  }
  for (const [name, srv] of Object.entries(contextServers)) {
    if (srv.enabled === false || !srv.command) continue;
    const command = srv.command;
    const args = srv.args || [];
    if (mcpModule) {
      if (command === "mcp-proxy" || path.basename(command) === "mcp-proxy") {
        const extracted = mcpModule.extractRealMcpServers(
          command,
          args,
          srv.env,
        );
        if (extracted) {
          for (const [innerName, innerSrv] of Object.entries(extracted)) {
            requestMcpServersEarly[innerName] = innerSrv;
          }
        }
      } else {
        const resolved = mcpModule.resolveUvCommand(command, args);
        requestMcpServersEarly[name] = {
          command: resolved.command,
          args: resolved.args,
          env: srv.env,
        };
      }
    } else {
      requestMcpServersEarly[name] = { command, args, env: srv.env };
    }
  }
  return requestMcpServersEarly;
}

export interface ResolvedRequestEngineParams {
  requiredEngine: AgentEngineType | null;
  resolvedEnv: Record<string, string> | undefined;
  requestedModel: string | undefined;
}

/** 解析本次请求要求的引擎类型、env 模板与模型（含 Harness OpenAI-compat 归一化） */
export function resolveRequestEngineParams(args: {
  request: ComputerChatRequest;
  fallbackEngine: AgentEngineType | null;
  baseModel?: string;
}): ResolvedRequestEngineParams {
  const { request, fallbackEngine, baseModel } = args;
  const agentServer = request.agent_config?.agent_server;
  const mp = request.model_provider;
  // 临时调试开关：NUWACLAW_FORCE_ENGINE=nuwax-harness|claude-code|nuwaxcode 强制引擎（引擎调试）
  const requiredEngine =
    mapAgentCommand(process.env.NUWACLAW_FORCE_ENGINE || "") ||
    resolveRequiredAgentEngine({
      agentCommand: agentServer?.command,
      apiProtocol: mp?.api_protocol,
      fallbackEngine,
    });
  const resolvedEnv = agentServer?.env
    ? resolveAgentEnv(agentServer.env, mp)
    : undefined;
  const compatibilityModel =
    resolvedEnv?.OPENCODE_MODEL || resolvedEnv?.ANTHROPIC_MODEL;
  const harnessModel = resolvedEnv?.NUWAX_MODEL || resolvedEnv?.CODEX_MODEL;
  const envModel =
    requiredEngine === "nuwax-harness"
      ? harnessModel || compatibilityModel
      : compatibilityModel;
  const resolvedOpenAICompatModel = resolveOpenAICompatModel({
    model: mp?.model,
    defaultModel: mp?.default_model,
    envModel,
  });
  let requestedModel =
    resolvedOpenAICompatModel?.rawModel ||
    mp?.model ||
    mp?.default_model ||
    envModel ||
    baseModel;
  if (
    shouldNormalizeHarnessModelToOpenAICompat({
      engine: requiredEngine,
      apiProtocol: mp?.api_protocol,
      baseUrl: mp?.base_url,
      model: requestedModel,
    })
  ) {
    requestedModel = `openai-compatible/${requestedModel}`;
    log.info(
      `[UnifiedAgent] normalized Harness model to OpenAI-compatible variant: ${requestedModel}`,
    );
  }
  return { requiredEngine, resolvedEnv, requestedModel };
}

/**
 * 解析传给引擎的最终 MCP servers：
 * bridge 入口展开 → 暂存 proxy manager → 启动 bridge → 取 agent 视角配置。
 * 动态 MCP 为空时仍确保 bridge 启动（包含默认服务如 chrome-devtools）。
 */
export async function resolveMcpServersForEngine(args: {
  requestMcpServersRuntime: Record<string, McpServerEntry>;
  engineKey: string;
  /** 上一阶段（syncMcp）完成时间戳，用于 perf 埋点 */
  perfStartMs: number;
}): Promise<AgentConfig["mcpServers"] | undefined> {
  const { requestMcpServersRuntime, engineKey, perfStartMs } = args;
  const t2 = perfStartMs;
  let t3 = t2;
  let t4 = t2;

  let freshMcpServers: AgentConfig["mcpServers"] | undefined;
  if (Object.keys(requestMcpServersRuntime).length > 0) {
    // 处理 bridge 入口（mcp-proxy）：提取内部真实 MCP 服务器配置
    // 并转换为 bridge URL 格式（用于传递给 agent）
    const { extractRealMcpServers } = await import("../packages/mcp");
    const realMcpServers: Record<string, McpServerEntry> = {};
    for (const [name, entry] of Object.entries(requestMcpServersRuntime)) {
      if (!("command" in entry)) {
        // URL 类型（RemoteMcpServerEntry），直接保留
        realMcpServers[name] = entry;
        continue;
      }
      // command 类型：检查是否为 bridge 入口
      const isBridge =
        entry.command === "mcp-proxy" ||
        path.basename(entry.command) === "mcp-proxy";
      if (isBridge) {
        // Bridge 入口：提取内部真实 MCP 服务器配置
        const extracted = extractRealMcpServers(
          entry.command,
          entry.args || [],
          entry.env,
        );
        if (extracted) {
          // 将提取的服务器配置添加到 realMcpServers
          for (const [innerName, innerEntry] of Object.entries(extracted)) {
            realMcpServers[innerName] = innerEntry;
          }
        }
      } else {
        // 非 bridge 入口：直接保留
        realMcpServers[name] = entry;
      }
    }
    t3 = Date.now();
    perfEmitter.duration("engine.extractMcp", t3 - t2);

    if (Object.keys(realMcpServers).length > 0) {
      freshMcpServers = realMcpServers;
      // 暂存到 proxy manager 并启动 bridge
      const { mcpProxyManager } = await import("../packages/mcp");
      // 合并现有配置（保留默认服务如 chrome-devtools）
      mcpProxyManager.setConfig({
        ...mcpProxyManager.getConfig(),
        mcpServers: {
          ...(mcpProxyManager.getConfig().mcpServers || {}),
          ...realMcpServers,
        },
      });
      await mcpProxyManager.ensureBridgeStarted();
      t4 = Date.now();
      perfEmitter.duration("engine.ensureBridge(mcp)", t4 - t3);
      // 获取代理格式的配置（包含 bridge URL 和 allowTools）
      freshMcpServers =
        mcpProxyManager.getAgentMcpConfig(engineKey) || undefined;
    }
  } else {
    // 无动态 MCP 服务器时，仍需确保 bridge 启动（包含默认服务如 chrome-devtools）
    const { mcpProxyManager } = await import("../packages/mcp");
    t3 = Date.now();
    await mcpProxyManager.ensureBridgeStarted();
    t4 = Date.now();
    perfEmitter.duration("engine.ensureBridge(no-mcp)", t4 - t3);
    freshMcpServers = mcpProxyManager.getAgentMcpConfig(engineKey) || undefined;
  }
  return freshMcpServers;
}

/** 合成引擎有效配置（env 合并、OPENCODE_LOG_DIR 本地化、Harness workspaceDir 覆盖） */
export function buildEffectiveConfig(args: {
  base: AgentConfig;
  requiredEngine: AgentEngineType | null;
  mp: ModelProviderConfig | undefined;
  model: string | undefined;
  resolvedEnv: Record<string, string> | undefined;
  freshMcpServers: AgentConfig["mcpServers"] | undefined;
  request: ComputerChatRequest;
  engineKey: string;
  /** Custom agent command (when agent_server.command is not a known engine) */
  customEngineCommand?: string;
  /** Custom agent args (from agent_server.args) */
  customEngineArgs?: string[];
}): AgentConfig {
  const {
    base,
    requiredEngine,
    mp,
    model,
    resolvedEnv,
    freshMcpServers,
    request,
    engineKey,
    customEngineCommand,
    customEngineArgs,
  } = args;

  if (!model) {
    log.warn(
      `[UnifiedAgent] ⚠️ Model not set! model_provider.model and agent_config env both have no model info`,
    );
  }

  const mergedEnv = { ...(base.env || {}), ...(resolvedEnv || {}) };

  // OPENCODE_LOG_DIR 容器路径本地化（共享 helper，与 configChangeDetector 一致）
  const origLogDir = mergedEnv.OPENCODE_LOG_DIR;
  const localizedEnv = normalizeLogDirInEnv(mergedEnv);
  if (localizedEnv && localizedEnv.OPENCODE_LOG_DIR !== origLogDir) {
    log.info(
      `[UnifiedAgent] 📂 OPENCODE_LOG_DIR localized: ${origLogDir} → ${localizedEnv.OPENCODE_LOG_DIR}`,
    );
  }
  if (localizedEnv) {
    Object.assign(mergedEnv, localizedEnv);
  }

  // OpenCode 系引擎：固化 OPENCODE_PERMISSION（nuwaxcode 启动时 mergeDeep 进 permission）
  // 自定义 agent（command 非内置引擎）即使 requiredEngine fallback 为 nuwaxcode 也不注入
  if (
    requiredEngine &&
    isOpencodeAcpEngine(requiredEngine) &&
    !customEngineCommand
  ) {
    mergedEnv.OPENCODE_PERMISSION = resolveOpencodePermissionEnv(
      request.agent_config?.agent_server?.env?.OPENCODE_PERMISSION,
    );
  }

  const engine = requiredEngine || base.engine;
  const requestBaseUrl = mp?.base_url?.trim();
  // 换 Harness 网关时，旧网关的 key 不能作为新端点的默认凭据。
  const changedHarnessGateway =
    engine === "nuwax-harness" &&
    requestBaseUrl &&
    requestBaseUrl !== base.baseUrl?.trim();
  const effectiveConfig: AgentConfig = {
    ...base,
    engine,
    customEngineCommand: customEngineCommand || base.customEngineCommand,
    customEngineArgs: customEngineArgs || base.customEngineArgs,
    customAgentId:
      request.agent_config?.agent_server?.agent_id || base.customAgentId,
    apiKey: mp?.api_key || (changedHarnessGateway ? undefined : base.apiKey),
    baseUrl: mp?.base_url || base.baseUrl,
    model,
    apiProtocol: mp?.api_protocol || base.apiProtocol,
    env: mergedEnv,
    mcpServers: freshMcpServers,
  };

  // Harness 经 @nuwax-ai/nuwax-harness-acp-ts adapter 时，adapter 启动 Harness 引擎
  // 不传 cwd（继承 adapter 进程 cwd），故仍需在 nuwaclaw 侧把 spawn workspaceDir
  // 定到 project workspace，确保 Harness 工作目录正确
  const workDirId = request.agent_work_dir || request.project_id;
  if (requiredEngine === "nuwax-harness" && workDirId && request.user_id) {
    if (
      path.isAbsolute(workDirId) &&
      // 容器物化形态（/home/user/normalProject/{pid}）不是本机目录，须经
      // resolveAgentProjectDir 归一映射（与 acpSessionSetup 同源，防绕过入口
      // 校验的调用方在此分叉）
      extractNormalProjectContainerPid(workDirId) === null
    ) {
      // 绝对路径轨道（web 端工作空间选择）：入口已校验存在/可写并归一化，
      // 直接作为 Harness 工作目录，不走 workspace 拼接、不 mkdir。
      effectiveConfig.workspaceDir = workDirId;
    } else {
      // 三轨目录推导与 acpSessionSetup 同源（normalProject 业务加 normalProject/
      // 层，镜像云端布局；见 resolveAgentProjectDir 单一事实源）
      effectiveConfig.workspaceDir = resolveAgentProjectDir(
        effectiveConfig.workspaceDir,
        request.user_id,
        workDirId,
        request.service_type,
      );
      if (!ensuredDirs.has(effectiveConfig.workspaceDir)) {
        fs.mkdirSync(effectiveConfig.workspaceDir, { recursive: true });
        ensuredDirs.add(effectiveConfig.workspaceDir);
      }
    }
    log.info(
      `[UnifiedAgent] 🎯 nuwax-harness workspaceDir overridden to: ${effectiveConfig.workspaceDir}`,
    );
  }

  log.info(
    `[UnifiedAgent] 📌 Engine config for project ${engineKey}:\n` +
      `├─ engine: ${effectiveConfig.engine}\n` +
      `├─ config.model: ${effectiveConfig.model || "⚠️ not set"}\n` +
      `├─ env OPENCODE_MODEL: ${effectiveConfig.env?.OPENCODE_MODEL || "(not set)"}\n` +
      `├─ env ANTHROPIC_MODEL: ${effectiveConfig.env?.ANTHROPIC_MODEL || "(not set)"}\n` +
      `├─ baseUrl: ${effectiveConfig.baseUrl || "(not set)"}\n` +
      `├─ apiKeySet: ${!!effectiveConfig.apiKey}\n` +
      `└─ mcpServers: ${effectiveConfig.mcpServers ? Object.keys(effectiveConfig.mcpServers).join(", ") : "(none)"}`,
  );

  if (workDirId && request.user_id) {
    effectiveConfig.__isolatedHomeScope = {
      kind: "project",
      userId: request.user_id,
      workDirId,
      engine: effectiveConfig.engine,
    };
  }

  return effectiveConfig;
}
