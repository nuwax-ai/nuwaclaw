import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { APP_NAME_IDENTIFIER } from "@shared/constants";
import { handleRequest } from "./router";
import { serverState } from "./state";

const runtime = vi.hoisted(() => ({
  platform: "darwin",
  arch: "arm64",
  kernel: "24.6.0",
  osVersion: "15.6.1",
  osRelease: "",
  ready: false,
}));

vi.mock("electron", () => ({ app: { getVersion: () => "3.3.0-beta.18" } }));
vi.mock("../../db", () => ({ readSetting: () => null }));
vi.mock("../engines/unifiedAgent", () => ({
  agentService: {
    get isReady() {
      return runtime.ready;
    },
  },
}));
vi.mock("node:fs/promises", async (original) => ({
  ...(await original<typeof import("node:fs/promises")>()),
  readFile: vi.fn(),
}));
vi.mock("node:os", async (original) => ({
  ...(await original<typeof import("node:os")>()),
  platform: () => runtime.platform,
  arch: () => runtime.arch,
  release: () => runtime.kernel,
  version: () => runtime.osRelease,
}));

describe("Computer HTTP GET /version", () => {
  const server = createServer(handleRequest);
  const defaultRuntime = { ...runtime };
  const getSystemVersion = Object.getOwnPropertyDescriptor(
    process,
    "getSystemVersion",
  );
  let origin: string;

  beforeAll(async () => {
    Object.defineProperty(process, "getSystemVersion", {
      configurable: true,
      value: () => runtime.osVersion,
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  beforeEach(() => {
    vi.mocked(readFile).mockReset();
    serverState.interventionSecret = null;
    Object.assign(runtime, defaultRuntime);
  });

  afterAll(async () => {
    serverState.interventionSecret = null;
    if (getSystemVersion)
      Object.defineProperty(process, "getSystemVersion", getSystemVersion);
    else Reflect.deleteProperty(process, "getSystemVersion");
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });

  it("returns the host version without credentials or an initialized agent", async () => {
    const response = await fetch(`${origin}/version`);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({
      code: "0000",
      message: "success",
      tid: null,
      success: true,
      data: {
        service: `${APP_NAME_IDENTIFIER}-computer-service`,
        version: "3.3.0-beta.18",
        system_info: { os: "darwin", arch: "arm64", platform: "darwin/arm64" },
        os_version: "15.6.1",
        os_release: "macOS 15.6.1",
        kernel_version: "24.6.0",
      },
    });
  });

  it("reports the Windows product name and NT build separately", async () => {
    Object.assign(runtime, {
      platform: "win32",
      arch: "x64",
      kernel: "10.0.26100",
      osVersion: "10.0.26100",
      osRelease: "Windows 11 Pro",
    });
    const response = await fetch(`${origin}/version`);
    expect(response.status).toBe(200);
    expect((await response.json()).data).toMatchObject({
      system_info: {
        os: "windows",
        arch: "x86_64",
        platform: "windows/x86_64",
      },
      os_version: "10.0.26100",
      os_release: "Windows 11 Pro",
      kernel_version: "26100",
    });
  });

  it("uses Linux distribution metadata and tolerates missing metadata", async () => {
    Object.assign(runtime, {
      platform: "linux",
      arch: "arm64",
      kernel: "6.8.0-45-generic",
    });
    vi.mocked(readFile)
      .mockRejectedValue(new Error("Unavailable"))
      .mockRejectedValueOnce(new Error("Unavailable"))
      .mockResolvedValueOnce(
        'VERSION_ID="24.04"\nPRETTY_NAME="Ubuntu 24.04 LTS"\n',
      );
    const response = await fetch(`${origin}/version`);
    expect(response.status).toBe(200);
    expect((await response.json()).data).toMatchObject({
      system_info: { os: "linux", arch: "arm64", platform: "linux/arm64" },
      os_version: "24.04",
      os_release: "Ubuntu 24.04 LTS",
      kernel_version: "6.8.0-45-generic",
    });
    const withoutOsRelease = await fetch(`${origin}/version`);
    expect(withoutOsRelease.status).toBe(200);
    const { data } = await withoutOsRelease.json();
    expect(data.kernel_version).toBe("6.8.0-45-generic");
    expect(data).not.toHaveProperty("os_version");
    expect(data).not.toHaveProperty("os_release");
  });

  it("keeps internal callbacks authenticated and does not handle POST /version", async () => {
    runtime.ready = true;
    serverState.interventionSecret = "test-secret";
    const callback = await fetch(`${origin}/computer/notify-resolved`, {
      method: "POST",
      body: "{}",
    });
    expect(callback.status).toBe(401);
    await callback.body?.cancel();
    const postVersion = await fetch(`${origin}/version`, { method: "POST" });
    expect(postVersion.status).toBe(404);
    await postVersion.body?.cancel();
  });
});
