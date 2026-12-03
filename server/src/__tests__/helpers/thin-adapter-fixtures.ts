import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AdapterSessionCodec, UsageSummary } from "@paperclipai/adapter-utils";
import { getServerAdapter } from "../../adapters/registry.js";

export type LocalCliAdapterType = "claude_local" | "devin_local" | "commandcode_local" | "codex_local" | "pi_local";

export interface AdapterContractSpec {
  readonly type: LocalCliAdapterType;
  readonly model: string;
  readonly expectedProvider: string | null;
  readonly expectedSummary: string;
  readonly expectedUsage: UsageSummary;
  readonly expectedCostUsd: number | null;
  readonly reservedExtraArgs: readonly string[];
  // All 5 local CLI adapters pass the thin-adapter contract dimensions after Wave 2 integration.
  readonly supportsChunkActivity: boolean;
  readonly supportsSingleSpawnUnknownSession: boolean;
  readonly supportsTypedOverload: boolean;
  readonly supportsAbortSignal: boolean;
  readonly stripsReservedArgs: boolean;
  readonly supportsPreparedExecution: boolean;
}

export const LOCAL_CLI_ADAPTER_SPECS: readonly AdapterContractSpec[] = [
  {
    type: "claude_local", model: "claude-sonnet-4", expectedProvider: "anthropic", expectedSummary: "claude ok",
    expectedUsage: { inputTokens: 12, outputTokens: 5, cachedInputTokens: 3 }, expectedCostUsd: 0.02,
    reservedExtraArgs: ["--model", "evil-model", "--resume", "evil-sess", "--dangerously-skip-permissions=false", "--custom-ok", "1"],
    supportsChunkActivity: true, supportsSingleSpawnUnknownSession: true, supportsTypedOverload: true,
    supportsAbortSignal: true, stripsReservedArgs: true, supportsPreparedExecution: true,
  },
  {
    type: "devin_local", model: "swe-2-flash-medium", expectedProvider: "devin", expectedSummary: "devin ok",
    expectedUsage: { inputTokens: 15, outputTokens: 6, cachedInputTokens: 4 }, expectedCostUsd: 0,
    reservedExtraArgs: ["--model", "evil-model", "-r", "evil-sess", "--permission-mode=never", "--custom-ok", "1"],
    supportsChunkActivity: true, supportsSingleSpawnUnknownSession: true, supportsTypedOverload: false,
    supportsAbortSignal: true, stripsReservedArgs: true, supportsPreparedExecution: true,
  },
  {
    type: "commandcode_local", model: "openai/gpt-4.1-mini", expectedProvider: "openai", expectedSummary: "commandcode ok",
    expectedUsage: { inputTokens: 14, outputTokens: 7, cachedInputTokens: 3 }, expectedCostUsd: null,
    reservedExtraArgs: ["--model", "evil-model", "--resume", "evil-sess", "--yolo", "--custom-ok", "1"],
    supportsChunkActivity: true, supportsSingleSpawnUnknownSession: true, supportsTypedOverload: false,
    supportsAbortSignal: true, stripsReservedArgs: true, supportsPreparedExecution: true,
  },
  {
    type: "codex_local", model: "gpt-5-codex", expectedProvider: "openai", expectedSummary: "codex ok",
    expectedUsage: { inputTokens: 16, outputTokens: 8, cachedInputTokens: 2 }, expectedCostUsd: null,
    reservedExtraArgs: ["--model", "evil-model", "--custom-ok", "1"],
    supportsChunkActivity: true, supportsSingleSpawnUnknownSession: true, supportsTypedOverload: false,
    supportsAbortSignal: true, stripsReservedArgs: false, supportsPreparedExecution: true,
  },
  {
    type: "pi_local", model: "openai/gpt-4.1-mini", expectedProvider: "openai", expectedSummary: "pi ok",
    expectedUsage: { inputTokens: 11, outputTokens: 4, cachedInputTokens: 2 }, expectedCostUsd: 0.03,
    reservedExtraArgs: ["--session", "evil-sess", "--custom-ok", "1"],
    supportsChunkActivity: true, supportsSingleSpawnUnknownSession: true, supportsTypedOverload: false,
    supportsAbortSignal: true, stripsReservedArgs: false, supportsPreparedExecution: true,
  },
];

export async function createStubRunEnv(rootDir: string, adapterType: LocalCliAdapterType, scenario: string) {
  const homeDir = path.join(rootDir, `home-${adapterType}-${scenario}`);
  const cwd = path.join(rootDir, `cwd-${adapterType}-${scenario}`);
  await fs.mkdir(homeDir, { recursive: true });
  await fs.mkdir(cwd, { recursive: true });
  return {
    cwd,
    homeDir,
    env: {
      HOME: homeDir,
      CODEX_HOME: path.join(homeDir, ".codex"),
      PI_CODING_AGENT_DIR: path.join(homeDir, ".pi"),
      STUB_ADAPTER: adapterType,
      STUB_SCENARIO: scenario,
      STUB_SPAWN_COUNT_FILE: path.join(rootDir, `spawns-${adapterType}-${scenario}.txt`),
      STUB_DUMP_FILE: path.join(rootDir, `dump-${adapterType}-${scenario}.json`),
      STUB_PID_FILE: path.join(rootDir, `pids-${adapterType}-${scenario}.json`),
      CUSTOM_SAFE_VAR: "safe-value",
      CUSTOM_SECRET_TOKEN: "top-secret-token-value",
    } as Record<string, string>,
  };
}

export async function readSpawnCount(spawnCountFile: string): Promise<number> {
  try {
    return (await fs.readFile(spawnCountFile, "utf8")).split(/\r?\n/).filter(Boolean).length;
  } catch {
    return 0;
  }
}

export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export async function waitForJsonFile<T>(filePath: string, timeoutMs = 4_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const raw = await fs.readFile(filePath, "utf8");
      if (raw.trim().length > 0) return JSON.parse(raw) as T;
    } catch {
      // wait for stub output
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for JSON file: ${filePath}`);
}

export function verifySessionCodecMatrix(codec: AdapterSessionCodec, cwd: string) {
  const canonical = codec.serialize({ sessionId: "  sess-123  ", cwd: `  ${cwd}  `, extra: true });
  if (!canonical) throw new Error("Expected canonical serialize to return object");
  return {
    canonical,
    roundTripped: codec.deserialize(canonical),
    snake: codec.deserialize({ session_id: "sess-snake", workdir: cwd }),
    display: codec.getDisplayId?.(canonical) ?? null,
    nullDeserialize: codec.deserialize(null),
    primitiveDeserialize: codec.deserialize("not-an-object"),
    arrayDeserialize: codec.deserialize(["sess-123"]),
    emptySerialize: codec.serialize({ sessionId: "   " }),
    nullDisplay: codec.getDisplayId?.(null) ?? null,
  };
}

export function getAdapterModule(type: LocalCliAdapterType) {
  return getServerAdapter(type);
}

export function stubCliPath(): string {
  return path.resolve(import.meta.dirname, "thin-adapter-stub-cli.mjs");
}

export async function makeContractTempDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), "paperclip-thin-contract-"));
}
