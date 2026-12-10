import type { PaperclipConfig } from "../config/schema.js";
import { checkPort } from "../utils/net.js";
import type { CheckResult } from "./index.js";

type PortAvailability = boolean | { available: boolean; error?: string };
export type PortAvailabilityChecker = (port: number) => PortAvailability | Promise<PortAvailability>;

export interface PortCheckOptions {
  checkPort?: PortAvailabilityChecker;
  checkAvailability?: PortAvailabilityChecker;
  availabilityChecker?: PortAvailabilityChecker;
  probe?: PortAvailabilityChecker;
}

function resolveChecker(input?: PortAvailabilityChecker | PortCheckOptions): PortAvailabilityChecker {
  if (typeof input === "function") return input;
  return input?.checkPort ?? input?.checkAvailability ?? input?.availabilityChecker ?? input?.probe ?? checkPort;
}

async function probePort(
  checker: PortAvailabilityChecker,
  port: number,
): Promise<{ available: boolean; error?: string }> {
  try {
    const result = await checker(port);
    if (typeof result === "boolean") return { available: result };
    if (result && typeof result.available === "boolean") return result;
    return { available: false };
  } catch (err) {
    return { available: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function portCheck(
  config: PaperclipConfig,
  checkerInput?: PortAvailabilityChecker | PortCheckOptions,
): Promise<CheckResult> {
  const port = config.server.port;
  const checker = resolveChecker(checkerInput);
  const result = await probePort(checker, port);

  if (result.available) {
    return {
      name: "Server port",
      status: "pass",
      message: `Port ${port} is available`,
    };
  }

  const baseMessage = result.error ?? `Port ${port} is not available`;
  const scanEnd = Math.min(port + 20, 65535);
  for (let candidate = port + 1; candidate <= scanEnd; candidate += 1) {
    const alternate = await probePort(checker, candidate);
    if (alternate.available) {
      return {
        name: "Server port",
        status: "warn",
        message: `${baseMessage}; next available port is ${candidate}`,
        canRepair: false,
        repairHint: `Set PORT=${candidate} before starting Paperwork`,
      };
    }
  }

  const scanMessage = port + 1 <= scanEnd ? `no free port found in ${port + 1}-${scanEnd}` : "no higher valid port is available";
  return {
    name: "Server port",
    status: "warn",
    message: baseMessage,
    canRepair: false,
    repairHint: `Check what's using port ${port} with: lsof -i :${port}; ${scanMessage}`,
  };
}
