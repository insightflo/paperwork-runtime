import os from "node:os";
import path from "node:path";

function configuredHome(config: Record<string, unknown>): string | null {
  const env = config.env;
  if (typeof env !== "object" || env === null || Array.isArray(env)) return null;
  const home = (env as Record<string, unknown>).HOME;
  return typeof home === "string" && home.trim().length > 0 ? home.trim() : null;
}

export function resolvePiHome(config: Record<string, unknown>): string {
  return path.resolve(configuredHome(config) ?? os.homedir());
}

export function resolvePiSessionsDir(config: Record<string, unknown>): string {
  return path.join(resolvePiHome(config), ".pi", "paperclips");
}

export function resolvePiSkillsDir(config: Record<string, unknown>): string {
  return path.join(resolvePiHome(config), ".pi", "agent", "skills");
}

function readConfiguredEnvValue(config: Record<string, unknown>, key: string): unknown {
  const env = config.env;
  if (typeof env !== "object" || env === null || Array.isArray(env)) return undefined;
  return (env as Record<string, unknown>)[key];
}

function isDisabledEnvValue(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "0" || normalized === "false";
}

export function usePiIsolatedSkillsDir(config: Record<string, unknown>): boolean {
  return !isDisabledEnvValue(readConfiguredEnvValue(config, "PAPERWORK_PI_ISOLATED_SKILLS")) &&
    !isDisabledEnvValue(process.env.PAPERWORK_PI_ISOLATED_SKILLS);
}

export function resolvePiIsolatedSkillsDir(config: Record<string, unknown>, agentId: string): string {
  const safeAgentId = encodeURIComponent(agentId.trim() || "agent");
  return path.join(resolvePiHome(config), ".pi", "paperclip-managed", "skills", safeAgentId);
}
