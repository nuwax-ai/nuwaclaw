/**
 * buildNewSessionParams 单测 —— MCP server 名 ACP 下发前规范化。
 */

import { describe, it, expect, vi } from "vitest";

vi.mock("electron", () => ({
  app: {
    getPath: vi.fn((name: string) =>
      name === "home" ? "/mock/home" : "/mock/appdata",
    ),
  },
}));

vi.mock("electron-log", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock("@main/services/packages/guiAgentServer", () => ({
  getGuiAgentServerUrl: vi.fn(() => null),
}));

vi.mock("@main/services/packages/windowsMcp", () => ({
  getWindowsMcpUrl: vi.fn(() => null),
}));

vi.mock("@main/services/system/dependencies", () => ({
  getResourcesPath: vi.fn(() => "/mock/resources"),
  getRipgrepBinPath: vi.fn(() => "/mock/rg"),
}));

vi.mock("fs", async (importOriginal) => {
  const mod = await importOriginal<typeof import("fs")>();
  return { ...mod, existsSync: vi.fn(() => false) };
});

import {
  buildNewSessionParams,
  sanitizeMcpServersForLog,
} from "./acpNewSessionParams";
import { MCP_IDENTIFIER_PATTERN } from "@main/services/utils/mcpServerName";
import type { AgentConfig } from "../types";
import type { AcpMcpServer } from "./acpClient";

describe("buildNewSessionParams — MCP name sanitization", () => {
  it("sanitizes Chinese local MCP server names for ACP", () => {
    const config = {
      workspaceDir: "/workspace",
      mcpServers: {
        A股股票查询: {
          command: "node",
          args: ["stock-mcp.js"],
        },
        "chrome-devtools": {
          url: "http://127.0.0.1:9222/mcp",
        },
      },
    } as AgentConfig;

    const { mcpServers } = buildNewSessionParams(undefined, {
      config,
      storedSandboxConfig: null,
      engineName: "deepagents-flow-ts",
      logTag: "[test]",
    });

    const names = mcpServers.map((m) => m.name);
    expect(names).toContain("A");
    expect(names).toContain("chrome-devtools");
    expect(names.every((n) => MCP_IDENTIFIER_PATTERN.test(n))).toBe(true);
  });

  it("dedupes duplicate server keys when opts repeats config (no _2 suffix)", () => {
    const askQuestion = {
      command: "npx",
      args: ["-y", "nuwax-ask-question-mcp@latest"],
    };
    const config = {
      workspaceDir: "/workspace",
      mcpServers: {
        "ask-question": askQuestion,
        context7: { command: "npx", args: ["-y", "@upstash/context7-mcp"] },
      },
    } as AgentConfig;

    const { mcpServers } = buildNewSessionParams(
      { mcpServers: config.mcpServers },
      {
        config,
        storedSandboxConfig: null,
        engineName: "nuwaxcode",
        logTag: "[test]",
      },
    );

    const names = mcpServers.map((m) => m.name);
    expect(
      names.filter(
        (n) => n === "ask-question" || n.startsWith("ask-question_"),
      ),
    ).toEqual(["ask-question"]);
    expect(names).toHaveLength(2);
  });
});

describe("sanitizeMcpServersForLog", () => {
  it("redacts sensitive stdio env and HTTP headers without mutating input", () => {
    const servers: AcpMcpServer[] = [
      {
        name: "stdio",
        command: "node",
        args: [
          "--token",
          "arg-secret",
          "--api-key=eq-secret",
          "-H",
          "Authorization: Bearer x",
          "--agent",
          "agent-1",
        ],
        env: [
          { name: "AGENT_ID", value: "agent-1" },
          { name: "ANTHROPIC_API_KEY", value: "sk-secret" },
        ],
      },
      {
        name: "remote",
        url: "https://example.com/mcp",
        type: "http",
        headers: [
          { name: "X-Agent-Id", value: "agent-1" },
          { name: "Authorization", value: "Bearer secret" },
        ],
      },
    ];

    const sanitized = sanitizeMcpServersForLog(servers);
    expect(sanitized[0]).toMatchObject({
      args: [
        "--token",
        "***",
        "--api-key=***",
        "-H",
        "***",
        "--agent",
        "agent-1",
      ],
      env: [
        { name: "AGENT_ID", value: "agent-1" },
        { name: "ANTHROPIC_API_KEY", value: "***" },
      ],
    });
    expect(sanitized[1]).toMatchObject({
      headers: [
        { name: "X-Agent-Id", value: "agent-1" },
        { name: "Authorization", value: "***" },
      ],
    });
    expect(servers[0]).toMatchObject({
      env: [
        { name: "AGENT_ID", value: "agent-1" },
        { name: "ANTHROPIC_API_KEY", value: "sk-secret" },
      ],
    });
  });

  it("does not throw on non-string args and logs them as strings", () => {
    // MCP 配置来自 JSON，args 中可能出现数字 / null；脱敏在 log.debug 参数中执行，不能因此让 createSession 失败
    const servers = [
      {
        name: "stdio",
        command: "node",
        args: ["--port", 8080, null, "--token", "t"],
        env: [],
      },
    ] as unknown as AcpMcpServer[];

    let sanitized: AcpMcpServer[] = [];
    expect(() => {
      sanitized = sanitizeMcpServersForLog(servers);
    }).not.toThrow();
    expect(sanitized[0]).toMatchObject({
      args: ["--port", "8080", "", "--token", "***"],
    });
  });

  it("masks expanded session secrets wherever their value appears", () => {
    const sessionEnv = {
      ANTHROPIC_API_KEY: "sk-live-secret-123",
      SANDBOX_ACCESS_KEY: "ak-live-secret-456",
      AGENT_ID: "agent-1",
      // 敏感名字但取值过短：不能把所有 "1" 都打码
      FEATURE_TOKEN: "1",
    };
    const servers: AcpMcpServer[] = [
      {
        name: "stdio",
        command: "node",
        args: [
          "run",
          "sk-live-secret-123",
          "--auth",
          "ak-live-secret-456",
          "--label=ak-live-secret-456-x",
          "--agent",
          "agent-1",
          "--verbose",
          "1",
        ],
        env: [
          { name: "COPY", value: "sk-live-secret-123" },
          { name: "AGENT_ID", value: "agent-1" },
          { name: "FEATURE_TOKEN", value: "1" },
        ],
      },
      {
        name: "remote",
        url: "https://example.com/mcp",
        type: "http",
        headers: [{ name: "X-Trace", value: "ak-live-secret-456" }],
      },
    ];

    const sanitized = sanitizeMcpServersForLog(servers, sessionEnv);
    expect(sanitized[0]).toMatchObject({
      args: [
        "run",
        "***",
        "--auth",
        "***",
        "--label=***-x",
        "--agent",
        "agent-1",
        "--verbose",
        "1",
      ],
      env: [
        { name: "COPY", value: "***" },
        { name: "AGENT_ID", value: "agent-1" },
        { name: "FEATURE_TOKEN", value: "***" },
      ],
    });
    expect(sanitized[1]).toMatchObject({
      headers: [{ name: "X-Trace", value: "***" }],
    });
    // 不改动入参
    const original = servers[0] as Extract<AcpMcpServer, { command: string }>;
    expect(original.args.slice(0, 2)).toEqual(["run", "sk-live-secret-123"]);
    expect(original.env?.[0]).toEqual({
      name: "COPY",
      value: "sk-live-secret-123",
    });
  });
});
