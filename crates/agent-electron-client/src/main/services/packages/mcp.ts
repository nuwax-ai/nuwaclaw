/**
 * MCP Proxy Manager (Electron)
 *
 * 使用 @nuwax-ai/mcp-proxy-ts 纯 Node.js stdio 聚合代理（应用内集成）。
 * Agent 引擎直接 spawn proxy 进程（stdio 直通），无需 HTTP 中间层。
 *
 * proxy 同时支持两种上游传输:
 * - stdio: spawn 子进程（临时 server）
 * - bridge: 连接 PersistentMcpBridge（持久化 server，如 chrome-devtools-mcp）
 *
 * Electron 侧负责：
 * - 从应用内集成资源加载 @nuwax-ai/mcp-proxy-ts
 * - 管理 mcpServers 配置（持久化到 SQLite）
 * - 管理 PersistentMcpBridge 生命周期
 * - 调用 Host Adapter rewriteServersToProxyCommands 注入引擎
 */

import * as path from "path";
import * as fs from "fs";
import * as os from "os";
import log from "electron-log";
import { app } from "electron";
import { t } from "../i18n";
import { getPerfLogger } from "../../bootstrap/logConfig";
import {
  getAppEnv,
  getUvBinPath,
  getNodeBinPath,
  getNodeBinPathWithFallback,
} from "../system/dependencies";
import {
  getAppPaths,
  getBundledMcpProxyDir,
  isInstalledLocally,
} from "./packageLocator";
import { resolveNpmPackageEntry } from "../utils/spawnNoWindow";
import { APP_DATA_DIR_NAME } from "../constants";
import { isWindows, isMacOS } from "../system/shellEnv";
import { persistentMcpBridge } from "./persistentMcpBridge";
import { discoverRemoteMcpTools } from "./discoverRemoteMcpTools";
import { isGuiMcpManagedServerId } from "@shared/guiMcp";
import { getGuiMcpEnabled } from "./guiMcpLocalConfig";
import { getGuiAgentServerUrl } from "./guiAgentServer";
import { getWindowsMcpUrl } from "./windowsMcp";
import { discoverStdioMcpTools } from "./discoverStdioMcpTools";
import {
  hasUnresolvedMcpTemplates,
  isSessionScopedPersistentServer,
  resolveLocalMcpTemplates,
  resolveMcpTemplates,
} from "./mcpHelpers";
import {
  filterEnabledMcpServers,
  mergeMcpServerConfigs,
} from "../utils/mcpServerMerge";
import { readSetting } from "../../db";
import { loadHostAdapter } from "./mcpHostAdapter";
import type {
  BridgeView,
  HostMcpServerEntry,
} from "@nuwax-ai/mcp-proxy-ts/host";

type PerfValue = string | number | boolean | null | undefined;

function formatPerfValue(value: PerfValue): string {
  if (value === null) return "null";
  if (typeof value === "string") {
    return /\s/.test(value) ? JSON.stringify(value) : value;
  }
  return String(value);
}

function formatPerfFields(fields: Record<string, PerfValue>): string {
  const entries = Object.entries(fields).filter(
    ([, value]) => value !== undefined,
  );
  if (entries.length === 0) return "";
  return `  ${entries.map(([key, value]) => `${key}=${formatPerfValue(value)}`).join(" ")}`;
}

function logMcpPerfSummary(
  event: string,
  fields: Record<string, PerfValue>,
  level: "info" | "warn" = "info",
): void {
  const suffix = formatPerfFields(fields);
  const mainMessage = `[McpProxy][perf] ${event}${suffix}`;
  const perfMessage = `[PERF] mcp.${event}${suffix}`;

  if (level === "warn") {
    log.warn(mainMessage);
    getPerfLogger().warn(perfMessage);
    return;
  }

  log.info(mainMessage);
  getPerfLogger().info(perfMessage);
}

// ========== Shared Helpers ==========

/**
 * 同步读取本地 MCP 配置（mcp_local_config，用户在设置界面配置的 MCP）。
 * 供 getAgentMcpConfig 合并：本地优先级最高（本地 > ACP 下发 > 内置 DEFAULT），
 * 同名 server 以本地为准（例如本地 ask-question 覆盖内置 npm 版本）。
 */
function readLocalMcpServers(): Record<string, McpServerEntry> {
  try {
    const config = readSetting("mcp_local_config") as {
      mcpServers?: Record<string, McpServerEntry>;
    } | null;
    return config?.mcpServers ?? {};
  } catch {
    return {};
  }
}

/**
 * Returns the directory containing the app-internal `uv` binary.
 * Priority: bundled resources/uv/bin → ~/.nuwaclaw/bin
 * Returns empty string if uv not found anywhere.
 */
export function getUvBinDir(): string {
  const p = getUvBinPath();
  if (p && fs.existsSync(p)) return path.dirname(p);
  const appBin = path.join(app.getPath("home"), APP_DATA_DIR_NAME, "bin");
  const uvName = isWindows() ? "uv.exe" : "uv";
  if (fs.existsSync(path.join(appBin, uvName))) return appBin;
  return "";
}

/**
 * Resolves `uvx`/`uv` commands to app-internal binaries.
 * - If `uvx`: always rewrite to `<uvBinDir>/uv tool run ...`
 *   (uv >= 0.10 dropped the uvx multicall — invoking the binary as `uvx` no longer
 *    behaves as `uv tool run`; it shows the full `uv` CLI instead)
 * - If `uv`: resolve to `<uvBinDir>/uv`
 */
export function resolveUvCommand(
  command: string,
  args: string[],
  uvBinDir?: string,
): { command: string; args: string[] } {
  if (typeof command !== "string") return { command, args };
  const dir = uvBinDir ?? getUvBinDir();
  if (!dir) return { command, args };

  const base = path.basename(command).replace(/\.(exe)?$/i, "");
  if (base === "uvx") {
    // Always use `uv tool run` — the uvx multicall binary is broken in uv >= 0.10
    const uvName = isWindows() ? "uv.exe" : "uv";
    const uvPath = path.join(dir, uvName);
    if (fs.existsSync(uvPath)) {
      return { command: uvPath, args: ["tool", "run", ...args] };
    }
    return { command, args };
  }
  if (base === "uv") {
    const uvName = isWindows() ? "uv.exe" : "uv";
    const uvPath = path.join(dir, uvName);
    if (fs.existsSync(uvPath)) {
      return { command: uvPath, args };
    }
  }
  return { command, args };
}

/**
 * Resolve npx/npm on Windows to node.exe + npm cli.js (avoids fragile cmd.exe /c quoting).
 */
function resolveWindowsNpmCli(
  binDir: string,
  base: "npx" | "npm",
  args: string[],
): { command: string; args: string[] } | null {
  const nodeExe = path.join(binDir, "node.exe");
  const cliJs = path.join(
    binDir,
    "node_modules",
    "npm",
    "bin",
    base === "npx" ? "npx-cli.js" : "npm-cli.js",
  );
  if (fs.existsSync(nodeExe) && fs.existsSync(cliJs)) {
    return { command: nodeExe, args: [cliJs, ...args] };
  }
  return null;
}

/**
 * Resolves `npx`/`npm` on Windows to node.exe + cli.js when possible.
 *
 * Rationale:
 * - Many Node distributions ship `npx.cmd`/`npm.cmd` (not a bare `npx.exe`)
 * - Spawning .cmd via cmd.exe /c is fragile on Windows (quoting /s quirks)
 * - node.exe + npx-cli.js/npm-cli.js is the same as npx.cmd but reliable
 */
