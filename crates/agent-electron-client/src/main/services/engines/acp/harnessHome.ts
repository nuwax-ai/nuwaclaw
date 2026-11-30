import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import log from "electron-log";

export const HARNESS_HOME_BACKUP_SUFFIX = ".migrated-";

function entryStat(file: string): fs.Stats | undefined {
  return fs.lstatSync(file, { throwIfNoEntry: false });
}

type Move = { from: string; to: string };

function moveEntry(from: string, to: string, moves: Move[]): void {
  fs.renameSync(from, to);
  moves.push({ from, to });
}

/** 合并互不冲突的目录项。同名的状态文件保留在备份中。 */
function moveMissingEntries(from: string, to: string, moves: Move[]): void {
  const preserveSqlite = fs
    .readdirSync(to)
    .some((name) => /^state_.*\.sqlite(?:-|$)/.test(name));
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    if (preserveSqlite && /^state_.*\.sqlite(?:-|$)/.test(entry.name)) continue;
    const source = path.join(from, entry.name);
    const dest = path.join(to, entry.name);
    const destStat = entryStat(dest);
    if (!destStat) {
      moveEntry(source, dest, moves);
    } else if (entry.isDirectory() && destStat.isDirectory()) {
      moveMissingEntries(source, dest, moves);
    }
  }
}

/**
 * Harness 的 SQLite 会保留 rollout 的绝对路径。移动目录后建立兼容链接，
 * Windows 使用无需额外权限的 junction；失败时复原移动，继续用旧目录。
 */
export function migrateHarnessDirectory(
  legacy: string,
  target: string,
): string {
  const moves: Move[] = [];
  const pin = `${legacy}.migration-pinned`;
  try {
    const oldStat = entryStat(legacy);
    if (!oldStat?.isDirectory()) return target;
    if (entryStat(pin)) return legacy;

    const targetStat = entryStat(target);
    if (targetStat && !targetStat.isDirectory()) {
      log.warn("[Harness] Ignoring an incompatible migration target", {
        target,
      });
      return legacy;
    }

    if (targetStat) {
      const backup = `${legacy}${HARNESS_HOME_BACKUP_SUFFIX}${randomUUID()}`;
      // SQLite 数据库和 WAL 必须留在同一目录，冲突时一起留在备份中。
      moveEntry(legacy, backup, moves);
      moveMissingEntries(backup, target, moves);
    } else {
      moveEntry(legacy, target, moves);
    }

    fs.symlinkSync(
      target,
      legacy,
      process.platform === "win32" ? "junction" : "dir",
    );
    return target;
  } catch (error) {
    log.warn("[Harness] Could not migrate the legacy directory", {
      legacy,
      target,
      error,
    });
    for (const { from, to } of moves.reverse()) {
      try {
        if (!entryStat(from) && entryStat(to)) fs.renameSync(to, from);
      } catch (rollbackError) {
        log.error("[Harness] Could not roll back a migration entry", {
          from,
          to,
          error: rollbackError,
        });
      }
    }
    if (!fs.existsSync(legacy)) throw error;
    if (moves.length) {
      try {
        fs.writeFileSync(pin, "", { flag: "wx" });
      } catch (pinError) {
        log.warn(
          "[Harness] Could not record the legacy directory fallback",
          pinError,
        );
      }
    }
    return legacy;
  }
}

export function resolveHarnessHome(isolatedHome: string): string {
  const home = migrateHarnessDirectory(
    path.join(isolatedHome, ".codex"),
    path.join(isolatedHome, ".nuwax-harness"),
  );
  fs.mkdirSync(home, { recursive: true });
  return home;
}
