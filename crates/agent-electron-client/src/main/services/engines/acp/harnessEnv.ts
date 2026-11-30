import * as fs from "node:fs";
import * as path from "node:path";
import log from "electron-log";
import {
  adapterSupportsHarnessLogDir,
  HARNESS_LOG_DIR_MIN_ADAPTER_VERSION,
} from "./harnessLogDirSupport";
import { resolveOpenAICompatModel } from "./openAICompatRouting";
import { resolveHarnessHome } from "./harnessHome";

interface HarnessModelConfig {
  model?: string;
  baseUrl?: string;
  apiKey?: string;
  apiProtocol?: string;
  env?: Record<string, string>;
}

type OpenAIRouteEnv = Partial<
  Record<"OPENAI_BASE_URL" | "OPENAI_API_KEY", string>
>;

function takeAliasedEnv(
  env: Record<string, string>,
  name: string,
): string | undefined {
  const modern = `NUWAX_${name}`;
  const legacy = `CODEX_${name}`;
  const value = env[modern]?.trim() || env[legacy]?.trim();
  delete env[modern];
  delete env[legacy];
  return value;
}

/** 配置 Harness 模型路由，并返回是否需要 ACP API key 登录。 */
export function applyHarnessModelEnv(
  config: HarnessModelConfig,
  env: Record<string, string>,
  hostOpenAI: OpenAIRouteEnv = env,
): boolean {
  const routes = [
    {
      baseUrl: hostOpenAI.OPENAI_BASE_URL?.trim(),
      apiKey: hostOpenAI.OPENAI_API_KEY?.trim(),
    },
    { baseUrl: config.baseUrl?.trim(), apiKey: config.apiKey?.trim() },
    {
      baseUrl: config.env?.OPENAI_BASE_URL?.trim(),
      apiKey: config.env?.OPENAI_API_KEY?.trim(),
    },
    {
      baseUrl: takeAliasedEnv(env, "BASE_URL"),
      apiKey: takeAliasedEnv(env, "API_KEY"),
    },
  ];
  // URL 与凭据必须成对读取，宿主和请求环境合并后无法再区分凭据来源。
  const route =
    routes.find(({ baseUrl, apiKey }) => baseUrl && apiKey) ??
    routes.find(({ baseUrl }) => baseUrl);
  const apiKey = route
    ? route.apiKey
    : config.apiKey?.trim() ||
      routes.find((candidate) => candidate.apiKey)?.apiKey;
  delete env.OPENAI_BASE_URL;
  delete env.OPENAI_API_KEY;
  if (route?.baseUrl) env.NUWAX_BASE_URL = route.baseUrl;
  if (apiKey) env[route ? "NUWAX_API_KEY" : "OPENAI_API_KEY"] = apiKey;

  const envModel = takeAliasedEnv(env, "MODEL");
  const model = resolveOpenAICompatModel({
    model: config.model,
    envModel: envModel || env.OPENCODE_MODEL || env.ANTHROPIC_MODEL,
  });
  if (model) env.NUWAX_MODEL = model.providerModel;
  env.NUWAX_PROVIDER_ID = takeAliasedEnv(env, "PROVIDER_ID") || "zhipu-glm-5";
  env.NUWAX_MODEL_CONTEXT_WINDOW =
    takeAliasedEnv(env, "MODEL_CONTEXT_WINDOW") ||
    env.MODEL_CONTEXT_WINDOW ||
    env.OPENCODE_MAX_CONTEXT_TOKENS ||
    "200000";
  const maxOutputTokens =
    takeAliasedEnv(env, "MAX_OUTPUT_TOKENS") ||
    env.MAX_OUTPUT_TOKENS ||
    env.OPENCODE_MAX_TOKENS ||
    env.OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX;
  if (maxOutputTokens) env.NUWAX_MAX_OUTPUT_TOKENS = maxOutputTokens;

  const protocol = config.apiProtocol?.trim().toLowerCase();
  const providerProtocol = takeAliasedEnv(env, "API_PROTOCOL")?.toLowerCase();
  const wireApi = takeAliasedEnv(env, "WIRE_API");
  if (protocol === "anthropic" || providerProtocol === "anthropic") {
    env.NUWAX_API_PROTOCOL = "anthropic";
  } else {
    if (providerProtocol) env.NUWAX_API_PROTOCOL = providerProtocol;
    env.NUWAX_WIRE_API =
      wireApi ||
      (protocol === "responses" && !providerProtocol ? "responses" : "chat");
  }

  const disableThinking =
    takeAliasedEnv(env, "DISABLE_THINKING") || env.CLAUDE_CODE_DISABLE_THINKING;
  if (disableThinking) env.NUWAX_DISABLE_THINKING = disableThinking;
  const effort = takeAliasedEnv(env, "MODEL_REASONING_EFFORT");
  if (effort) env.NUWAX_MODEL_REASONING_EFFORT = effort;

  for (const key of Object.keys(env)) {
    if (key.toUpperCase().startsWith("CODEX_")) delete env[key];
  }
  return !route && Boolean(apiKey);
}

const loggedWarnings = new Set<string>();

function warnOnce(message: string, details: unknown): void {
  if (loggedWarnings.has(message)) return;
  loggedWarnings.add(message);
  log.warn(message, details);
}

export function applyHarnessRuntimeEnv(
  env: Record<string, string>,
  runtime: { enginePath: string; adapterVersion?: string },
  isolatedHome: string,
  logsRoot: string,
): void {
  const engineHome = resolveHarnessHome(isolatedHome);
  env.NUWAX_HOME = engineHome;
  env.CODEX_SQLITE_HOME = engineHome;
  env.NUWAX_PATH = runtime.enginePath;

  const adapterLogDir = path.join(logsRoot, "nuwax-harness-acp-ts");
  env.NUWAX_LOG_DIR = adapterLogDir;
  env.APP_SERVER_LOGS = adapterLogDir;
  const requestedLogDir = process.env.NUWAX_HARNESS_LOG_DIR?.trim();
  const engineLogDir =
    requestedLogDir && path.isAbsolute(requestedLogDir)
      ? requestedLogDir
      : path.join(logsRoot, "nuwax-harness");
  if (requestedLogDir && requestedLogDir !== engineLogDir) {
    warnOnce("[Harness] Ignoring relative NUWAX_HARNESS_LOG_DIR", {
      value: requestedLogDir,
      using: engineLogDir,
    });
  }
  for (const dir of [adapterLogDir, engineLogDir]) {
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch (error) {
      warnOnce(`[Harness] Cannot create log directory: ${dir}`, error);
    }
  }
  env.NUWAX_HARNESS_LOG_DIR = engineLogDir;
  if (!adapterSupportsHarnessLogDir(runtime.adapterVersion)) {
    warnOnce("[Harness] The adapter ignores NUWAX_HARNESS_LOG_DIR", {
      adapterVersion: runtime.adapterVersion ?? "unknown",
      requiredVersion: HARNESS_LOG_DIR_MIN_ADAPTER_VERSION,
    });
  }

  const updatePlan = process.env.NUWAX_UPDATE_PLAN?.trim();
  if (updatePlan) env.NUWAX_UPDATE_PLAN = updatePlan;
}
