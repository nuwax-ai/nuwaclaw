const defaultBudgets = {
  spawnHardMs: 10_000,
  handshakeHardMs: 10_000,
  loadSoftMs: 15_000,
  loadHardMs: 40_000,
  newSessionHardMs: 40_000,
  configOptionHardMs: 15_000,
} as const;

export function getAcpSetupBudget(name: keyof typeof defaultBudgets): number {
  try {
    const overrides = JSON.parse(process.env.NUWAX_ACP_SETUP_BUDGETS || "{}");
    const value = overrides?.[name];
    if (
      typeof value === "number" &&
      Number.isInteger(value) &&
      value > 0 &&
      value <= 2_147_483_647
    ) {
      return value;
    }
  } catch {
    // 使用默认预算
  }
  return defaultBudgets[name];
}

export class AcpSetupTimeoutError extends Error {
  constructor(stage: string, ms: number) {
    super(`${stage} timed out after ${ms}ms`);
    this.name = "AcpSetupTimeoutError";
  }
}

/** ACP RPC 无取消接口；超时后由调用方回收连接。 */
export async function withAcpSetupTimeout<T>(
  operation: Promise<T>,
  stage: string,
  hardMs: number,
  soft?: { ms: number; onTimeout: () => void },
): Promise<T> {
  const softTimer =
    soft && soft.ms < hardMs ? setTimeout(soft.onTimeout, soft.ms) : undefined;
  let hardTimer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        hardTimer = setTimeout(
          () => reject(new AcpSetupTimeoutError(stage, hardMs)),
          hardMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(hardTimer);
    clearTimeout(softTimer);
  }
}
