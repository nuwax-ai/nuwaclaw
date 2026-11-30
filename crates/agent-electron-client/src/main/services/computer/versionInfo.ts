import { readFile } from "node:fs/promises";
import { arch, platform, release, version } from "node:os";
import { app } from "electron";
import { APP_NAME_IDENTIFIER } from "@shared/constants";

function osReleaseField(contents: string, name: string): string | undefined {
  const line = contents
    .split(/\r?\n/)
    .find((entry) => entry.startsWith(`${name}=`));
  const value = line?.slice(name.length + 1).trim();
  if (!value) return undefined;
  if (value.startsWith('"') && value.endsWith('"')) {
    return (
      value
        .slice(1, -1)
        .replace(/\\(["\\$`])/g, "$1")
        .trim() || undefined
    );
  }
  if (value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).trim() || undefined;
  }
  return value;
}

function readSystemString(read: () => string | undefined): string | undefined {
  try {
    return read()?.trim() || undefined;
  } catch {
    return undefined;
  }
}

async function getOsInfo(
  hostPlatform: NodeJS.Platform,
  kernelRelease: string | undefined,
) {
  if (hostPlatform === "linux") {
    const contents = await readFile("/etc/os-release", "utf8")
      .catch(() => readFile("/usr/lib/os-release", "utf8"))
      .catch(() => "");
    return {
      os_version: osReleaseField(contents, "VERSION_ID"),
      os_release:
        osReleaseField(contents, "PRETTY_NAME") ??
        osReleaseField(contents, "NAME"),
    };
  }
  if (hostPlatform === "darwin") {
    const osVersion = readSystemString(() => process.getSystemVersion?.());
    return {
      os_version: osVersion,
      os_release: osVersion && `macOS ${osVersion}`,
    };
  }
  if (hostPlatform === "win32") {
    return {
      os_version:
        readSystemString(() => process.getSystemVersion?.()) ?? kernelRelease,
      os_release: readSystemString(version),
    };
  }
  return {};
}

export async function getComputerVersionInfo() {
  const hostPlatform = platform();
  const hostArch = arch();
  const os = hostPlatform === "win32" ? "windows" : hostPlatform;
  const cpuArch = hostArch === "x64" ? "x86_64" : hostArch;
  const kernelRelease = readSystemString(release);
  return {
    service: `${APP_NAME_IDENTIFIER}-computer-service`,
    version: app.getVersion(),
    system_info: { os, arch: cpuArch, platform: `${os}/${cpuArch}` },
    ...(await getOsInfo(hostPlatform, kernelRelease)),
    kernel_version:
      hostPlatform === "win32"
        ? kernelRelease?.match(/^\d+\.\d+\.(\d+)/)?.[1]
        : kernelRelease,
  };
}
