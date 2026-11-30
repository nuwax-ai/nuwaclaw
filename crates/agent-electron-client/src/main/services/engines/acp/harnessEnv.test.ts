import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { applyHarnessModelEnv, applyHarnessRuntimeEnv } from "./harnessEnv";
import { migrateHarnessDirectory } from "./harnessHome";

describe("Harness environment", () => {
  it.each([
    ["openai", "chat", undefined],
    ["responses", "responses", undefined],
    ["anthropic", undefined, "anthropic"],
  ])("selects the %s model protocol", (apiProtocol, wire, protocol) => {
    const env: Record<string, string> = {};
    expect(
      applyHarnessModelEnv(
        {
          baseUrl: "https://gateway.example",
          apiKey: "gateway-key",
          apiProtocol,
        },
        env,
      ),
    ).toBe(false);
    expect(env.NUWAX_WIRE_API).toBe(wire);
    expect(env.NUWAX_API_PROTOCOL).toBe(protocol);
    expect(env.NUWAX_API_KEY).toBe("gateway-key");
  });

  it("normalizes model settings and drops credentials from other routes", () => {
    const env: Record<string, string> = {
      OPENAI_API_KEY: "different-gateway-key",
      CODEX_MODEL: "legacy",
      NUWAX_MODEL: "openai-compatible/current",
      CODEX_WIRE_API: "chat",
      NUWAX_API_PROTOCOL: "anthropic",
      OPENCODE_MAX_CONTEXT_TOKENS: "1000000",
      OPENCODE_MAX_TOKENS: "384000",
      CODEX_MODEL_REASONING_EFFORT: "high",
      CODEX_API_KEY: "legacy-engine-key",
    };
    expect(
      applyHarnessModelEnv({ baseUrl: "https://gateway.example" }, env),
    ).toBe(false);
    expect(env).toMatchObject({
      NUWAX_BASE_URL: "https://gateway.example",
      NUWAX_MODEL: "current",
      NUWAX_API_PROTOCOL: "anthropic",
      NUWAX_MODEL_CONTEXT_WINDOW: "1000000",
      NUWAX_MAX_OUTPUT_TOKENS: "384000",
      NUWAX_MODEL_REASONING_EFFORT: "high",
    });
    for (const key of [
      "NUWAX_API_KEY",
      "OPENAI_API_KEY",
      "CODEX_API_KEY",
      "CODEX_MODEL",
      "NUWAX_WIRE_API",
    ]) {
      expect(env).not.toHaveProperty(key);
    }
  });

  it("does not combine an ACP-supplied URL with a host key", () => {
    const env = {
      OPENAI_BASE_URL: "https://request.example",
      OPENAI_API_KEY: "host-key",
    };
    applyHarnessModelEnv(
      { env: { OPENAI_BASE_URL: env.OPENAI_BASE_URL } },
      env,
      {
        OPENAI_API_KEY: "host-key",
      },
    );
    expect(env).toMatchObject({ NUWAX_BASE_URL: "https://request.example" });
    expect(env).not.toHaveProperty("NUWAX_API_KEY");
    expect(env).not.toHaveProperty("OPENAI_API_KEY");
  });

  it("uses the OpenAI credential variable for direct ACP login", () => {
    const env: Record<string, string> = { CODEX_API_KEY: "direct-key" };
    expect(applyHarnessModelEnv({}, env)).toBe(true);
    expect(env.OPENAI_API_KEY).toBe("direct-key");
    expect(env).not.toHaveProperty("CODEX_API_KEY");
  });

  it("preserves the legacy rollout path and separates adapter and engine logs", () => {
    const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), "harness-env-"));
    vi.stubEnv("NUWAX_HARNESS_LOG_DIR", "relative/logs");
    vi.stubEnv("NUWAX_UPDATE_PLAN", "true");
    try {
      const engineHome = path.join(isolatedHome, ".nuwax-harness");
      const legacyHome = path.join(isolatedHome, ".codex");
      fs.mkdirSync(legacyHome);
      fs.writeFileSync(path.join(legacyHome, "rollout.jsonl"), "previous turn");
      const logs = path.join(isolatedHome, "logs");
      const env: Record<string, string> = { NUWAX_HOME: legacyHome };
      applyHarnessRuntimeEnv(
        env,
        {
          enginePath: "bundled-harness",
          adapterVersion: "1.2.60",
        },
        isolatedHome,
        logs,
      );
      expect(env).toMatchObject({
        NUWAX_PATH: "bundled-harness",
        NUWAX_HOME: engineHome,
        CODEX_SQLITE_HOME: engineHome,
        APP_SERVER_LOGS: path.join(logs, "nuwax-harness-acp-ts"),
        NUWAX_HARNESS_LOG_DIR: path.join(logs, "nuwax-harness"),
        NUWAX_UPDATE_PLAN: "true",
      });
      expect(fs.realpathSync(legacyHome)).toBe(fs.realpathSync(engineHome));
      expect(
        fs.readFileSync(path.join(legacyHome, "rollout.jsonl"), "utf8"),
      ).toBe("previous turn");
      expect(fs.statSync(env.NUWAX_HARNESS_LOG_DIR).isDirectory()).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(isolatedHome, { recursive: true, force: true });
    }
  });

  it("merges old rollouts and keeps the conflicting SQLite database and WAL together", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "harness-merge-"));
    try {
      const legacy = path.join(root, "codex-cli");
      const target = path.join(root, "nuwax-harness");
      fs.mkdirSync(path.join(legacy, "sessions"), { recursive: true });
      fs.mkdirSync(path.join(target, "sessions"), { recursive: true });
      fs.writeFileSync(path.join(legacy, "sessions", "old.jsonl"), "old");
      fs.writeFileSync(path.join(target, "sessions", "new.jsonl"), "new");
      fs.writeFileSync(path.join(legacy, "state_5.sqlite"), "old state");
      fs.writeFileSync(path.join(legacy, "state_5.sqlite-wal"), "old WAL");
      fs.writeFileSync(path.join(target, "state_5.sqlite"), "new state");
      expect(migrateHarnessDirectory(legacy, target)).toBe(target);
      expect(migrateHarnessDirectory(legacy, target)).toBe(target);
      expect(fs.readdirSync(path.join(legacy, "sessions")).sort()).toEqual([
        "new.jsonl",
        "old.jsonl",
      ]);
      expect(fs.readFileSync(path.join(target, "state_5.sqlite"), "utf8")).toBe(
        "new state",
      );
      const backup = fs
        .readdirSync(root)
        .find((name) => name.startsWith("codex-cli.migrated-"))!;
      expect(
        fs.readFileSync(path.join(root, backup, "state_5.sqlite-wal"), "utf8"),
      ).toBe("old WAL");
      expect(fs.existsSync(path.join(target, "state_5.sqlite-wal"))).toBe(
        false,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
