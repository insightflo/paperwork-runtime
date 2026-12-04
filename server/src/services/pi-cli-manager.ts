import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { eq } from "drizzle-orm";
import { instanceSettings, type Db } from "@paperclipai/db";
import { resetCommandCodeModelsCacheForTests } from "@paperclipai/adapter-commandcode-local/server";
import { resetPiModelsCacheForTests } from "@paperclipai/adapter-pi-local/server";
import { readPaperworkEnv } from "@paperclipai/shared/env-compat";
import type { CliRuntimeId, CliRuntimeStatus, PiCliActionResult, PiCliProviderStatus, PiCliStatusSnapshot } from "@paperclipai/shared/types/instance";
import { resetClaudeModelsCacheForTests } from "../adapters/claude-models.js";
import { resetCodexModelsCacheForTests } from "../adapters/codex-models.js";
import { listAdapterModels } from "../adapters/registry.js";
import { badRequest } from "../errors.js";
import { localEncryptedProvider } from "../secrets/local-encrypted-provider.js";
import { instanceSettingsService } from "./instance-settings.js";
import { resolveRustBinary } from "./rust-binary-resolver.js";

const STATUS_TIMEOUT_MS = 15_000;
const UPDATE_TIMEOUT_MS = 60_000;
const RUST_BIN_TIMEOUT_MS = 25_000;
const RUST_MAX_BUFFER_BYTES = 4 * 1024 * 1024;
const RUST_MAX_STDERR_BYTES = 64 * 1024;
const PROVIDER_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const COMMON_PI_PATHS = ["/home/dev/.npm-global/bin/pi", "/home/dev/.bun/bin/pi", path.join(os.homedir(), ".bun", "bin", "pi")];
const VALID_RUNTIME_IDS = new Set<CliRuntimeId>([
  "pi", "codex", "claude", "opencode", "commandcode", "antigravity", "gemini", "hermes", "cursor",
]);

export type PiCliExecFile = (command: string, args: string[], options: { timeout: number }) => Promise<{ stdout: string; stderr: string }>;
export interface PiCliManagerOptions { homeDir?: string; agentDir?: string; piCommand?: string; execFileImpl?: PiCliExecFile; /** npm 최신 버전 조회(checkUpdates) off 시 false. 기본 on. */ checkUpdates?: boolean }
export type PiCliSyncDirection = "both" | "to_pi" | "from_pi";
interface StoredProvider { id: string; name: string; baseUrl: string; model?: string; apiKeyEncrypted?: unknown }
type CliRuntimeImportedProvider = { id: string; name: string; baseUrl: string; model?: string; apiKey?: string };
type CliRuntimeSyncOutput = { pushed: number; importedProviders: CliRuntimeImportedProvider[] };
type CliRuntimeLogoutOutput = { removed: boolean };

