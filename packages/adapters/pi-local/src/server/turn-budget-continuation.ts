import fs from "node:fs/promises";
import path from "node:path";
import {
  readTurnBudgetContinuationCheckpoint,
  TURN_BUDGET_CONTINUATION_CHECKPOINT_INVALID_ERROR_CODE,
} from "@paperclipai/adapter-utils";
import type { AdapterExecutionResult } from "@paperclipai/adapter-utils";
import { asString } from "@paperclipai/adapter-utils/server-utils";
import { piFlavor } from "./pi-flavor.js";

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function failureResult(input: {
  sessionId: string;
  cwd: string;
  detail: string;
}): AdapterExecutionResult {
  return {
    exitCode: 1,
    signal: null,
    timedOut: false,
    errorMessage: `turn budget continuation checkpoint invalid: ${input.detail}`,
    errorCode: TURN_BUDGET_CONTINUATION_CHECKPOINT_INVALID_ERROR_CODE,
    sessionId: input.sessionId,
    sessionParams: { sessionId: input.sessionId, cwd: input.cwd },
    sessionDisplayId: input.sessionId,
    clearSession: false,
  };
}

export async function preflightTurnBudgetContinuationResume(input: {
  context: Record<string, unknown>;
  runtimeSessionId: string;
  runtimeSessionCwd: string;
  cwd: string;
}): Promise<AdapterExecutionResult | null> {
  const checkpoint = readTurnBudgetContinuationCheckpoint(input.context);
  if (!checkpoint) return null;
  const sessionId = checkpoint.sessionId;
  const fail = (detail: string) => failureResult({ sessionId, cwd: input.cwd, detail });
  if (checkpoint.adapterType !== "pi_local") return fail("adapter_type_changed");
  if (!input.runtimeSessionId || input.runtimeSessionId !== sessionId) return fail("checkpoint_missing_or_changed");
  const checkpointCwd = readNonEmptyString(checkpoint.sessionParams?.cwd) ?? checkpoint.cwd;
  if (checkpointCwd && path.resolve(checkpointCwd) !== path.resolve(input.cwd)) return fail("checkpoint_cwd_mismatch");
  if (input.runtimeSessionCwd && path.resolve(input.runtimeSessionCwd) !== path.resolve(input.cwd)) {
    return fail("runtime_cwd_mismatch");
  }
  const exists = await fs.access(sessionId).then(() => true, () => false);
  if (!exists) return fail("checkpoint_unavailable");
  return null;
}

export function turnBudgetContinuationUnknownSessionResult(
  base: AdapterExecutionResult,
  input: { sessionId: string; cwd: string },
): AdapterExecutionResult {
  return {
    ...base,
    errorMessage: `turn budget continuation checkpoint invalid: unknown_session`,
    errorCode: TURN_BUDGET_CONTINUATION_CHECKPOINT_INVALID_ERROR_CODE,
    sessionId: input.sessionId,
    sessionParams: { sessionId: input.sessionId, cwd: input.cwd },
    sessionDisplayId: input.sessionId,
    clearSession: false,
  };
}

export function hasTurnBudgetContinuationCheckpoint(context: Record<string, unknown>): boolean {
  return readTurnBudgetContinuationCheckpoint(context) !== null;
}

export async function resolvePiSessionForExecution(input: {
  context: Record<string, unknown>;
  runtime: {
    sessionId: string | null;
    sessionParams: Record<string, unknown> | null;
  };
  cwd: string;
  sessionsDir: string;
  agentId: string;
  onLog: (stream: "stdout" | "stderr", chunk: string) => Promise<void>;
  buildSessionPath: (sessionsDir: string, agentId: string, timestamp: string) => string;
}): Promise<{
  failure: AdapterExecutionResult | null;
  runtimeSessionId: string;
  canResumeSession: boolean;
  sessionPath: string;
}> {
  // Handle session
  const runtimeSessionParams = piFlavor.sessionCodec.deserialize(input.runtime.sessionParams) ?? {};
  const runtimeSessionId = asString(runtimeSessionParams.sessionId, input.runtime.sessionId ?? "");
  const runtimeSessionCwd = asString(runtimeSessionParams.cwd, "");
  const failure = await preflightTurnBudgetContinuationResume({
    context: input.context,
    runtimeSessionId,
    runtimeSessionCwd,
    cwd: input.cwd,
  });
  const canResumeSession =
    runtimeSessionId.length > 0 &&
    (runtimeSessionCwd.length === 0 || path.resolve(runtimeSessionCwd) === path.resolve(input.cwd));
  const sessionPath = canResumeSession
    ? runtimeSessionId
    : input.buildSessionPath(input.sessionsDir, input.agentId, new Date().toISOString());

  if (!failure && runtimeSessionId && !canResumeSession) {
    await input.onLog(
      "stdout",
      `[paperclip] Pi session "${runtimeSessionId}" was saved for cwd "${runtimeSessionCwd}" and will not be resumed in "${input.cwd}".\n`,
    );
  }

  // Ensure session file exists (Pi requires this on first run)
  if (!failure && !canResumeSession) {
    try {
      await fs.writeFile(sessionPath, "", { flag: "wx" });
    } catch (err) {
      // File may already exist, that's ok
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
        throw err;
      }
    }
  }
  return { failure, runtimeSessionId, canResumeSession, sessionPath };
}
