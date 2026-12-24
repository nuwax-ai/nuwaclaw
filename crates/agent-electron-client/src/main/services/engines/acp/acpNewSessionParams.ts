/**
 * ACP newSession 请求参数构建（纯构建逻辑，无 I/O 副作用*）
 *
 * 从 AcpEngine.createSession 提取：MCP server 聚合转换、GUI MCP 注入与
 * sandbox 互斥、沙箱 MCP 注入、_meta 构建（systemPrompt / requestId /
 * disallowedTools / ripgrep）。
 *
 * *getRipgrepBinPath/fs.existsSync 为只读探测；injectSandboxedMcpForSession
 *  仅向传入的 mcpServers 数组追加条目。
 */

import * as path from "path";
import * as fs from "fs";
import log from "electron-log";
import { FEATURES } from "@shared/featureFlags";
import { GUI_MCP_SERVER_ID } from "@shared/constants";
import { isGuiMcpManagedServerId } from "@shared/guiMcp";
import { getGuiAgentServerUrl } from "@main/services/packages/guiAgentServer";
import { getWindowsMcpUrl } from "@main/services/packages/windowsMcp";
import { isWindows } from "@main/services/system/shellEnv";
import {
  getResourcesPath,
  getRipgrepBinPath,
} from "@main/services/system/dependencies";
import type { SandboxProcessConfig } from "@shared/types/sandbox";
import type { AgentConfig, AgentEngineType } from "../types";
import type { AcpMcpServer, AcpEnvVariable } from "./acpClient";
import type { McpServerEntry } from "../../packages/mcp";
import { injectSandboxedMcpForSession } from "./sandbox/acpSandboxedMcpSession";
import { allocateAcpMcpServerName } from "@main/services/utils/mcpServerName";
import { mergeMcpServerConfigs } from "@main/services/utils/mcpServerMerge";

export interface NewSessionMcpServerInput {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  type?: string;
}

export interface NewSessionOpts {
  title?: string;
  cwd?: string;
  mcpServers?: Record<string, NewSessionMcpServerInput>;
  systemPrompt?: string;
  requestId?: string;
}

export interface NewSessionParamsContext {
  config: AgentConfig;
  storedSandboxConfig: SandboxProcessConfig | null;
  engineName: AgentEngineType;
  logTag: string;
}

export interface BuiltNewSessionParams {
  sessionCwd: string;
  mcpServers: AcpMcpServer[];
  _meta: Record<string, unknown> | undefined;
}

const SENSITIVE_MCP_ENV_KEY =
  /(key|token|secret|password|authorization|credential|cookie)/i;
const SENSITIVE_MCP_HEADER_KEY =
  /(authorization|api[-_]?key|token|secret|password|credential|cookie)/i;
const SENSITIVE_MCP_ARG_FLAG =
  /^--?(?:token|api[-_]?key|password|secret|authorization|credential)$/i;
const MCP_HEADER_ARG_FLAG = /^(?:--header|-H)$/i;
/** 短于此长度的值不作为按值脱敏的依据，避免 "1"、"true" 之类的开关值误伤普通参数。 */
const MIN_SECRET_VALUE_LENGTH = 6;
const MASK = "***";

/**
 * 收集本次会话中应视为密钥的值（变量名命中敏感模式的 env 值）。
 * 模板展开后密钥可能出现在任意参数、env 或 header 中，仅按名字匹配无法覆盖，按值打码作为兜底。
 */
export function collectSessionSecretValues(
  env?: Readonly<Record<string, string>>,
): string[] {
  if (!env) return [];
  const secrets = new Set<string>();
  for (const [name, value] of Object.entries(env)) {
    if (typeof value !== "string" || !SENSITIVE_MCP_ENV_KEY.test(name)) {
      continue;
    }
    const trimmed = value.trim();
    if (trimmed.length >= MIN_SECRET_VALUE_LENGTH) secrets.add(trimmed);
  }
  return [...secrets];
}

function maskSecretValues(value: string, secrets: readonly string[]): string {
  let masked = value;
  for (const secret of secrets) {
    if (masked.includes(secret)) masked = masked.split(secret).join(MASK);
  }
  return masked;
}

/** MCP 配置来自 JSON，args 中可能出现数字等非字符串值；日志脱敏不能因此抛错。 */
function toLoggableArg(arg: unknown): string {
  return typeof arg === "string" ? arg : String(arg ?? "");
}

function sanitizeMcpArgs(
  args: readonly unknown[],
  secrets: readonly string[],
): string[] {
  const result: string[] = [];
  let redactNext = false;
  for (const raw of args) {
    const arg = toLoggableArg(raw);
    if (redactNext) {
      result.push(MASK);
      redactNext = false;
      continue;
    }
    if (SENSITIVE_MCP_ARG_FLAG.test(arg) || MCP_HEADER_ARG_FLAG.test(arg)) {
      result.push(arg);
      redactNext = true;
      continue;
    }
    const separator = arg.indexOf("=");
    if (
      separator > 0 &&
      (SENSITIVE_MCP_ARG_FLAG.test(arg.slice(0, separator)) ||
        MCP_HEADER_ARG_FLAG.test(arg.slice(0, separator)))
    ) {
      result.push(`${arg.slice(0, separator)}=${MASK}`);
      continue;
    }
    result.push(maskSecretValues(arg, secrets));
  }
  return result;
}