function resolveNpmCliCommand(
  command: string,
  args: string[],
): { command: string; args: string[] } {
  if (!isWindows()) return { command, args };
  if (typeof command !== "string" || command.length === 0)
    return { command, args };

  const base = path.basename(command).replace(/\.(exe|cmd|bat)$/i, "");
  if (base !== "npx" && base !== "npm") return { command, args };

  // Absolute npx.cmd/npm.cmd path → rewrite to node.exe + cli.js
  if (path.isAbsolute(command) && fs.existsSync(command)) {
    const shim = resolveWindowsNpmCli(
      path.dirname(command),
      base as "npx" | "npm",
      args,
    );
    if (shim) return shim;
    return { command, args };
  }

  // Prefer the bundled Node 24 distribution under resources/node/.../bin
  const bundledNode = getNodeBinPath();
  if (bundledNode) {
    const binDir = path.dirname(bundledNode);
    const shim = resolveWindowsNpmCli(binDir, base as "npx" | "npm", args);
    if (shim) return shim;

    const candidate = path.join(binDir, `${base}.cmd`);
    if (fs.existsSync(candidate)) {
      return { command: candidate, args };
    }
    const exeCandidate = path.join(binDir, `${base}.exe`);
    if (fs.existsSync(exeCandidate)) {
      return { command: exeCandidate, args };
    }
  }

  return { command: `${base}.cmd`, args };
}

function guessMcpDiscoverTimeoutMs(command: string, args: string[]): number {
  // Tool discovery is often backed by `npx -y <pkg>` (first run may download),
  // which can easily exceed 5s on Windows/slow networks. Use a larger timeout.
  const base = path.basename(command).toLowerCase();
  const cmd = base.replace(/\.(cmd|exe|bat)$/i, "");
  const looksLikeNpx =
    cmd === "npx" ||
    (cmd === "cmd" &&
      args.some((a) => typeof a === "string" && /npx/i.test(a)));
  if (looksLikeNpx) return 90_000;
  // uv tool run may also install on first run, but generally faster than npx
  if (cmd === "uv" || cmd === "uvx") return 45_000;
  return 15_000;
}

/**
 * Resolve uvx/uv commands inside a `mcp-proxy convert --config '{...}'` bridge entry.
 * Only rewrites inner command paths (uvx → uv tool run); does NOT inject env.
 * Kept for backward compatibility with context_servers that may still use bridge entries.
 */
export function resolveBridgeEntry(
  command: string,
  args: string[],
  uvBinDir?: string,
): { command: string; args: string[] } {
  const dir = uvBinDir ?? getUvBinDir();
  const idx = args.indexOf("--config");
  if (idx < 0 || idx + 1 >= args.length) return { command, args };
  const configStr = args[idx + 1];
  if (typeof configStr !== "string") return { command, args };

  let parsed: {
    mcpServers?: Record<
      string,
      { command?: string; args?: string[]; env?: Record<string, string> }
    >;
  };
  try {
    parsed = JSON.parse(configStr);
  } catch {
    return { command, args };
  }
  const inner = parsed?.mcpServers;
  if (!inner || typeof inner !== "object") return { command, args };

  let changed = false;
  for (const [, srv] of Object.entries(inner)) {
    if (!srv || typeof srv.command !== "string") continue;
    const resolved = resolveUvCommand(srv.command, srv.args || [], dir);
    if (resolved.command !== srv.command) {
      srv.command = resolved.command;
      srv.args = resolved.args;
      changed = true;
    }
  }

  if (!changed) return { command, args };
  const newConfigStr = JSON.stringify(parsed);
  const newArgs = [...args];
  newArgs[idx + 1] = newConfigStr;
  return { command, args: newArgs };
}

/**
 * Extract real MCP servers from a bridge entry (mcp-proxy convert --config '{...}').
 *
 * Bridge entries are a legacy format where the command is "mcp-proxy" and the
 * actual MCP server config is embedded in the --config JSON argument. This function
 * extracts the inner server configs and resolves uvx/uv commands to app-internal paths.
 *
 * @param command - The command string (e.g., "mcp-proxy" or "/path/to/mcp-proxy")
 * @param args - Arguments array, should contain "--config" followed by JSON string
 * @param env - Optional external environment variables to merge with server-specific env.
 *              Note: Server-specific env takes precedence over external env for the same keys.
 * @param uvBinDir - Optional uv binary directory override for resolving uvx commands
 * @returns Extracted MCP servers config, or null if not a valid bridge entry
 *
 * @example
 * ```typescript
 * const result = extractRealMcpServers(
 *   'mcp-proxy',
 *   ['convert', '--config', '{"mcpServers":{"fetch":{"command":"uvx","args":["mcp-server-fetch"]}}}'],
 *   { MY_VAR: 'value' }
 * );
 * // Returns: { fetch: { command: '/path/to/uv', args: ['tool', 'run', 'mcp-server-fetch'], env: { MY_VAR: 'value' } } }
 * ```
 */
export function extractRealMcpServers(
  command: string,
  args: string[],
  env?: Record<string, string>,
  uvBinDir?: string,
): Record<string, McpServerEntry> | null {
  // Must be a bridge entry
  if (command !== "mcp-proxy" && path.basename(command) !== "mcp-proxy")
    return null;

  const dir = uvBinDir ?? getUvBinDir();
  const idx = args.indexOf("--config");
  if (idx < 0 || idx + 1 >= args.length) return null;

  const configStr = args[idx + 1];
  if (typeof configStr !== "string") return null;

  let parsed: {
    mcpServers?: Record<
      string,
      {
        command?: string;
        args?: string[];
        env?: Record<string, string>;
        url?: string;
        transport?: string;
        headers?: Record<string, string>;
        authToken?: string;
      }
    >;
  };
  try {
    parsed = JSON.parse(configStr);
  } catch {
    return null;
  }

  const inner = parsed?.mcpServers;
  if (!inner || typeof inner !== "object") return null;

  // 解析 --allow-tools / --deny-tools / -H（从 convert 模式的参数中提取）
  let allowTools: string[] | undefined;
  let denyTools: string[] | undefined;
  const extraHeaders: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--allow-tools" && i + 1 < args.length) {
      allowTools = args[i + 1]
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (args[i] === "--deny-tools" && i + 1 < args.length) {
      denyTools = args[i + 1]
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (
      (args[i] === "-H" || args[i] === "--header") &&
      i + 1 < args.length
    ) {
      // Parse header format: "Key=Value" or "Key: Value"
      const headerArg = args[i + 1];
      const separatorIndex = headerArg.indexOf("=");
      if (separatorIndex > 0) {
        const key = headerArg.substring(0, separatorIndex).trim();
        const value = headerArg.substring(separatorIndex + 1).trim();
        extraHeaders[key] = value;
      } else {
        // Also support colon format: "Key: Value"
        const colonIndex = headerArg.indexOf(":");
        if (colonIndex > 0) {
          const key = headerArg.substring(0, colonIndex).trim();
          const value = headerArg.substring(colonIndex + 1).trim();
          extraHeaders[key] = value;
        }
      }
    }
  }

  const result: Record<string, McpServerEntry> = {};
  for (const [name, srv] of Object.entries(inner)) {
    if (!srv) continue;

    // URL-based entry (SSE / Streamable HTTP) — pass through as RemoteMcpServerEntry
    // Transport detection is handled by the proxy via detectProtocol() at runtime
    if (typeof srv.url === "string") {
      const transport: "sse" | "streamable-http" | undefined =
        srv.transport === "sse"
          ? "sse"
          : srv.transport === "streamable-http"
            ? "streamable-http"
            : undefined;
      // 合并 headers： srv.headers < extraHeaders（extraHeaders 优先， 可覆盖）
      const mergedHeaders = {
        ...srv.headers,
        ...extraHeaders,
      };
      result[name] = {
        url: srv.url,
        ...(transport ? { transport } : {}),
        ...(Object.keys(mergedHeaders).length > 0
          ? { headers: mergedHeaders }
          : {}),
        ...(srv.authToken ? { authToken: srv.authToken } : {}),
        // 继承 bridge 入口的 allowTools/denyTools 限制
        ...(allowTools ? { allowTools } : {}),
        ...(denyTools ? { denyTools } : {}),
      };
      continue;
    }

    // stdio entry — resolve command/args/env
    if (typeof srv.command !== "string") continue;
    const resolved = resolveUvCommand(srv.command, srv.args || [], dir);
    // Keep explicit env separate until resolveServersConfig supplies the runtime environment.
    // External env overrides, server-specific env takes precedence
    result[name] = {
      command: resolved.command,
      args: resolved.args,
      env: { ...env, ...srv.env },
      ...(allowTools ? { allowTools } : {}),
      ...(denyTools ? { denyTools } : {}),
    };
  }

  return Object.keys(result).length > 0 ? result : null;
}