const execFileAsync = promisify(execFile);
const defaultExecFile: PiCliExecFile = (command, args, options) =>
  execFileAsync(command, args, { timeout: options.timeout, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" });
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isFile = (candidate: string) => { try { return statSync(candidate).isFile(); } catch { return false; } };
const isStringArray = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === "string");
const isOptionalString = (value: unknown): value is string | undefined => value === undefined || typeof value === "string";
const isNullableString = (value: unknown): value is string | null => value === null || typeof value === "string";
const isNonNegativeSafeInteger = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export function isValidCliRuntimeId(value: unknown): value is CliRuntimeId {
  return typeof value === "string" && VALID_RUNTIME_IDS.has(value as CliRuntimeId);
}

type CliRuntimeSubcommand = "status" | "sync" | "logout";

function cliRuntimeError(kind: string, subcommand: CliRuntimeSubcommand, detail?: string): Error {
  return new Error(`[cli-runtime] ${kind} (${subcommand})${detail ? `: ${detail}` : ""}`);
}

function runRustCliRuntime<TResponse>(
  subcommand: CliRuntimeSubcommand,
  payload: unknown,
  validateShape: (response: unknown) => TResponse | null,
): Promise<TResponse> {
  const bin = resolveRustBinary("PAPERWORK_CLI_RUNTIME_BIN", "cli-runtime", "paperwork-cli-runtime");
  return new Promise<TResponse>((resolve, reject) => {
    let input: string;
    try {
      input = JSON.stringify(payload);
    } catch (err) {
      reject(cliRuntimeError("payload_encode_error", subcommand, err instanceof Error ? err.message : String(err)));
      return;
    }

    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(bin, [subcommand], { stdio: ["pipe", "pipe", "pipe"] });
    } catch (err) {
      reject(cliRuntimeError("spawn_error", subcommand, err instanceof Error ? err.message : String(err)));
      return;
    }

    const stdoutChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderr = "";
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      child.kill("SIGKILL");
      reject(error);
    };

    timer = setTimeout(() => fail(cliRuntimeError("timeout", subcommand)), RUST_BIN_TIMEOUT_MS);

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > RUST_MAX_BUFFER_BYTES) {
        fail(cliRuntimeError("stdout_overflow", subcommand));
        return;
      }
      stdoutChunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-RUST_MAX_STDERR_BYTES);
    });
    child.on("error", (err) => fail(cliRuntimeError("spawn_error", subcommand, err.message)));
    child.stdin.on("error", (err) => fail(cliRuntimeError("stdin_error", subcommand, err.message)));
    child.stdout.on("error", (err) => fail(cliRuntimeError("stdout_error", subcommand, err.message)));
    child.stderr.on("error", (err) => fail(cliRuntimeError("stderr_error", subcommand, err.message)));
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (code !== 0) {
        const detail = stderr.trim();
        reject(cliRuntimeError(`exit_${code ?? "signal"}`, subcommand, detail || undefined));
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(Buffer.concat(stdoutChunks, stdoutBytes).toString("utf8"));
      } catch {
        reject(cliRuntimeError("bad_json", subcommand));
        return;
      }
      const shaped = validateShape(parsed);
      if (shaped === null) {
        reject(cliRuntimeError("bad_shape", subcommand));
        return;
      }
      resolve(shaped);
    });

    try {
      child.stdin.end(input);
    } catch (err) {
      fail(cliRuntimeError("payload_encode_error", subcommand, err instanceof Error ? err.message : String(err)));
    }
  });
}

function isProviderStatus(value: unknown): value is PiCliProviderStatus {
  return isRecord(value) && typeof value.id === "string"
    && isOptionalString(value.baseUrl) && isOptionalString(value.api)
    && isNonNegativeSafeInteger(value.modelCount) && isStringArray(value.models)
    && typeof value.authConfigured === "boolean";
}

function isRuntimeStatus(value: unknown): value is CliRuntimeStatus {
  return isRecord(value) && isValidCliRuntimeId(value.id)
    && typeof value.name === "string" && typeof value.adapterType === "string"
    && typeof value.installed === "boolean" && isNullableString(value.executablePath)
    && isNullableString(value.version) && typeof value.authConfigured === "boolean"
    && (value.authSource === undefined || isNullableString(value.authSource)) && isNonNegativeSafeInteger(value.modelCount)
    && isStringArray(value.sampleModels) && typeof value.supportsSelfUpdate === "boolean"
    && typeof value.supportsModelUpdate === "boolean" && typeof value.supportsProviderSync === "boolean"
    && (value.latestVersion === undefined || isNullableString(value.latestVersion))
    && typeof value.updateAvailable === "boolean" && isOptionalString(value.error);
}

function statusSnapshotFromResponse(response: unknown): PiCliStatusSnapshot | null {
  if (!isRecord(response) || typeof response.installed !== "boolean"
    || !isNullableString(response.executablePath) || !isNullableString(response.version)
    || typeof response.agentDir !== "string" || !Array.isArray(response.providers)
    || !response.providers.every(isProviderStatus) || !isStringArray(response.catalogModels)
    || !Array.isArray(response.runtimes) || !response.runtimes.every(isRuntimeStatus)
    || !isOptionalString(response.error)) {
    return null;
  }
  return response as unknown as PiCliStatusSnapshot;
}