/**
 * 日志脱敏：避免 direct-stdio 降级时把展开后的会话密钥写入日志。
 * 先按名字脱敏（敏感 flag、敏感 env/header 名）；传入 sessionEnv 时再按值兜底：
 * 凡包含本次会话密钥值的参数、env 值或 header 值一律打码。
 */
export function sanitizeMcpServersForLog(
  mcpServers: AcpMcpServer[],
  sessionEnv?: Readonly<Record<string, string>>,
): AcpMcpServer[] {
  const secrets = collectSessionSecretValues(sessionEnv);
  return mcpServers.map((server) => {
    if ("command" in server) {
      return {
        ...server,
        args: sanitizeMcpArgs(server.args ?? [], secrets),
        env: (server.env ?? []).map(({ name, value }) => ({
          name,
          value: SENSITIVE_MCP_ENV_KEY.test(name)
            ? MASK
            : maskSecretValues(String(value ?? ""), secrets),
        })),
      };
    }
    return {
      ...server,
      headers: (server.headers ?? []).map(({ name, value }) => ({
        name,
        value: SENSITIVE_MCP_HEADER_KEY.test(name)
          ? MASK
          : maskSecretValues(String(value ?? ""), secrets),
      })),
    };
  });
}

function toAcpMcpServer(
  name: string,
  srv: NewSessionMcpServerInput,
): AcpMcpServer {
  if ("url" in srv && srv.url) {
    return {
      name,
      url: srv.url,
      headers: [],
      type: (srv.type || "http") as "http" | "sse",
    };
  }
  // stdio 类型（降级）
  const envVars: AcpEnvVariable[] = [];
  if (srv.env) {
    for (const [k, v] of Object.entries(srv.env)) {
      envVars.push({ name: k, value: v });
    }
  }
  if (!srv.command) {
    throw new Error(
      `[toAcpMcpServer] MCP server "${name}" has no command and no valid url — skipping`,
    );
  }
  return {
    name,
    command: srv.command,
    args: srv.args || [],
    env: envVars,
  };
}

/**
 * 将 MCP server 加入 ACP 列表：规范 server 名（中文 → `_`）并去重。
 * 本地配置保留原始名；仅 ACP 下发侧替换，与 deepagents-flow-ts 消费侧规则一致。
 */
function pushAcpMcpServer(
  mcpServers: AcpMcpServer[],
  usedNames: Set<string>,
  rawName: string,
  srv: NewSessionMcpServerInput,
  logTag: string,
): void {
  const { name, sanitized } = allocateAcpMcpServerName(rawName, usedNames);
  if (sanitized) {
    log.warn(
      `${logTag} MCP server name sanitized for ACP (LLM tool name compatibility)`,
      { rawName, name },
    );
  }
  mcpServers.push(toAcpMcpServer(name, srv));
}