/**
 * Apply resolveUvCommand + inject full app env for all server entries.
 * Filters out mcp-proxy bridge entries.
 *
 * Uses getAppEnv() to ensure all necessary environment variables are available,
 * including Windows system variables (SystemRoot, COMSPEC, TEMP, etc.)
 * and app-internal tool paths (NODE_PATH, NPM_CONFIG_*, UV_*).
 */
export function resolveServersConfig(
  servers: Record<string, McpServerEntry>,
): Record<string, McpServerEntry> {
  const appEnv = getAppEnv();
  const dir = getUvBinDir();
  const result: Record<string, McpServerEntry> = {};
  for (const [name, entry] of Object.entries(servers)) {
    // 远程类型直接透传，无需 env / uv 解析
    if (isRemoteEntry(entry)) {
      result[name] = entry;
      continue;
    }
    if (entry.command === "mcp-proxy") continue;
    if (typeof entry.command !== "string") continue;
    const resolvedUv = resolveUvCommand(entry.command, entry.args || [], dir);
    const resolved = resolveNpmCliCommand(resolvedUv.command, resolvedUv.args);
    result[name] = {
      command: resolved.command,
      args: resolved.args,
      env: { ...appEnv, ...(entry.env || {}) },
      ...(entry.persistent ? { persistent: true } : {}),
      ...(entry.allowTools ? { allowTools: entry.allowTools } : {}),
      ...(entry.denyTools ? { denyTools: entry.denyTools } : {}),
    };
  }
  return result;
}

// ========== Types ==========

/**
 * chrome-devtools-mcp 启动参数所需的平台/权限上下文。
 * 抽成可注入对象是为了让 `buildChromeDevtoolsMcpArgs` 成为纯函数、可单测
 * （见 mcp.test.ts 中"chrome-devtools-mcp 启动参数"用例组）。
 */
export interface ChromeDevtoolsArgContext {
  isWindows: boolean;
  isMacOS: boolean;
  /** 是否以 root 运行（Linux 下 Chromium 以 root 运行会禁用沙箱） */
  isRoot: boolean;
}

/** 读取当前进程真实的平台/权限上下文 */
export function getChromeDevtoolsArgContext(): ChromeDevtoolsArgContext {
  return {
    isWindows: isWindows(),
    isMacOS: isMacOS(),
    isRoot:
      typeof process.getuid === "function" ? process.getuid() === 0 : false,
  };
}

/**
 * 构造自研 fork `@nuwax-ai/chrome-devtools-mcp` 的启动参数。
 *
 * 三组参数，各自解决一个已发生过的问题：
 *
 * 1. **反检测**（fork 的立身之本）：官方包 puppeteer 默认带 `--enable-automation`，
 *    页面 `navigator.webdriver=true`，登 Google 等账号体系直接触发风控。
 * 2. **`--maxTabs=10`**：chrome-devtools-mcp 默认**无页数上限**，agent 只开不关时
 *    页面会跨会话无限累积——实测 9.8 天攒到 33 个页面 / 6.7GB，而 renderer 随页面
 *    生灭。A/B 实测：24 次 new_page 后 25 页/4.3GB vs 3 页/1.0GB。
 * 3. **容器适配**（仅 root 下的 Linux，即 agent-client 容器场景）：
 *    Chromium 以 root 运行必须 `--no-sandbox`；容器 `/dev/shm` 偏小需
 *    `--disable-dev-shm-usage`，否则渲染进程会因共享内存不足而崩溃。
 *
 * 平台分流的原因：`--no-sandbox` 会关掉 Chromium 沙箱，Mac/Windows 宿主机上
 * 完全没有必要，带了只会削弱安全性。
 */
export function buildChromeDevtoolsMcpArgs(
  ctx: ChromeDevtoolsArgContext = getChromeDevtoolsArgContext(),
): string[] {
  const args = [
    "@nuwax-ai/chrome-devtools-mcp@latest",
    // 反检测：剔除 puppeteer 默认的 --enable-automation，双保险禁掉 AutomationControlled
    "--ignore-default-chrome-arg=--enable-automation",
    "--chrome-arg=--disable-blink-features=AutomationControlled",
    // 页面上限：不设则无限制
    "--maxTabs=10",
    // 关遥测
    "--no-usage-statistics",
  ];

  // root 下的 Linux = 容器场景，需要容器适配参数
  if (ctx.isRoot && !ctx.isWindows && !ctx.isMacOS) {
    args.push(
      "--chrome-arg=--no-sandbox",
      "--chrome-arg=--disable-dev-shm-usage",
    );
  }

  return args;
}

/**
 * 默认 mcpServers 配置（系统级内置服务，始终保留）。
 * - chrome-devtools：persistent，由 PersistentMcpBridge 长连接托管
 *
 * 注：ask-question 与 nuwax-openui 不再内置为默认服务，改由后端通过 ACP
 * agent_config.context_servers 动态下发（command/args/enabled），启停由后端控制。
 */
export const DEFAULT_MCP_PROXY_CONFIG: McpServersConfig = {
  mcpServers: {
    "chrome-devtools": {
      command: "npx",
      args: ["-y", ...buildChromeDevtoolsMcpArgs()],
      persistent: true,
    },
  },
};

/**
 * 为 MCP 服务器配置注入完整应用环境变量
 */
function injectBaseEnvToMcpServers(
  servers: Record<string, McpServerEntry>,
): Record<string, McpServerEntry> {
  const appEnv = getAppEnv();

  const result: Record<string, McpServerEntry> = {};
  for (const [name, entry] of Object.entries(servers)) {
    // 远程类型无需 env 注入
    if (isRemoteEntry(entry)) {
      result[name] = entry;
      continue;
    }
    result[name] = {
      ...entry,
      env: { ...appEnv, ...(entry.env || {}) },
    };
  }
  return result;
}

/** stdio 类型 MCP Server 配置 */
export interface StdioMcpServerEntry {
  command: string;
  args: string[];
  env?: Record<string, string>;
  /** 本地 MCP 管理：是否参与 Agent 会话（缺省由调用方按 false 处理） */
  enabled?: boolean;
  /** 标记为持久化 server（生命周期由 PersistentMcpBridge 管理，而非跟随 ACP session） */
  persistent?: boolean;
  /** 工具白名单（只暴露指定工具） */
  allowTools?: string[];
  /** 工具黑名单（排除指定工具） */
  denyTools?: string[];
}