function isImportedProvider(value: unknown): value is CliRuntimeImportedProvider {
  return isRecord(value) && typeof value.id === "string" && typeof value.name === "string"
    && typeof value.baseUrl === "string" && isOptionalString(value.model) && isOptionalString(value.apiKey);
}

function syncOutputFromResponse(response: unknown): CliRuntimeSyncOutput | null {
  if (!isRecord(response) || !isNonNegativeSafeInteger(response.pushed)
    || !Array.isArray(response.importedProviders) || !response.importedProviders.every(isImportedProvider)) {
    return null;
  }
  return response as unknown as CliRuntimeSyncOutput;
}

function logoutOutputFromResponse(response: unknown): CliRuntimeLogoutOutput | null {
  return isRecord(response) && typeof response.removed === "boolean" ? { removed: response.removed } : null;
}

function flushAllAdapterModelCaches(): void {
  resetPiModelsCacheForTests();
  resetCommandCodeModelsCacheForTests();
  resetCodexModelsCacheForTests();
  resetClaudeModelsCacheForTests();
}

function resolveAgentDir(opts: PiCliManagerOptions): string {
  const override = opts.agentDir ?? readPaperworkEnv("PAPERWORK_PI_AGENT_DIR");
  return typeof override === "string" && override.trim() ? override.trim() : path.join(os.homedir(), ".pi", "agent");
}

function resolvePiCommand(opts: PiCliManagerOptions): { command: string; executablePath: string | null } {
  const override = opts.piCommand ?? readPaperworkEnv("PAPERWORK_PI_COMMAND");
  if (typeof override === "string" && override.trim()) return { command: override.trim(), executablePath: override.trim() };
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    const candidate = dir ? path.join(dir, "pi") : "";
    if (candidate && isFile(candidate)) return { command: candidate, executablePath: candidate };
  }
  for (const candidate of COMMON_PI_PATHS) {
    if (isFile(candidate)) return { command: candidate, executablePath: candidate };
  }
  return { command: "pi", executablePath: null };
}

const execPi = (opts: PiCliManagerOptions, command: string, args: string[], timeout: number) =>
  (opts.execFileImpl ?? defaultExecFile)(command, args, { timeout });

function execErrorLine(err: unknown): string {
  const text = isRecord(err) && typeof err.stderr === "string" && err.stderr.trim() ? err.stderr
    : err instanceof Error ? err.message : "";
  return (text.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? "unknown_error").slice(0, 200);
}

/** 코어 semver 비교. "pi 9.9.9"처럼 접두 텍스트가 섞여도 첫 숫자 토큰을 기준으로 비교한다.
 * 파싱 실패시 0(같음) — 업데이트 있음으로 오탐하지 않는다. */
export function compareSemver(a: string, b: string): number {
  const coreNumbers = (value: string): number[] => {
    const token = value.trim().split(/\s+/).find((part) => /^\d/.test(part)) ?? "";
    return token
      .replace(/^v/i, "")
      .split(/[+-]/)[0]
      .split(".")
      .map((part) => Number.parseInt(part, 10));
  };
  const [na, nb] = [coreNumbers(a), coreNumbers(b)];
  if (na.length === 0 || nb.length === 0) return 0;
  if (na.some(Number.isNaN) || nb.some(Number.isNaN)) return 0;
  const len = Math.max(na.length, nb.length);
  for (let i = 0; i < len; i += 1) {
    const diff = (na[i] ?? 0) - (nb[i] ?? 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

async function enrichRuntimesWithAdapterModels(runtimes: CliRuntimeStatus[], piCatalogModels: string[]): Promise<CliRuntimeStatus[]> {
  return Promise.all(runtimes.map(async (rt) => {
    if (rt.id === "pi") {
      return { ...rt, modelCount: piCatalogModels.length, sampleModels: piCatalogModels.slice(0, 5) };
    }
    if (!rt.installed) return rt;
    try {
      const models = await Promise.race([
        listAdapterModels(rt.adapterType),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), 1_500)),
      ]);
      const ids = models.map((m) => m.id).filter(Boolean);
      return { ...rt, modelCount: ids.length, sampleModels: ids.slice(0, 5) };
    } catch {
      return rt;
    }
  }));
}

