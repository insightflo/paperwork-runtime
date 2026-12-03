import {
  SHARED_EMBEDDED_POSTGRES_ENV_KEYS,
  startSharedEmbeddedPostgresInstance,
} from "@paperclipai/db/test-embedded-postgres-shared";

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.split("\n")[0] || "unknown error";
}

let exitCodeBridgeInstalled = false;

function installEmbeddedPostgresExitCodeBridge(): void {
  if (exitCodeBridgeInstalled) return;
  exitCodeBridgeInstalled = true;
  let beforeExitCode: number | undefined;
  process.on("beforeExit", () => {
    beforeExitCode = typeof process.exitCode === "number" ? process.exitCode : undefined;
  });
  process.on("exit", () => {
    if (typeof beforeExitCode === "number" && beforeExitCode !== 0) {
      process.exitCode = beforeExitCode;
    }
  });
}

export async function setup(): Promise<(() => Promise<void>) | undefined> {
  if (process.env.PAPERCLIP_TEST_DISABLE_SHARED_PG === "1") return undefined;

  let shared: Awaited<ReturnType<typeof startSharedEmbeddedPostgresInstance>>;
  try {
    shared = await startSharedEmbeddedPostgresInstance();
  } catch (error) {
    console.warn(
      `[embedded-postgres] shared test instance unavailable; using per-test fallback: ${errorMessage(error)}`,
    );
    return undefined;
  } finally {
    installEmbeddedPostgresExitCodeBridge();
  }

  const previous = new Map(
    SHARED_EMBEDDED_POSTGRES_ENV_KEYS.map((key) => [key, process.env[key]]),
  );
  Object.assign(process.env, shared.envVars);
  console.log(`[embedded-postgres] shared test instance ready on port ${shared.port}`);

  return async () => {
    try {
      await shared.stop();
    } finally {
      for (const key of SHARED_EMBEDDED_POSTGRES_ENV_KEYS) {
        const value = previous.get(key);
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  };
}
