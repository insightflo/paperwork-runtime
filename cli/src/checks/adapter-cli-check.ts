import fs from "node:fs";
import path from "node:path";
import type { CheckResult } from "./index.js";

export const ADAPTER_CLI_BINARIES = ["claude", "codex", "pi", "devin", "commandcode"] as const;
export type AdapterCliBinary = (typeof ADAPTER_CLI_BINARIES)[number];
export type AdapterCliProbe = (binary: AdapterCliBinary) => boolean;

export interface AdapterCliCheckOptions {
  probe?: AdapterCliProbe;
  probeFn?: AdapterCliProbe;
  isAvailable?: AdapterCliProbe;
  path?: string;
  pathExt?: string;
}

function executableNames(binary: string, pathExt?: string): string[] {
  if (process.platform !== "win32") return [binary];
  return (pathExt ?? ".EXE;.CMD;.BAT;.COM")
    .split(";")
    .filter(Boolean)
    .map((extension) => `${binary}${extension}`);
}

function accessProbe(candidate: string): boolean {
  try {
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function pathContainsBinary(
  binary: string,
  pathValue = process.env.PATH ?? "",
  pathExt = process.env.PATHEXT,
): boolean {
  for (const directory of pathValue.split(path.delimiter).filter(Boolean)) {
    for (const executable of executableNames(binary, pathExt)) {
      if (accessProbe(path.join(directory, executable))) return true;
    }
  }
  return false;
}

function resolveProbe(input: AdapterCliCheckOptions | AdapterCliProbe): AdapterCliProbe {
  if (typeof input === "function") return input;
  return (
    input.probe ??
    input.probeFn ??
    input.isAvailable ??
    ((binary) => pathContainsBinary(binary, input.path ?? process.env.PATH ?? "", input.pathExt))
  );
}

export function adapterCliCheck(input: AdapterCliCheckOptions | AdapterCliProbe = {}): CheckResult {
  const probe = resolveProbe(input);
  const detected = ADAPTER_CLI_BINARIES.filter((binary) => {
    try {
      return probe(binary);
    } catch {
      return false;
    }
  });

  if (detected.length > 0) {
    return {
      name: "Adapter CLIs",
      status: "pass",
      message: `Detected host adapter CLI${detected.length === 1 ? "" : "s"}: ${detected.join(", ")}`,
    };
  }

  return {
    name: "Adapter CLIs",
    status: "warn",
    message: "No supported host adapter CLI found on PATH",
    canRepair: false,
    repairHint:
      "Install and authenticate at least one host adapter CLI, then re-run `paperwork doctor`: " +
      "claude (install Claude Code and run `claude` to sign in), codex (`codex login`), " +
      "pi (install Pi and run `pi` to sign in), devin (install Devin CLI and run `devin` to sign in), " +
      "or commandcode (install Command Code and finish `commandcode`/`cmd login`).",
  };
}
