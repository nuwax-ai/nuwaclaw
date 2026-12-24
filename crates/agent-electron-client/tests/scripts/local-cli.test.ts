import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const testFileDir = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(testFileDir, "..", "..");
const require = createRequire(import.meta.url);
const { resolvePackageBin } = require(
  path.join(projectRoot, "scripts", "utils", "local-cli.js"),
) as {
  resolvePackageBin: (
    packageName: string,
    binName: string,
    options?: { cwd?: string },
  ) => string;
};

describe("resolvePackageBin", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    tempDirs.length = 0;
  });

  function makeFakePackage(
    bin: Record<string, string> | string,
    createBinFile = true,
  ): { dir: string; packageDir: string } {
    const dir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "local-cli-")),
    );
    tempDirs.push(dir);
    const packageDir = path.join(dir, "node_modules", "fake-cli");
    fs.mkdirSync(packageDir, { recursive: true });
    fs.writeFileSync(
      path.join(packageDir, "package.json"),
      JSON.stringify({ name: "fake-cli", version: "1.0.0", bin }),
      "utf8",
    );
    if (createBinFile) {
      fs.mkdirSync(path.join(packageDir, "bin"), { recursive: true });
      fs.writeFileSync(path.join(packageDir, "bin", "run.js"), "", "utf8");
    }
    return { dir, packageDir };
  }

  it("resolves electron-builder and TypeScript CLIs from bin metadata", () => {
    const electronBuilder = resolvePackageBin(
      "electron-builder",
      "electron-builder",
    );
    const tsc = resolvePackageBin("typescript", "tsc");

    expect(fs.existsSync(electronBuilder)).toBe(true);
    expect(path.basename(electronBuilder)).toBe("cli.js");
    expect(fs.existsSync(tsc)).toBe(true);
    expect(path.basename(tsc)).toBe("tsc");
  });

  it("resolves a bin relative to options.cwd", () => {
    const { dir, packageDir } = makeFakePackage({
      fake: "./bin/run.js",
    });

    expect(resolvePackageBin("fake-cli", "fake", { cwd: dir })).toBe(
      path.join(packageDir, "bin", "run.js"),
    );
  });

  it("supports packages that declare bin as a string", () => {
    const { dir, packageDir } = makeFakePackage("./bin/run.js");

    expect(resolvePackageBin("fake-cli", "fake-cli", { cwd: dir })).toBe(
      path.join(packageDir, "bin", "run.js"),
    );
  });

  it("throws a clear error when the package cannot be resolved", () => {
    expect(() =>
      resolvePackageBin("definitely-not-installed-local-cli", "x"),
    ).toThrow(/Cannot resolve package/);
  });

  it("throws a clear error when the bin is not declared", () => {
    const { dir } = makeFakePackage({ other: "./bin/run.js" });

    expect(() => resolvePackageBin("fake-cli", "fake", { cwd: dir })).toThrow(
      /does not declare bin/,
    );
  });

  it("throws a clear error when the resolved bin file is missing", () => {
    const { dir } = makeFakePackage({ fake: "./bin/missing.js" }, false);

    expect(() => resolvePackageBin("fake-cli", "fake", { cwd: dir })).toThrow(
      /Resolved CLI does not exist/,
    );
  });
});
