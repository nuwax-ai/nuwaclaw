import { describe, expect, it, vi } from "vitest";
import {
  applyMcpServerDraft,
  looseJsonParse,
  parseEnvText,
  parseServerFromJson,
  resolveMcpEditorPayload,
  serializeEnvToText,
} from "./mcpServerEditorUtils";

vi.mock("../../services/core/i18n", () => ({
  t: (key: string) => key,
}));

const context7Json = JSON.stringify({
  context7: {
    command: "npx",
    args: ["-y", "@upstash/context7-mcp"],
    env: { CONTEXT7_API_KEY: "YOUR_API_KEY" },
    enabled: true,
  },
});

describe("parseEnvText", () => {
  it("treats empty text as no env", () => {
    expect(parseEnvText("")).toEqual({ ok: true, env: undefined });
    expect(parseEnvText("   ")).toEqual({ ok: true, env: undefined });
  });

  it("parses Record<string, string> like openui config", () => {
    const result = parseEnvText(
      JSON.stringify({
        API_KEY: "your-api-key",
      }),
    );
    expect(result).toEqual({
      ok: true,
      env: { API_KEY: "your-api-key" },
    });
  });

  it("rejects non-object or non-string values", () => {
    expect(parseEnvText("[]").ok).toBe(false);
    expect(parseEnvText('{"A":1}').ok).toBe(false);
    expect(parseEnvText("{ not json").ok).toBe(false);
  });

  it("serializeEnvToText omits empty env", () => {
    expect(serializeEnvToText(undefined)).toBe("");
    expect(serializeEnvToText({})).toBe("");
    expect(serializeEnvToText({ A: "1" })).toContain("A");
  });
});

describe("parseServerFromJson", () => {
  it("parses format A with server key as serverId", () => {
    const result = parseServerFromJson(context7Json);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.serverId).toBe("context7");
    expect(result.entry).toMatchObject({
      command: "npx",
      args: ["-y", "@upstash/context7-mcp"],
      env: { CONTEXT7_API_KEY: "YOUR_API_KEY" },
      enabled: true,
    });
  });

  it("parses format B mcpServers wrapper", () => {
    const result = parseServerFromJson(
      JSON.stringify({
        mcpServers: {
          myserver: { command: "node", args: ["server.js"] },
        },
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.serverId).toBe("myserver");
  });

  it("rejects invalid JSON", () => {
    const result = parseServerFromJson("{ not json");
    expect(result.ok).toBe(false);
  });
});

describe("resolveMcpEditorPayload", () => {
  it("uses JSON key as serverId in create mode", () => {
    const result = resolveMcpEditorPayload({
      editorTab: "json",
      jsonText: context7Json,
      isEdit: false,
      formPayload: () => ({
        ok: false,
        error: "Claw.MCP.addServer.idRequired",
      }),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.serverId).toBe("context7");
  });

  it("uses JSON key as serverId in edit mode (rename support)", () => {
    const result = resolveMcpEditorPayload({
      editorTab: "json",
      jsonText: JSON.stringify({
        "new-id": {
          command: "npx",
          args: ["-y", "@upstash/context7-mcp"],
        },
      }),
      isEdit: true,
      editingServerId: "original-id",
      formPayload: () => ({
        ok: false,
        error: "Claw.MCP.addServer.idRequired",
      }),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.serverId).toBe("new-id");
  });

  it("uses form payload on form tab", () => {
    const result = resolveMcpEditorPayload({
      editorTab: "form",
      jsonText: "",
      isEdit: false,
      formPayload: () => ({
        ok: true,
        serverId: "form-id",
        entry: { command: "cmd", args: [] },
      }),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.serverId).toBe("form-id");
  });
});

describe("applyMcpServerDraft", () => {
  it("renames server by removing previous key", () => {
    const next = applyMcpServerDraft(
      {
        mcpServers: {
          old: { command: "cmd", args: [] },
          other: { command: "x", args: [] },
        },
      },
      "new",
      { command: "cmd", args: ["updated"] },
      "old",
    );
    expect(next.mcpServers).toEqual({
      new: { command: "cmd", args: ["updated"] },
      other: { command: "x", args: [] },
    });
    expect(next.mcpServers.old).toBeUndefined();
  });
});

describe("looseJsonParse", () => {
  it("parses standard JSON as-is (zero interference)", () => {
    expect(looseJsonParse('{"a":1}')).toEqual({ a: 1 });
  });

  it("tolerates unquoted keys (JS object syntax)", () => {
    const input = `{ mcpServers: { "nuwax-openui": { command: "npx", args: ["-y", "x"] } } }`;
    expect(looseJsonParse(input)).toEqual({
      mcpServers: { "nuwax-openui": { command: "npx", args: ["-y", "x"] } },
    });
  });

  it("tolerates single-quoted strings", () => {
    expect(looseJsonParse("{ 'a': 'b' }")).toEqual({ a: "b" });
  });

  it("tolerates trailing commas", () => {
    expect(looseJsonParse('{"a":1, "b":2,}')).toEqual({ a: 1, b: 2 });
  });

  it("strips // line and /* block */ comments", () => {
    const input = `{
      // line comment
      "a": 1, /* block */ "b": 2
    }`;
    expect(looseJsonParse(input)).toEqual({ a: 1, b: 2 });
  });

  it("strips comments that contain quotes", () => {
    expect(looseJsonParse(`{ /* "quoted" */ a: 1 }`)).toEqual({ a: 1 });
    expect(looseJsonParse(`{ // it's "quoted"\n a: 1 }`)).toEqual({ a: 1 });
  });

  it("preserves {env:VAR} templates in JSON5-style input", () => {
    const input = `{
      mcpServers: {
        context7: {
          command: 'npx',
          args: ['-y', '@upstash/context7-mcp'],
          env: { AGENT_ID: '{env:AGENT_ID}' },
        },
      },
    }`;
    expect(looseJsonParse(input)).toEqual({
      mcpServers: {
        context7: {
          command: "npx",
          args: ["-y", "@upstash/context7-mcp"],
          env: { AGENT_ID: "{env:AGENT_ID}" },
        },
      },
    });
  });

  it("preserves URLs and comment-like text inside strings", () => {
    const input = `{
      // real comment
      url: "https://example.com/mcp", /* real block comment */
      note: "literal /* not a comment */ and // not a comment",
    }`;
    expect(looseJsonParse(input)).toEqual({
      url: "https://example.com/mcp",
      note: "literal /* not a comment */ and // not a comment",
    });
  });

  it("preserves comma-brace sequences and apostrophes inside strings", () => {
    expect(looseJsonParse(`{ note: ",}" }`)).toEqual({ note: ",}" });
    expect(looseJsonParse(`{ note: "it's Bob's" }`)).toEqual({
      note: "it's Bob's",
    });
  });

  it("converts single-quoted strings containing double quotes", () => {
    expect(looseJsonParse(`{ note: 'say "hi"' }`)).toEqual({
      note: 'say "hi"',
    });
    expect(looseJsonParse(String.raw`{ note: 'it\'s "quoted"' }`)).toEqual({
      note: `it's "quoted"`,
    });
  });

  it("throws on genuinely invalid input", () => {
    expect(() => looseJsonParse("{ not json at all")).toThrow();
  });
});