/** 远程类型 MCP Server 配置 (Streamable HTTP / SSE) */
export interface RemoteMcpServerEntry {
  url: string;
  transport?: "streamable-http" | "sse";
  headers?: Record<string, string>;
  authToken?: string;
  /** Values explicitly supplied for this local server's HTTP header templates. */
  env?: Record<string, string>;
  /** 本地 MCP 管理：是否参与 Agent 会话（缺省由调用方按 false 处理） */
  enabled?: boolean;
  /** 工具白名单（只暴露指定工具） */
  allowTools?: string[];
  /** 工具黑名单（排除指定工具） */
  denyTools?: string[];
}

/** 单个 MCP Server 的配置（mcpServers 格式） */
export type McpServerEntry = StdioMcpServerEntry | RemoteMcpServerEntry;

/** 判断是否为远程类型（有 url 字段） */
export function isRemoteEntry(
  entry: McpServerEntry,
): entry is RemoteMcpServerEntry {
  return "url" in entry;
}

/** mcpServers 配置（传给 @nuwax-ai/mcp-proxy-ts 的 JSON） */
export interface McpServersConfig {
  mcpServers: Record<string, McpServerEntry>;
  /** 工具白名单（只允许指定的工具） */
  allowTools?: string[];
  /** 工具黑名单（排除指定的工具） */
  denyTools?: string[];
}

/** MCP Proxy 运行状态（语义变更：running = "binary 可用" 而非 "进程在运行"） */
export interface McpProxyStatus {
  running: boolean;
  serverCount?: number;
  serverNames?: string[];
  error?: string;
}

// ========== MCP Proxy Manager ==========

/** 含模板语法、按会话运行的 persistent 服务；会话配置不得复用 bridge 中的同名实例。 */
const sessionDependentPersistentServers = new Set<string>();

class McpProxyManager {
  private config: McpServersConfig = JSON.parse(
    JSON.stringify(DEFAULT_MCP_PROXY_CONFIG),
  );
  /** Cached script path — set by start(), avoids fs I/O on every getStatus() poll */
  private cachedScriptPath: string | null = null;
  private proxyConfigDir?: string;
  /** Track whether PersistentMcpBridge has been started (lazy initialization) */
  private bridgeStarted = false;
  /**
   * 进行中的 bridge 启动；并发调用共享同一次启动。
   * 启动本身在 syncMcpLock 内执行，与配置同步的重启、stop() 严格串行。
   */
  private bridgeStartPromise: Promise<void> | null = null;
  private lastError: string | null = null;

  // --- Proxy log tail ---
  private logTailTimer: ReturnType<typeof setInterval> | null = null;
  private logTailOffset = 0;
  private logTailPath: string | null = null;
  /** Base log file path (without date suffix) for computing dated file names */
  private logTailBasePath: string | null = null;

  /**
   * Compute today's dated log file path from base path.
   * e.g. /logs/mcp-proxy.log → /logs/mcp-proxy-2026-03-09.log
   */
  private getDatedLogPath(basePath: string): string {
    const d = new Date();
    const pad2 = (n: number) => String(n).padStart(2, "0");
    const dateStr = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
    const ext = path.extname(basePath);
    const base = basePath.slice(0, basePath.length - ext.length);
    return `${base}-${dateStr}${ext}`;
  }

  /**
   * Switch the watcher to today's dated log file if the date has changed.
   */
  private switchLogTailFile(): void {
    if (!this.logTailBasePath) return;
    const datedPath = this.getDatedLogPath(this.logTailBasePath);
    if (datedPath === this.logTailPath) return;

    // Date changed or first start — switch to new file
    if (this.logTailPath) {
      fs.unwatchFile(this.logTailPath);
    }
    this.logTailPath = datedPath;
    this.logTailOffset = 0;
    // Skip to end of existing file
    try {
      const stat = fs.statSync(datedPath);
      this.logTailOffset = stat.size;
    } catch {
      // File doesn't exist yet
    }
    fs.watchFile(datedPath, { interval: 2000 }, () => {
      this.readLogTailLines();
    });
  }