export async function getPiCliStatus(opts: PiCliManagerOptions = {}): Promise<PiCliStatusSnapshot> {
  const agentDir = resolveAgentDir(opts);
  const snapshot = await runRustCliRuntime("status", {
    homeDir: opts.homeDir ?? os.homedir(),
    piAgentDir: agentDir,
    ...(opts.piCommand ? { commandOverrides: { pi: opts.piCommand } } : {}),
    checkUpdates: opts.checkUpdates ?? true,
  }, statusSnapshotFromResponse);
  if (Array.isArray(snapshot.runtimes) && !opts.homeDir) {
    snapshot.runtimes = await enrichRuntimesWithAdapterModels(snapshot.runtimes, snapshot.catalogModels ?? []);
  }
  return snapshot;
}

function readStoredProviders(general: Record<string, unknown>): StoredProvider[] {
  if (!Array.isArray(general.llmStructuredProviders)) return [];
  return general.llmStructuredProviders.flatMap((raw) => {
    if (!isRecord(raw) || typeof raw.id !== "string" || !raw.id || typeof raw.baseUrl !== "string" || !raw.baseUrl) return [];
    return [{
      id: raw.id,
      name: typeof raw.name === "string" && raw.name.trim() ? raw.name : raw.id,
      baseUrl: raw.baseUrl,
      ...(typeof raw.model === "string" && raw.model ? { model: raw.model } : {}),
      ...(raw.apiKeyEncrypted !== undefined ? { apiKeyEncrypted: raw.apiKeyEncrypted } : {}),
    }];
  });
}

const resolveSecret = (encrypted: unknown): Promise<string | undefined> =>
  isRecord(encrypted) && isRecord(encrypted.material)
    ? localEncryptedProvider.resolveVersion({ material: encrypted.material, externalRef: null }).catch(() => undefined)
    : Promise.resolve(undefined);

export async function syncInstanceProvidersWithPiCli(
  db: Db,
  opts: PiCliManagerOptions & { direction?: PiCliSyncDirection; fetchImpl?: typeof fetch } = {},
): Promise<PiCliActionResult> {
  const direction = opts.direction ?? "both";
  if (direction !== "both" && direction !== "to_pi" && direction !== "from_pi") {
    throw badRequest(`Invalid pi-cli sync direction: ${String(direction)}`);
  }
  const agentDir = resolveAgentDir(opts);
  const general = (await db.select({ general: instanceSettings.general }).from(instanceSettings)
    .where(eq(instanceSettings.singletonKey, "default")).then((rows) => rows[0]?.general)) ?? {};
  const storedProviders = readStoredProviders(general);
  const providers: Array<StoredProvider & { apiKey?: string }> = await Promise.all(
    storedProviders.map(async ({ apiKeyEncrypted, ...fields }) => ({ ...fields, apiKey: await resolveSecret(apiKeyEncrypted) })),
  );
  if (providers.length === 0 && typeof general.llmStructuredBaseUrl === "string" && general.llmStructuredBaseUrl) {
    providers.push({
      id: "default", name: "Default", baseUrl: general.llmStructuredBaseUrl,
      ...(typeof general.llmStructuredModel === "string" && general.llmStructuredModel ? { model: general.llmStructuredModel } : {}),
      apiKey: await resolveSecret(general.llmStructuredApiKeyEncrypted),
    });
  }

  const syncOut = await runRustCliRuntime("sync", {
    homeDir: os.homedir(),
    piAgentDir: agentDir,
    direction,
    webProviders: providers,
  }, syncOutputFromResponse);
  const imported = syncOut.importedProviders.length;
  if (imported > 0) {
    await instanceSettingsService(db).updateGeneral({
      llmStructuredProviders: [
        ...storedProviders.map(({ apiKeyEncrypted, ...fields }) => fields),
        ...syncOut.importedProviders,
      ],
    });
  }
  flushAllAdapterModelCaches();
  return {
    ok: true, action: "sync",
    message: `pushed ${syncOut.pushed} provider(s) to CLI harnesses, imported ${imported} provider(s) from pi`,
    status: await getPiCliStatus(opts),
  };
}

