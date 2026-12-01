import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inferOpenAiCompatibleBiller } from "@paperclipai/adapter-utils";
import { DEFAULT_OPERATOR_INTERRUPT_POLL_MS } from "./operator-interrupt.js";

const moduleDir = path.dirname(fileURLToPath(import.meta.url));

export function buildPiRuntimeResourceArgs(extensionPath?: string): string[] {
  const compiledExtensionPath = path.join(moduleDir, "tool-output-budget-extension.js");
  const sourceExtensionPath = path.join(moduleDir, "tool-output-budget-extension.ts");
  return ["--no-skills", "--extension", extensionPath ?? (existsSync(compiledExtensionPath) ? compiledExtensionPath : sourceExtensionPath)];
}

export function firstNonEmptyLine(text: string): string {
  return text.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? "";
}

export function parseModelProvider(model: string | null): string | null {
  if (!model) return null;
  const trimmed = model.trim();
  if (!trimmed.includes("/")) return null;
  return trimmed.slice(0, trimmed.indexOf("/")).trim() || null;
}

export function parseModelId(model: string | null): string | null {
  if (!model) return null;
  const trimmed = model.trim();
  if (!trimmed.includes("/")) return trimmed || null;
  return trimmed.slice(trimmed.indexOf("/") + 1).trim() || null;
}

// Operator interrupt inbox poll interval. Production default 5s; tests and
// local debugging may lower it. Values below 20ms are treated as unset so a
// stray env var cannot spin the loop.
export function resolveOperatorInterruptPollMs(): number {
  const raw = process.env.PAPERCLIP_OPERATOR_INTERRUPT_POLL_MS;
  if (typeof raw !== "string" || raw.trim().length === 0) return DEFAULT_OPERATOR_INTERRUPT_POLL_MS;
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed) || parsed < 20) return DEFAULT_OPERATOR_INTERRUPT_POLL_MS;
  return parsed;
}

export function resolvePiBiller(env: Record<string, string>, provider: string | null): string {
  return inferOpenAiCompatibleBiller(env, null) ?? provider ?? "unknown";
}

export const sleepForMs = (ms: number): Promise<void> => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

export function hrElapsedMs(start: bigint): number {
  return Number((process.hrtime.bigint() - start) / 1_000_000n);
}