  /**
   * Read new lines from the current log file and forward to electron-log.
   */
  private readLogTailLines(): void {
    if (!this.logTailPath) return;
    try {
      const stat = fs.statSync(this.logTailPath);
      if (stat.size <= this.logTailOffset) return;
      const fd = fs.openSync(this.logTailPath, "r");
      try {
        const buf = Buffer.alloc(stat.size - this.logTailOffset);
        fs.readSync(fd, buf, 0, buf.length, this.logTailOffset);
        this.logTailOffset = stat.size;
        const text = buf.toString("utf-8");
        for (const line of text.split("\n")) {
          if (line.trim()) {
            log.info(line);
          }
        }
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      // File may not exist yet or was rotated — ignore
    }
  }

  /**
   * Start tailing the proxy log file and forwarding new lines to electron-log.
   * Handles date-based log rotation via a periodic check (every 60s).
   */
  private startLogTail(logBasePath: string): void {
    this.stopLogTail();
    this.logTailBasePath = logBasePath;
    this.logTailOffset = 0;

    // Watch today's file immediately
    this.switchLogTailFile();

    // Periodically check for date rollover (every 60s)
    this.logTailTimer = setInterval(() => {
      this.switchLogTailFile();
    }, 60_000);
  }

  /**
   * Stop tailing the proxy log file.
   */
  private stopLogTail(): void {
    if (this.logTailTimer) {
      clearInterval(this.logTailTimer);
      this.logTailTimer = null;
    }
    if (this.logTailPath) {
      fs.unwatchFile(this.logTailPath);
      this.logTailPath = null;
    }
    this.logTailBasePath = null;
    this.logTailOffset = 0;
  }

  /**
   * 解析 @nuwax-ai/mcp-proxy-ts 脚本路径（disk lookup，不使用缓存）
   *
   * 优先级：
   * 1. NUWAX_MCP_PROXY_LOCAL_PATH 环境变量（开发调试，可选）
   * 2. 应用内集成版本（resources/mcp-proxy-ts）
   *
   * 开发和生产模式统一使用 resources/ 目录，确保行为一致
   */
  private resolveProxyScriptPath(): string | null {
    const pkgName = "@nuwax-ai/mcp-proxy-ts";

    // 1. 开发模式：优先使用环境变量指定的本地路径（可选）
    const localDevPath = process.env.NUWAX_MCP_PROXY_LOCAL_PATH;
    if (localDevPath) {
      const entry = resolveNpmPackageEntry(localDevPath, pkgName);
      if (entry) {
        log.info(
          `[McpProxy] 🔍 resolveProxyScriptPath: using local dev build: ${entry}`,
        );
        return entry;
      }
      log.warn(
        `[McpProxy] 🔍 NUWAX_MCP_PROXY_LOCAL_PATH=${localDevPath}: no valid entry, trying other paths`,
      );
    }

    // 2. 应用内集成版本（bundled resources）- 开发和生产统一
    const bundledDir = getBundledMcpProxyDir();
    if (bundledDir) {
      const entry = resolveNpmPackageEntry(bundledDir, pkgName);
      if (entry) {
        log.info(
          `[McpProxy] 🔍 resolveProxyScriptPath: using bundled app resources: ${entry}`,
        );
        return entry;
      }
    }

    log.warn(
      `[McpProxy] 🔍 resolveProxyScriptPath: ${pkgName} not found; run npm run prepare:mcp-proxy`,
    );
    return null;
  }

  /**
   * 获取脚本路径（仅返回缓存值，需先调用 start() 填充）
   */
  private getProxyScriptPath(): string | null {
    return this.cachedScriptPath;
  }

  /**
   * 从当前配置中提取标记为 persistent 的 servers
   */
  getPersistentServers(): Record<string, StdioMcpServerEntry> {
    const result: Record<string, StdioMcpServerEntry> = {};
    const servers = filterEnabledMcpServers(
      mergeMcpServerConfigs(this.config.mcpServers, readLocalMcpServers()),
    );
    for (const [name, entry] of Object.entries(servers)) {
      if (isRemoteEntry(entry) || !entry.persistent) continue;
      // 含模板语法的 persistent 服务一律按会话运行，不进全局 bridge
      if (
        isSessionScopedPersistentServer(entry) ||
        sessionDependentPersistentServers.has(name)
      ) {
        continue;
      }
      result[name] = entry;
    }
    return result;
  }

  /**
   * 从当前配置中提取所有 stdio 类型 servers（包括 persistent 和临时）
   */
  getAllStdioServers(): Record<string, StdioMcpServerEntry> {
    const result: Record<string, StdioMcpServerEntry> = {};
    for (const [name, entry] of Object.entries(this.config.mcpServers)) {
      if (!isRemoteEntry(entry)) result[name] = entry;
    }
    return result;
  }

  /**
   * start() → 验证 binary 可用性并刷新缓存 + 启动 PersistentMcpBridge（持久化 servers）
   * proxy 进程的生命周期由 Agent 引擎管理（通过 getAgentMcpConfig 注入）
   */
  async start(): Promise<{ success: boolean; error?: string }> {
    // 优先从应用 node_modules（npm 依赖）或 ~/.nuwaclaw/node_modules 解析
    this.cachedScriptPath = this.resolveProxyScriptPath();
    if (!this.cachedScriptPath) {
      this.cachedScriptPath = null;
      if (!isInstalledLocally("@nuwax-ai/mcp-proxy-ts")) {
        const err = t("Claw.MCP.notInstalled");
        this.lastError = err;
        return { success: false, error: err };
      }
      const err = t("Claw.MCP.entryNotFound");
      this.lastError = err;
      return { success: false, error: err };
    }
    log.info("[McpProxy] @nuwax-ai/mcp-proxy-ts ready:", this.cachedScriptPath);

    // Start tailing proxy log file so its output appears in main.log
    const proxyLogFile = path.join(
      app.getPath("home"),
      APP_DATA_DIR_NAME,
      "logs",
      "mcp-proxy.log",
    );
    this.startLogTail(proxyLogFile);

    // 验证内置 Node.js 资源存在
    const nodeBinPath = getNodeBinPath();
    if (!nodeBinPath) {
      log.warn("[McpProxy] ⚠️ Bundled Node.js resources not found");
      log.warn(
        "[McpProxy] Run the following command to download Node.js resources:",
      );
      log.warn("[McpProxy]   npm run prepare:node");
      log.warn("[McpProxy] Or run full preparation:");
      log.warn("[McpProxy]   npm run prepare:all");
    }

    this.lastError = null;
    return { success: true };
  }

  /**
   * stop() → 清除缓存状态 + 停止 PersistentMcpBridge
   *
   * 在 syncMcpLock 内执行：会等在途的 bridge 启动/重启结束后再停止，三者不会交错。
   *
   * 默认保留会话级代理配置文件：面板可以单独停止 MCP 而不销毁引擎，已有引擎新建会话时代理
   * 仍要读取这些文件（代理读不到会直接退出）。只有在引擎已全部销毁的流程（停止/重启全部服务）
   * 才传入 purgeSessionConfigs；退出时的清理由 cleanup() 负责。
   */
  async stop(options: { purgeSessionConfigs?: boolean } = {}): Promise<{
    success: boolean;
  }> {
    this.stopLogTail();
    this.cachedScriptPath = null;
    this.lastError = null;
    await withSyncMcpLock(async () => {
      // 先删配置再停 bridge：bridge.stop() 可能挂起，含凭证的配置不应因此残留
      if (options.purgeSessionConfigs) this.removeProxyConfigDir();
      this.bridgeStarted = false;
      try {
        await persistentMcpBridge.stop();
        // 重置 bridge 配置缓存，确保下次启动会重新加载
        lastBridgeConfig = null;
      } catch (e) {
        log.warn("[McpProxy] PersistentMcpBridge stop error:", e);
      }
    }, "stop");
    return { success: true };
  }

  /**
   * markBridgeStarted() → 外部调用方（如 syncMcpConfigToProxyAndReload）直接启动了 bridge 后，
   * 通过此方法同步 bridgeStarted 标志，防止 ensureBridgeStarted() 在同一请求内再次重启 bridge。
   */
  markBridgeStarted(): void {
    this.bridgeStarted = true;
  }

  /** 标记按会话运行的 persistent 服务（含模板语法）；其会话配置与工具发现都忽略 bridge 中的同名实例。 */
  markSessionDependentPersistentServers(names: string[]): void {
    for (const name of names) sessionDependentPersistentServers.add(name);
  }

  /**
   * ensureBridgeStarted() → 启动 PersistentMcpBridge（已启动则直接命中缓存返回）
   *
   * 设计原则：bridge 只管理 persistent 服务（如 chrome-devtools），动态 MCP 不进 bridge，
   * 由 mcp-proxy 按需 spawn（getAgentMcpConfig 对无 bridge URL 的 server 降级为 stdio）。
   *
   * 缓存逻辑：bridgeStarted 标志为 true 时，直接 return，不重复启动。
   *
   * 串行化：并发调用共享同一次启动；启动在 syncMcpLock 内执行，与配置同步的重启、stop()
   * 共用这一把锁。代理的 start() 只在上一轮启动完成后才会先 stop 再重启，并发调用会合并
   * servers 并泄漏子进程与 HTTP 监听；而锁外互相等待会形成环，所以各方的等待只发生在锁上。
   */
  async ensureBridgeStarted(): Promise<void> {
    const startedAt = Date.now();
    if (this.bridgeStarted) {
      // 缓存命中：bridge 已在运行，无需重复启动
      logMcpPerfSummary("ensureBridge.summary", {
        branch: "cache_hit",
        elapsedMs: Date.now() - startedAt,
      });
      return;
    }
    if (!this.bridgeStartPromise) {
      const starting = withSyncMcpLock(
        () => this.startBridgeOnce(),
        "ensureBridge",
      );
      // 成功与失败都只结算一次；失败后清除，下一次调用可重试
      this.bridgeStartPromise = starting.finally(() => {
        this.bridgeStartPromise = null;
      });
    }
    await this.bridgeStartPromise;
  }

  /** 在 syncMcpLock 内执行：排在前面的同步或 stop() 可能已经改变了 bridge 的状态。 */
  private async startBridgeOnce(): Promise<void> {
    const startedAt = Date.now();
    // 持锁期间前面的同步可能已经启动了 bridge
    if (this.bridgeStarted) return;

    // 只将 persistent 标记的 server 纳入 bridge（如 chrome-devtools）
    // 动态 MCP 不进 bridge，走 mcp-proxy stdio 按需 spawn
    const persistentServers = this.getPersistentServers();
    if (Object.keys(persistentServers).length > 0) {
      try {
        const resolvedServers = resolveServersConfig(
          resolveLocalMcpTemplates(persistentServers),
        ) as Record<string, StdioMcpServerEntry>;
        await persistentMcpBridge.start(resolvedServers);
        this.bridgeStarted = true;
        log.info(
          "[McpProxy] PersistentMcpBridge started (persistent servers):",
          Object.keys(resolvedServers).join(", "),
        );
        logMcpPerfSummary("ensureBridge.summary", {
          branch: "started",
          persistentCount: Object.keys(resolvedServers).length,
          elapsedMs: Date.now() - startedAt,
        });
      } catch (e) {
        log.error("[McpProxy] PersistentMcpBridge start failed:", e);
        logMcpPerfSummary(
          "ensureBridge.summary",
          {
            branch: "failed",
            persistentCount: Object.keys(persistentServers).length,
            elapsedMs: Date.now() - startedAt,
            error: e instanceof Error ? e.message : String(e),
          },
          "warn",
        );
        throw e;
      }
    } else {
      this.bridgeStarted = true;
      logMcpPerfSummary("ensureBridge.summary", {
        branch: "no_persistent",
        elapsedMs: Date.now() - startedAt,
      });
    }
  }

  /**
   * restart() → 仅验证 binary 可用性
   */
  async restart(): Promise<{ success: boolean; error?: string }> {
    return this.start();
  }

  /**
   * 获取运行状态（使用缓存路径，避免频繁磁盘 I/O）
   */
  getStatus(): McpProxyStatus {
    const serverNames = Object.keys(this.config.mcpServers || {});
    return {
      running: !!this.cachedScriptPath,
      serverCount: serverNames.length,
      serverNames,
      error:
        !this.cachedScriptPath && this.lastError ? this.lastError : undefined,
    };
  }

  /**
   * 获取当前 mcpServers 配置
   */
  getConfig(): McpServersConfig {
    return this.config;
  }

  /**
   * 设置 mcpServers 配置
   */
  setConfig(config: McpServersConfig): void {
    this.config = config;
  }

  /**
   * 添加一个 MCP Server 到配置
   */
  addServer(id: string, entry: McpServerEntry): void {
    this.config.mcpServers[id] = entry;
  }

  /**
   * 移除一个 MCP Server 从配置
   */
  removeServer(id: string): void {
    delete this.config.mcpServers[id];
  }

  /**
   * 获取 Agent 引擎需要的 MCP 配置
   *
   * 所有 server 统一经 @nuwax-ai/mcp-proxy-ts Host Adapter 改写：
   * - persistent server（如 chrome-devtools）→ bridge URL（长连接 PersistentMcpBridge）
   * - 动态 MCP server → stdio，由 proxy 按需 spawn
   * - 远程 server（url 类型）→ 透传进 proxy config
   *
   * 使用应用内置 Node（getNodeBinPathWithFallback）spawn proxy。
   *
   * @param projectId - 可选的项目/会话标识，用于区分不同会话的日志文件
   * @param requestServers - 本次会话已合并并展开的 MCP 配置
   */
  getAgentMcpConfig(
    projectId?: string,
    requestServers?: Record<string, McpServerEntry>,
  ): Record<
    string,
    { command: string; args: string[]; env?: Record<string, string> }
  > | null {
    // 会话配置只使用本次请求和本地设置，避免跨会话复用动态 MCP 或已展开的身份。
    const servers = filterEnabledMcpServers(
      requestServers
        ? mergeMcpServerConfigs(
            DEFAULT_MCP_PROXY_CONFIG.mcpServers,
            requestServers,
          )
        : mergeMcpServerConfigs(
            this.config.mcpServers,
            resolveLocalMcpTemplates(readLocalMcpServers()),
          ),
    );
    let effectiveServers = servers;
    if (!requestServers) {
      const skipped: string[] = [];
      effectiveServers = Object.fromEntries(
        Object.entries(servers).filter(([name, entry]) => {
          if (hasUnresolvedMcpTemplates(entry)) {
            skipped.push(name);
            return false;
          }
          return true;
        }),
      );
      if (skipped.length > 0) {
        log.warn(
          "[McpProxy] Skipped MCP servers with unresolved templates in no-argument path:",
          skipped,
        );
      }
    } else {
      // 会话路径不跳过未解析的服务（保持原有透传行为），但按名字记录，便于定位连接失败的原因
      const unresolved = Object.entries(servers)
        .filter(([, entry]) => hasUnresolvedMcpTemplates(entry))
        .map(([name]) => name);
      if (unresolved.length > 0) {
        log.warn(
          "[McpProxy] MCP servers still contain unresolved templates after session expansion (passed through unchanged):",
          unresolved,
        );
      }
    }
    if (!effectiveServers || Object.keys(effectiveServers).length === 0) {
      return null;
    }

    const scriptPath = this.getProxyScriptPath();

    // Electron 特有：uv/npx 解析 + appEnv 注入；远程透传
    const hostMap: Record<string, HostMcpServerEntry> = {};
    for (const [name, entry] of Object.entries(effectiveServers)) {
      if (isRemoteEntry(entry)) {
        hostMap[name] = entry;
        continue;
      }
      const resolved = resolveServersConfig({ [name]: entry });
      if (resolved[name]) {
        hostMap[name] = resolved[name] as HostMcpServerEntry;
      }
    }
    if (Object.keys(hostMap).length === 0) return null;

    if (scriptPath) {
      const nodeBinPath = getNodeBinPathWithFallback();
      if (!nodeBinPath) {
        log.error("[McpProxy] Node.js not found, MCP proxy cannot start");
        log.error(
          '[McpProxy] Run "npm run prepare:node" to download Node.js resources',
        );
        return null;
      }

      const logsDir = path.join(app.getPath("home"), APP_DATA_DIR_NAME, "logs");
      if (!fs.existsSync(logsDir)) {
        fs.mkdirSync(logsDir, { recursive: true });
      }

      // Proxy configs can contain credentials and per-session identity headers.
      // 目录可能已被系统临时文件清理移除：重建时仍走 mkdtemp 以保持私有权限，
      // 而不是由 Host Adapter 以默认权限补建。
      if (this.proxyConfigDir && !fs.existsSync(this.proxyConfigDir)) {
        this.proxyConfigDir = undefined;
      }
      this.proxyConfigDir ??= fs.mkdtempSync(
        path.join(os.tmpdir(), "nuwax-mcp-configs-"),
      );
      const result = loadHostAdapter().rewriteServersToProxyCommands(hostMap, {
        proxyScriptPath: scriptPath,
        nodeBinPath,
        configDir: this.proxyConfigDir,
        logDir: logsDir,
        projectId,
        allowTools: this.config.allowTools,
        denyTools: this.config.denyTools,
        bridge: this.bridgeViewForSession(),
        fallbackToDirectStdio: false,
      });

      if (result) {
        log.info(
          `[McpProxy] Built ${Object.keys(result).length} per-server MCP proxy config(s)`,
        );
      }
      return result;
    }

    // fallback: 无 proxy 脚本时直接返回各 server 的 stdio 配置
    return loadHostAdapter().rewriteServersToProxyCommands(hostMap, {
      proxyScriptPath: null,
      allowTools: this.config.allowTools,
      denyTools: this.config.denyTools,
      bridge: this.bridgeViewForSession(),
      fallbackToDirectStdio: true,
    });
  }

  /**
   * 会话可用的 bridge 视图。
   * 已确认依赖会话变量的 persistent 服务不得复用全局 bridge 中的实例（包括并发启动残留的实例），
   * 以便本会话始终使用自己展开后的配置。
   */
  private bridgeViewForSession(): BridgeView | null {
    if (!persistentMcpBridge.isRunning()) return null;
    return {
      isRunning: () => persistentMcpBridge.isRunning(),
      getBridgeUrl: (name: string) =>
        sessionDependentPersistentServers.has(name)
          ? null
          : persistentMcpBridge.getBridgeUrl(name),
    };
  }

  /**
   * 发现指定 MCP 服务器的工具列表
   * 临时启动 MCP 服务器，调用 tools/list，然后关闭
   */
  async discoverTools(
    serverId: string,
    draftConfig?: McpServersConfig,
  ): Promise<string[]> {
    // 优先使用调用方传入的草稿配置（编辑器测试、未保存的列表项），否则读 SQLite
    let servers: Record<string, McpServerEntry> = {};
    if (draftConfig?.mcpServers) {
      servers = draftConfig.mcpServers;
    } else {
      const { getDb } = await import("../../db");
      const db = getDb();
      const saved = db
        ?.prepare("SELECT value FROM settings WHERE key = ?")
        .get("mcp_local_config") as { value: string } | undefined;
      if (saved) {
        try {
          const config = JSON.parse(saved.value);
          servers = config?.mcpServers ?? {};
        } catch {
          // 解析失败时 servers 保持为空
        }
      }
    }
    const server = servers[serverId];
    if (!server) {
      throw new Error(`MCP server not found: ${serverId}`);
    }
    let entry: McpServerEntry = resolveMcpTemplates(server, server.env);

    if (isRemoteEntry(entry)) {
      if (isGuiMcpManagedServerId(serverId)) {
        if (!getGuiMcpEnabled()) {
          throw new Error(t("Claw.MCP.list.guiMcpDisabledForTest"));
        }
        const liveUrl = isWindows()
          ? getWindowsMcpUrl()
          : getGuiAgentServerUrl();
        if (!liveUrl) {
          throw new Error(t("Claw.MCP.list.guiMcpNotRunning"));
        }
        entry = { ...entry, url: liveUrl };
      }
      try {
        return await discoverRemoteMcpTools(entry);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        throw new Error(t("Claw.MCP.list.testFailed", msg));
      }
    }

    // Reuse PersistentMcpBridge when this server is already running there
    // (local mcp_local_config may omit `persistent` even though bridge has the server)
    const bridgeUrl = this.bridgeViewForSession()?.getBridgeUrl(serverId);
    if (bridgeUrl) {
      log.info(
        `[McpProxy] Tool discovery via PersistentMcpBridge: ${bridgeUrl}`,
      );
      try {
        return await discoverRemoteMcpTools({
          url: bridgeUrl,
          transport: "streamable-http",
        });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        throw new Error(t("Claw.MCP.list.testFailed", msg));
      }
    }

    const resolved = resolveServersConfig({ [serverId]: entry });
    const resolvedEntry = resolved[serverId];
    if (!resolvedEntry || isRemoteEntry(resolvedEntry)) {
      throw new Error("Failed to resolve MCP server config");
    }

    const timeoutMs = guessMcpDiscoverTimeoutMs(
      resolvedEntry.command,
      resolvedEntry.args,
    );
    return discoverStdioMcpTools(resolvedEntry, { timeoutMs });
  }

  private removeProxyConfigDir(): void {
    if (!this.proxyConfigDir) return;
    try {
      fs.rmSync(this.proxyConfigDir, { recursive: true, force: true });
      this.proxyConfigDir = undefined;
    } catch (e) {
      log.warn("[McpProxy] Proxy config cleanup error:", e);
    }
  }

  /**
   * 清理（退出时调用）— 停止 PersistentMcpBridge + kill 子进程
   */
  async cleanup(): Promise<void> {
    this.stopLogTail();
    // 先尝试删除，避免 bridge.stop() 挂起时敏感配置残留；stop 后再重试一次释放文件句柄。
    this.removeProxyConfigDir();
    try {
      await persistentMcpBridge.stop();
    } catch (e) {
      log.warn("[McpProxy] PersistentMcpBridge cleanup error:", e);
    } finally {
      this.removeProxyConfigDir();
    }
  }
}

// ========== Exports ==========

export const mcpProxyManager = new McpProxyManager();

/** 上次用于启动 PersistentMcpBridge 的配置（用于避免不必要的重启） */
let lastBridgeConfig: Record<string, StdioMcpServerEntry> | null = null;

/**
 * MCP bridge 状态变更的互斥锁（Promise 链）。
 * 持有者：syncMcpConfigToProxyAndReload（含 bridge 重启）、ensureBridgeStarted 的启动、stop()。
 * 防止并行执行导致 MCP 安装冲突（Windows 上 npx 并行安装可能报错）以及 bridge 的并发 start。
 *
 * 注意：锁不可重入，持锁期间不得再调用任何会请求这把锁的函数，也不得在锁外等待其它持锁/排队者。
 */
let syncMcpLock: Promise<void> = Promise.resolve();

async function withSyncMcpLock<T>(
  fn: () => Promise<T>,
  label = "sync",
): Promise<T> {
  const requestedAt = Date.now();
  const previousLock = syncMcpLock;
  let releaseLock: () => void;
  const currentLock = new Promise<void>((resolve) => {
    releaseLock = resolve;
  });
  syncMcpLock = currentLock;

  await previousLock; // 等待前面的锁释放
  const lockWaitMs = Date.now() - requestedAt;
  const runStartedAt = Date.now();
  try {
    return await fn();
  } finally {
    const runMs = Date.now() - runStartedAt;
    const totalMs = Date.now() - requestedAt;
    logMcpPerfSummary("sync.lock.summary", {
      label,
      lockWaitMs,
      runMs,
      totalMs,
    });
    releaseLock!();
  }
}

/** 比较两个 stdio 配置是否相等 */
function configsEqual(
  a: Record<string, StdioMcpServerEntry>,
  b: Record<string, StdioMcpServerEntry> | null,
): boolean {
  if (!b) return false;
  const aKeys = Object.keys(a).sort();
  const bKeys = Object.keys(b).sort();
  if (aKeys.length !== bKeys.length) return false;
  if (aKeys.join(",") !== bKeys.join(",")) return false;

  for (const key of aKeys) {
    const entryA = a[key];
    const entryB = b[key];
    if (entryA.command !== entryB.command) return false;
    if (JSON.stringify(entryA.args) !== JSON.stringify(entryB.args))
      return false;
    if (JSON.stringify(entryA.env || {}) !== JSON.stringify(entryB.env || {}))
      return false;
    // persistent 标志必须一致
    if (entryA.persistent !== entryB.persistent) return false;
  }
  return true;
}

/**
 * 将 mcpServers 配置同步到 MCP Proxy 配置并持久化，同时动态重启 PersistentMcpBridge。
 *
 * 设计原则：
 * - chrome-devtools 默认服务（DEFAULT_MCP_PROXY_CONFIG）始终保留，必须运行
 * - 动态 MCP server 根据传入的 mcpServers 增删：传入为空时仅保留默认服务
 * - 配置未变化时（configsEqual）跳过 bridge 重启，避免无谓抖动
 *
 * 调用时机：每次 ACP 下发 context_servers 时（包括空列表，代表"清空动态 MCP"）
 */
export async function syncMcpConfigToProxyAndReload(
  mcpServers: Record<string, McpServerEntry>,
): Promise<void> {
  await withSyncMcpLock(async () => {
    const syncStartedAt = Date.now();
    // 注意：mcpServers 可以为空（用户删除了所有动态 MCP).此时应重置为仅默认服务，
    // 不在这里提前返回，让后续逻辑重置 bridge 到仅含 persistent 默认服务（chrome-devtools）的状态。

    // 会话依赖标记跟随当前配置：条目已删除或已不含模板时清除。
    // 否则用带模板的条目覆盖内置服务（如 chrome-devtools）后再删除它，内置服务会在
    // 进程内一直被排除在 bridge 之外。
    for (const name of [...sessionDependentPersistentServers]) {
      const current =
        mcpServers?.[name] ?? DEFAULT_MCP_PROXY_CONFIG.mcpServers[name];
      if (
        !current ||
        typeof current !== "object" ||
        !isSessionScopedPersistentServer(current)
      ) {
        sessionDependentPersistentServers.delete(name);
      }
    }

    // 提取真实服务（过滤旧桥接项 command==='mcp-proxy')
    const extractStartedAt = Date.now();
    const realOnly: Record<string, McpServerEntry> = {};
    for (const [name, entry] of Object.entries(mcpServers || {})) {
      if (!entry) continue;
      if (isRemoteEntry(entry)) {
        // 远程类型直接透传
        realOnly[name] = entry;
      } else {
        if (entry.command === "mcp-proxy") continue;
        if (typeof entry.command !== "string") continue;
        realOnly[name] = {
          command: entry.command,
          args: Array.isArray(entry.args) ? entry.args : [],
          env: entry.env,
          ...(sessionDependentPersistentServers.has(name)
            ? { persistent: false }
            : entry.persistent
              ? { persistent: true }
              : {}),
          ...(entry.allowTools ? { allowTools: entry.allowTools } : {}),
          ...(entry.denyTools ? { denyTools: entry.denyTools } : {}),
        };
      }
    }
    const extractMs = Date.now() - extractStartedAt;
    // realOnly 为空时（用户删除了所有动态 MCP）不提前返回，
    // 继续执行以确保 bridge 仅运行 persistent 默认服务（chrome-devtools）

    // 始终以默认服务为基础，再叠加动态 MCP：
    //   - 用户删除所有动态 MCP → merged 仅含默认服务（chrome-devtools）
    //   - 用户删除部分动态 MCP → merged 含默认服务 + 剩余动态 MCP
    //   - 用户新增动态 MCP    → merged 含默认服务 + 所有动态 MCP
    const merged = mergeMcpServerConfigs(
      DEFAULT_MCP_PROXY_CONFIG.mcpServers,
      realOnly,
    );

    // 为所有 MCP 服务器注入基础环境变量（包括 PATH）
    const prepareStartedAt = Date.now();
    const mergedWithEnv = injectBaseEnvToMcpServers(merged);

    // Bridge 只管理 persistent 服务（如 chrome-devtools），动态 MCP 不进 bridge。
    // 变更检测和重启均只针对 persistent servers，避免动态 MCP 变化时重启 chrome-devtools。
    const persistentOnly = Object.fromEntries(
      Object.entries(merged).filter(
        ([, e]) => !isRemoteEntry(e) && (e as StdioMcpServerEntry).persistent,
      ),
    ) as Record<string, StdioMcpServerEntry>;
    // 含模板语法的 persistent 服务一律按会话运行：bridge 的配置只取决于本地配置本身、不随会话变化，
    // 因此后到的会话不会触发 bridge 重启（重启会换端口，导致已有会话的 MCP 断开）。
    const persistentForBridgeEntries: Array<[string, StdioMcpServerEntry]> = [];
    const skippedPersistent: string[] = [];
    for (const [name, entry] of Object.entries(persistentOnly)) {
      if (
        isSessionScopedPersistentServer(entry) ||
        sessionDependentPersistentServers.has(name)
      ) {
        skippedPersistent.push(name);
      } else {
        persistentForBridgeEntries.push([name, entry]);
      }
    }
    if (skippedPersistent.length > 0) {
      log.info(
        "[McpProxy] Persistent servers with templates will run per-session:",
        skippedPersistent,
      );
    }
    const persistentForBridge = Object.fromEntries(persistentForBridgeEntries);
    const resolvedPersistent = resolveServersConfig(
      persistentForBridge,
    ) as Record<string, StdioMcpServerEntry>;
    const prepareMs = Date.now() - prepareStartedAt;

    // 更新内存配置（动态 MCP + 默认服务一并写入，供 getAgentMcpConfig 使用）
    const setConfigStartedAt = Date.now();
    const existing = mcpProxyManager.getConfig();
    mcpProxyManager.setConfig({
      mcpServers: mergedWithEnv,
      allowTools: existing.allowTools,
      denyTools: existing.denyTools,
    });
    const setConfigMs = Date.now() - setConfigStartedAt;

    // Persistent servers 未变化 → 跳过 DB 写入和 bridge 重启（动态 MCP 变化不影响 bridge）
    if (configsEqual(resolvedPersistent, lastBridgeConfig)) {
      log.info(
        "[McpProxy] ✅ Persistent bridge config unchanged, skipping restart (dynamic MCP via stdio)",
      );
      mcpProxyManager.markBridgeStarted();
      logMcpPerfSummary("sync.summary", {
        branch: "persistent_unchanged",
        inputCount: Object.keys(mcpServers || {}).length,
        dynamicCount: Object.keys(realOnly).length,
        mergedCount: Object.keys(mergedWithEnv).length,
        persistentCount: Object.keys(resolvedPersistent).length,
        extractMs,
        prepareMs,
        setConfigMs,
        totalMs: Date.now() - syncStartedAt,
      });
      return;
    }

    // Persistent servers 有变化（如 chrome-devtools 配置变更）→ 持久化并重启 bridge
    log.info(
      "[McpProxy] Syncing MCP config — full:",
      Object.keys(mergedWithEnv).join(", "),
    );
    const persistStartedAt = Date.now();
    try {
      const { getDb } = await import("../../db");
      const db = getDb();
      if (db) {
        db.prepare(
          "INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)",
        ).run("mcp_proxy_config", JSON.stringify(mcpProxyManager.getConfig()));
        log.info("[McpProxy] MCP config persisted");
      }
    } catch (e) {
      log.warn("[McpProxy] Failed to persist MCP config:", e);
    }
    const persistMs = Date.now() - persistStartedAt;

    // 只重启 persistent servers（chrome-devtools），动态 MCP 不进 bridge，走 mcp-proxy stdio
    const bridgeRestartStartedAt = Date.now();
    try {
      log.info(
        "[McpProxy] 🔄 Persistent bridge config changed, restarting:",
        Object.keys(resolvedPersistent).join(", "),
      );
      await persistentMcpBridge.start(resolvedPersistent);
      const bridgeRestartMs = Date.now() - bridgeRestartStartedAt;
      lastBridgeConfig = resolvedPersistent;
      mcpProxyManager.markBridgeStarted();
      log.info("[McpProxy] PersistentMcpBridge restarted with updated config");
      logMcpPerfSummary("sync.summary", {
        branch: "persistent_restarted",
        inputCount: Object.keys(mcpServers || {}).length,
        dynamicCount: Object.keys(realOnly).length,
        mergedCount: Object.keys(mergedWithEnv).length,
        persistentCount: Object.keys(resolvedPersistent).length,
        extractMs,
        prepareMs,
        setConfigMs,
        persistMs,
        bridgeRestartMs,
        totalMs: Date.now() - syncStartedAt,
      });
    } catch (e) {
      const bridgeRestartMs = Date.now() - bridgeRestartStartedAt;
      lastBridgeConfig = null;
      log.warn("[McpProxy] PersistentMcpBridge restart after sync failed:", e);
      logMcpPerfSummary(
        "sync.summary",
        {
          branch: "persistent_restart_failed",
          inputCount: Object.keys(mcpServers || {}).length,
          dynamicCount: Object.keys(realOnly).length,
          mergedCount: Object.keys(mergedWithEnv).length,
          persistentCount: Object.keys(resolvedPersistent).length,
          extractMs,
          prepareMs,
          setConfigMs,
          persistMs,
          bridgeRestartMs,
          totalMs: Date.now() - syncStartedAt,
          error: e instanceof Error ? e.message : String(e),
        },
        "warn",
      );
    }
  });
}

/**
 * 发现指定 MCP 服务器的工具列表
 */
export async function discoverMcpTools(
  serverId: string,
  draftConfig?: McpServersConfig,
): Promise<string[]> {
  return mcpProxyManager.discoverTools(serverId, draftConfig);
}