const RUNTIME_UPDATE_COMMANDS: Partial<Record<CliRuntimeId, [string, string[]]>> = {
  claude: ["claude", ["update"]],
  codex: ["npm", ["update", "-g", "@openai/codex"]],
  opencode: ["opencode", ["upgrade"]],
  commandcode: ["npm", ["update", "-g", "commandcode"]],
  gemini: ["npm", ["update", "-g", "@google/gemini-cli"]],
  hermes: ["hermes", ["update"]],
};

export async function runCliRuntimeUpdate(
  runtimeId: CliRuntimeId,
  target: "self" | "models",
  opts: PiCliManagerOptions = {},
): Promise<PiCliActionResult> {
  if (!isValidCliRuntimeId(runtimeId)) throw badRequest(`Invalid runtimeId: ${String(runtimeId)}`);
  if (target !== "self" && target !== "models") throw badRequest(`Invalid update target: ${String(target)}`);
  if (runtimeId === "pi") return runPiCliUpdate(target, opts);
  if (target === "models") {
    flushAllAdapterModelCaches();
    return {
      ok: true,
      action: "refresh_models",
      message: `${runtimeId} model cache refreshed`,
      status: await getPiCliStatus(opts),
    };
  }
  const spec = RUNTIME_UPDATE_COMMANDS[runtimeId];
  if (!spec) {
    return {
      ok: false,
      action: "update_cli",
      message: `${runtimeId} does not support in-place CLI self-update`,
      status: await getPiCliStatus(opts),
    };
  }
  const [cmd, args] = spec;
  try {
    await execPi(opts, cmd, args, UPDATE_TIMEOUT_MS);
    flushAllAdapterModelCaches();
    return {
      ok: true,
      action: "update_cli",
      message: `${runtimeId} CLI update completed`,
      status: await getPiCliStatus(opts),
    };
  } catch (err) {
    flushAllAdapterModelCaches();
    return {
      ok: false,
      action: "update_cli",
      message: `${runtimeId} CLI update failed: ${execErrorLine(err)}`,
      status: await getPiCliStatus(opts),
    };
  }
}

export async function runPiCliUpdate(target: "self" | "models", opts: PiCliManagerOptions = {}): Promise<PiCliActionResult> {
  if (target !== "self" && target !== "models") throw badRequest(`Invalid pi update target: ${String(target)}`);
  const action = target === "self" ? ("update_self" as const) : ("update_models" as const);
  const { command } = resolvePiCommand(opts);
  try {
    await execPi(opts, command, ["update", `--${target}`, "--no-approve"], UPDATE_TIMEOUT_MS);
    flushAllAdapterModelCaches();
    return { ok: true, action, message: `pi update --${target} completed`, status: await getPiCliStatus(opts) };
  } catch (err) {
    flushAllAdapterModelCaches();
    return { ok: false, action, message: `pi update --${target} failed: ${execErrorLine(err)}`, status: await getPiCliStatus(opts) };
  }
}

export async function logoutPiCliProvider(
  providerId: string,
  opts: PiCliManagerOptions & { runtimeId?: CliRuntimeId } = {},
): Promise<PiCliActionResult> {
  if (!PROVIDER_ID_RE.test(providerId)) throw badRequest("Invalid providerId");
  const runtimeId = opts.runtimeId ?? "pi";
  const agentDir = resolveAgentDir(opts);
  await runRustCliRuntime("logout", {
    homeDir: os.homedir(),
    piAgentDir: agentDir,
    runtimeId,
    providerId,
  }, logoutOutputFromResponse).catch(() => undefined);
  const { command } = resolvePiCommand(opts);
  let cliError: string | undefined;
  if (runtimeId === "pi") {
    try {
      await execPi(opts, command, ["auth", "logout", providerId], STATUS_TIMEOUT_MS);
    } catch (err) {
      cliError = execErrorLine(err);
    }
  }
  flushAllAdapterModelCaches();
  return {
    ok: true, action: "logout",
    message: `removed auth for provider "${providerId}"${cliError ? " (pi cli logout skipped)" : ""}`,
    status: await getPiCliStatus(opts),
  };
}