export function buildNewSessionParams(
  opts: NewSessionOpts | undefined,
  ctx: NewSessionParamsContext,
): BuiltNewSessionParams {
  const { config, storedSandboxConfig, engineName, logTag } = ctx;

  // Build mcpServers array for ACP (McpServerStdio format)
  const mcpServers: AcpMcpServer[] = [];
  const usedMcpNames = new Set<string>();

  // 在配置层合并去重：opts 仅补充 config 中不存在的 key；同 key 以 config（含本地优先结果）为准
  const mergedMcpServerRecords = mergeMcpServerConfigs(
    opts?.mcpServers as Record<string, McpServerEntry> | undefined,
    config.mcpServers,
  );

  for (const [name, srv] of Object.entries(mergedMcpServerRecords)) {
    pushAcpMcpServer(mcpServers, usedMcpNames, name, srv, logTag);
  }

  const sandboxEnabled = storedSandboxConfig?.enabled === true;
  const sandboxMode = storedSandboxConfig?.mode ?? "compat";
  const isStrictOrCompat = sandboxMode !== "permissive";
  const sessionCwd = (() => {
    const raw = opts?.cwd || config.workspaceDir;
    if (path.isAbsolute(raw)) return raw;
    log.warn(`${logTag} sessionCwd is not absolute (${raw}), resolving`);
    return path.resolve(raw);
  })();

  // GUI MCP (gui-agent) and sandbox are mutually exclusive for now.
  // Drop gui-agent from both global and per-request MCP inputs when sandbox is on.
  if (sandboxEnabled) {
    const before = mcpServers.length;
    const filtered = mcpServers.filter(
      (server) => !isGuiMcpManagedServerId(server.name),
    );
    const removed = before - filtered.length;
    if (removed > 0) {
      mcpServers.length = 0;
      mcpServers.push(...filtered);
      log.warn(
        `${logTag} Removed gui-agent MCP from session request because sandbox is enabled`,
        { removed },
      );
    }
  }

  // [临时测试代码 - 正式发布前将 .env.production 中 INJECT_GUI_MCP 设为 false]
  // 通过 FEATURES.INJECT_GUI_MCP 控制是否注入 GUI Agent MCP（由 .env.development/.env.production 在运行时决定）
  // 用于本地开发/打包测试 GUI 桌面自动化功能，正式发布时由服务器下发 context_servers
  // macOS/Linux：内嵌 agent-gui-server → getGuiAgentServerUrl()
  // Windows：独立 windows-mcp 子进程（uv）→ getWindowsMcpUrl()；getGuiAgentServerUrl() 在 Win 上恒为 null
  if (
    FEATURES.INJECT_GUI_MCP &&
    !sandboxEnabled &&
    !mcpServers.some((m) => isGuiMcpManagedServerId(m.name))
  ) {
    const guiMcpUrl = isWindows() ? getWindowsMcpUrl() : getGuiAgentServerUrl();
    if (guiMcpUrl) {
      mcpServers.push({
        name: GUI_MCP_SERVER_ID,
        url: guiMcpUrl,
        headers: [],
        type: "http",
      });
      log.info(`${logTag} 🔧 Injecting GUI Agent MCP: ${guiMcpUrl}`);
    }
  } else if (FEATURES.INJECT_GUI_MCP && sandboxEnabled) {
    log.info(
      `${logTag} Skip GUI Agent MCP injection because sandbox is enabled`,
    );
  }

  const { sandboxedBashInjected, sandboxedFsInjected } =
    injectSandboxedMcpForSession({
      engineId: engineName,
      logTag,
      sandboxConfig: storedSandboxConfig,
      sessionCwd,
      mcpServers,
      resourcesPath: getResourcesPath(),
    });

  // Build _meta with systemPrompt if provided (skip if empty or whitespace only)
  const systemPromptTrimmed = opts?.systemPrompt?.trim();
  const requestId = opts?.requestId;
  const isSandboxed =
    storedSandboxConfig?.enabled === true &&
    storedSandboxConfig.type !== "none";

  const _meta: Record<string, unknown> | undefined = (() => {
    const meta: Record<string, unknown> = {};
    if (systemPromptTrimmed) {
      meta.systemPrompt = { append: systemPromptTrimmed };
    }
    if (requestId) {
      meta.requestId = requestId;
      meta.request_id = requestId;
    }
    // Optionally disable built-in Claude Code tools when sandbox MCP replacements exist.
    // claude-code-acp-ts reads _meta.claudeCode.options.disallowedTools and merges
    // with its default disallowedTools (["AskUserQuestion"]).
    // - Bash: disallowed only if sandboxed-bash MCP was injected (Windows + helper + script).
    // - Write/Edit/NotebookEdit: in strict/compat, disallowed only if sandboxed-fs MCP
    //   was injected; if the FS script is missing we keep built-ins so the session can still write.
    // - Permissive mode: built-in Write/Edit/NotebookEdit stay available (no FS MCP injection).
    if (isSandboxed) {
      const disallowed: string[] = [];
      // Bash: only list as disallowed when sandboxed-bash MCP was actually injected
      // (Windows helper path). macOS/Linux rely on seatbelt/bwrap for shell, not this MCP.
      if (sandboxedBashInjected) {
        disallowed.push("Bash");
      }
      // Write/Edit: only disable built-ins when sandboxed-fs MCP is present; otherwise
      // the model would have no file-write path in strict/compat.
      if (isStrictOrCompat) {
        if (sandboxedFsInjected) {
          disallowed.push("Write", "Edit", "NotebookEdit");
        } else {
          log.warn(
            `${logTag} Sandboxed FS MCP unavailable, keep built-in Write/Edit tools`,
          );
        }
      }
      if (disallowed.length > 0) {
        meta.claudeCode = {
          options: {
            disallowedTools: disallowed,
          },
        };
      }
    }

    // Inject bundled ripgrep path into SDK sandbox config so GrepTool/GlobTool
    // can find rg without relying on PATH inheritance in child shells.
    try {
      const rgPath = getRipgrepBinPath();
      if (fs.existsSync(rgPath)) {
        const cc = (meta.claudeCode ??= {}) as Record<string, unknown>;
        const ccOpts = (cc.options ??= {}) as Record<string, unknown>;
        ccOpts.sandbox = {
          ...(ccOpts.sandbox as Record<string, unknown> | undefined),
          ripgrep: { command: rgPath },
        };
        log.info(
          `${logTag} Injected bundled ripgrep into SDK sandbox config: ${rgPath}`,
        );
      }
    } catch {
      // bundled ripgrep optional
    }

    return Object.keys(meta).length > 0 ? meta : undefined;
  })();

  return { sessionCwd, mcpServers, _meta };
}
