import { afterEach, describe, expect, it, vi } from "vitest";
import { buildThinAdapterBaseEnv } from "@paperwork/adapter-utils";
import {
  appendOrRefreshMissionOwnerHumanInputInstructions,
  buildMainExecutorOversightDescription,
  HUMAN_INPUT_INSTRUCTIONS_END_MARKER,
  HUMAN_INPUT_INSTRUCTIONS_START_MARKER,
  MISSION_OWNER_HUMAN_INPUT_INSTRUCTIONS,
} from "../services/missions/oversight-human-input-instructions.js";
import {
  createOversightSleepGuardHandler,
  detectOversightSleepCommand,
  isOversightSleepGuardEnabled,
} from "../../../packages/adapters/pi-local/src/server/oversight-sleep-guard.js";
import type { PiToolCallHandler } from "../../../packages/adapters/pi-local/src/server/nested-cli-spawn-guard.js";
import paperclipToolOutputBudget from "../../../packages/adapters/pi-local/src/server/tool-output-budget-extension.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("P1-21 Layer 1: oversight single-shot check-in instructions", () => {
  it("documents single-shot check-in & no foreground sleep polling in both constants and builder", () => {
    const built = buildMainExecutorOversightDescription({
      missionTitle: "Alpha Research",
      workflowName: "Deep Dive",
    });

    for (const target of [MISSION_OWNER_HUMAN_INPUT_INSTRUCTIONS, built]) {
      expect(target).toContain("single-shot check-in");
      expect(target).toContain("NOT a persistent monitoring daemon");
      expect(target).toContain("no_action_waiting");
      expect(target).toContain("exit immediately");
      expect(target).toContain("Runtime supervision/timers automatically wake this oversight issue");
    }
    expect(built).toMatch(/NEVER wait with foreground bash sleep/i);
  });

  it("refreshes the marked instruction block cleanly without altering surrounding prose", () => {
    const prefix = "Custom header\n";
    const suffix = "\nCustom footer";
    const legacy = `${prefix}${HUMAN_INPUT_INSTRUCTIONS_START_MARKER}\nStale rules\n${HUMAN_INPUT_INSTRUCTIONS_END_MARKER}${suffix}`;
    const refreshed = appendOrRefreshMissionOwnerHumanInputInstructions(legacy);

    expect(refreshed).toBe(
      `${prefix}${HUMAN_INPUT_INSTRUCTIONS_START_MARKER}\n${MISSION_OWNER_HUMAN_INPUT_INSTRUCTIONS}\n${HUMAN_INPUT_INSTRUCTIONS_END_MARKER}${suffix}`,
    );
    expect(appendOrRefreshMissionOwnerHumanInputInstructions(refreshed)).toBe(refreshed);
  });
});

describe("P1-21 Layer 2a: thin-adapter-env PAPERCLIP_ISSUE_ORIGIN_KIND", () => {
  it("emits PAPERCLIP_ISSUE_ORIGIN_KIND when ownerTaskIssue.originKind is set and omits when absent", () => {
    const withOrigin = buildThinAdapterBaseEnv({
      runId: "run-1",
      agent: { id: "agent-1", companyId: "company-1" },
      config: {},
      context: {
        paperclipMissionOwnerTaskContext: {
          ownerTaskIssue: { id: "issue-1", originKind: "mission_main_executor_oversight" },
        },
      },
      authToken: "tok",
      inheritedEnv: { PATH: "/usr/bin", PAPERCLIP_ISSUE_ORIGIN_KIND: "spoofed" },
    });
    expect(withOrigin.env.PAPERCLIP_ISSUE_ORIGIN_KIND).toBe("mission_main_executor_oversight");
    expect(withOrigin.runtimeEnv.PAPERCLIP_ISSUE_ORIGIN_KIND).toBe("mission_main_executor_oversight");

    const withoutOrigin = buildThinAdapterBaseEnv({
      runId: "run-2",
      agent: { id: "agent-1", companyId: "company-1" },
      config: {},
      context: {},
      authToken: "tok",
      inheritedEnv: { PATH: "/usr/bin", PAPERCLIP_ISSUE_ORIGIN_KIND: "spoofed" },
    });
    expect(withoutOrigin.env.PAPERCLIP_ISSUE_ORIGIN_KIND).toBeUndefined();
    expect(withoutOrigin.runtimeEnv.PAPERCLIP_ISSUE_ORIGIN_KIND).toBeUndefined();
  });
});

describe("P1-21 Layer 2b: oversight-sleep-guard", () => {
  it.each([
    "sleep 20",
    "sleep 90",
    "sleep 180",
    "sleep 200",
    "sleep 300",
    "sleep 1m",
    "sleep 0.5m",
    "sleep 1h",
    "sleep 1d",
    "sleep inf",
    "sleep infinity",
    "sleep 5 5",
    "timeout 120 sleep 180",
    "FOO=1 env BAR=2 nohup sleep 30",
    'bash -c "sleep 60"',
    "sh -c 'sleep 10'",
    'eval "sleep 30"',
    "OUT=$(sleep 20)",
    "Start-Sleep -Seconds 30",
    "Start-Sleep -Milliseconds 15000",
    "while true; do sleep 2; done",
    "until false; do sleep 1; done",
    "for i in 1 2 3; do sleep 1; done",
    "while ($true) { Start-Sleep 2 }",
    "while true; do { echo ok; }; sleep 2; done",
    "sleep 30 >/dev/null 2>&1",
    "sleep 30 > /dev/null",
    "sleep 30s>/dev/null",
    "2>/dev/null sleep 30",
    "sleep 30 &>/dev/null",
    "sleep 30 >&/dev/null",
    "while true; do sleep 2 >/dev/null 2>&1; done",
    "while sleep 2; do echo polling; done",
    "while sleep 30; do echo polling; done",
    "until sleep 2; do echo polling; done",
    "if sleep 30; then echo done; fi",
    "if sleep 30 >/dev/null 2>&1; then echo done; fi",
    "while true; do sleep $WAIT; done",
    "for i in 1 2 3; do sleep $i; done",
    "while ($true) { Start-Sleep $delay }",
  ])("blocks oversight foreground polling command: %s", async (cmd) => {
    expect(detectOversightSleepCommand(cmd)).not.toBeNull();
    const handler = createOversightSleepGuardHandler({
      PAPERCLIP_ISSUE_ORIGIN_KIND: "mission_main_executor_oversight",
    });
    const res = await handler({ toolName: "bash", input: { command: cmd } });
    expect(res?.block).toBe(true);
    expect(res?.reason).toContain("single-shot check-in");
    expect(res?.reason).toContain("no_action_waiting");
  });

  it.each([
    "mission_owner_periodic_review",
    "mission_oversight_failure",
    "mission_oversight_liveness_ghost",
  ])("activates guard via PAPERCLIP_WAKE_REASON=%s", async (wakeReason) => {
    const handler = createOversightSleepGuardHandler({ PAPERCLIP_WAKE_REASON: wakeReason });
    const res = await handler({ toolName: "powershell", input: { command: "Start-Sleep -Seconds 60" } });
    expect(res?.block).toBe(true);
  });

  it("produces zero false positives on non-oversight runs", async () => {
    for (const env of [
      {},
      { PAPERCLIP_ISSUE_ORIGIN_KIND: "mission_main_executor_unblock" },
      { PAPERCLIP_WAKE_REASON: "issue_assigned" },
    ]) {
      expect(isOversightSleepGuardEnabled(env)).toBe(false);
      const handler = createOversightSleepGuardHandler(env);
      expect(await handler({ toolName: "bash", input: { command: "sleep 180" } })).toBeUndefined();
      expect(await handler({ toolName: "bash", input: { command: "while true; do sleep 5; done" } })).toBeUndefined();
    }
  });

  it.each([
    "sleep 2",
    "sleep 2 >/dev/null 2>&1",
    "if sleep 2; then echo ok; fi",
    "sleep 9",
    "sleep 0.5",
    "Start-Sleep -Seconds 2",
    "Start-Sleep -Milliseconds 500",
    "while true; do echo ok; done; sleep 2",
    'echo "sleep 180"',
    'printf \'{"cmd":"while true; do sleep 180; done"}\'',
    "# sleep 180\necho ok",
    "cat <<'EOF'\nsleep 180\nwhile true; do sleep 2; done\nEOF",
    "cat <<EOF\nsleep 180\nEOF",
    'grep "sleep 300" file',
    'rg "while true; do sleep 2; done" src/',
    'git log --grep="sleep 180"',
  ])("allows safe command even in oversight run: %s", async (cmd) => {
    const handler = createOversightSleepGuardHandler({
      PAPERCLIP_ISSUE_ORIGIN_KIND: "mission_main_executor_oversight",
    });
    expect(await handler({ toolName: "bash", input: { command: cmd } })).toBeUndefined();
  });

  it("ignores non-shell tools, respects PAPERWORK_BLOCK_OVERSIGHT_SLEEP=0/false, and caps recursion depth", async () => {
    const oversightHandler = createOversightSleepGuardHandler({
      PAPERCLIP_ISSUE_ORIGIN_KIND: "mission_main_executor_oversight",
    });
    expect(await oversightHandler({ toolName: "read", input: { command: "sleep 180" } })).toBeUndefined();

    for (const override of ["0", "false"]) {
      const disabled = createOversightSleepGuardHandler({
        PAPERCLIP_ISSUE_ORIGIN_KIND: "mission_main_executor_oversight",
        PAPERWORK_BLOCK_OVERSIGHT_SLEEP: override,
      });
      expect(await disabled({ toolName: "bash", input: { command: "sleep 180" } })).toBeUndefined();
    }

    const deepParens = `${"$(".repeat(2500)}sleep 180`;
    expect(() => detectOversightSleepCommand(deepParens)).not.toThrow();
    const deepHeredocs = `${Array.from({ length: 2000 }, (_, i) => `cat <<E${i}\n$(`).join("")}sleep 180`;
    expect(() => detectOversightSleepCommand(deepHeredocs)).not.toThrow();
  });
});

describe("P1-21 Layer 2c: composed tool-output-budget-extension", () => {
  it("keeps a single tool_call registration and enforces nestedCliGuard then oversightSleepGuard", async () => {
    vi.stubEnv("PAPERCLIP_ISSUE_ORIGIN_KIND", "mission_main_executor_oversight");
    vi.stubEnv("PAPERWORK_PI_SPILL_DIR", "");
    const registrations: Record<string, number> = { tool_call: 0, tool_result: 0, context: 0, session_shutdown: 0 };
    const handlers: { tool_call?: PiToolCallHandler; tool_result?: unknown; context?: unknown; session_shutdown?: unknown } = {};
    const pi = {
      on(eventName: "tool_call" | "tool_result" | "context" | "session_shutdown", fn: unknown) {
        registrations[eventName] = (registrations[eventName] ?? 0) + 1;
        handlers[eventName] = fn as never;
      },
    };

    paperclipToolOutputBudget(pi as Parameters<typeof paperclipToolOutputBudget>[0]);
    expect(registrations).toEqual({ tool_call: 1, tool_result: 1, context: 1, session_shutdown: 0 });

    const toolCall = handlers.tool_call!;
    const sleepBlocked = await toolCall({ toolName: "bash", input: { command: "sleep 180" } });
    expect(sleepBlocked?.block).toBe(true);
    expect(sleepBlocked?.reason).toContain("single-shot check-in");

    const cliAndSleepBlocked = await toolCall({
      toolName: "bash",
      input: { command: 'pi -p "audit" && sleep 180' },
    });
    expect(cliAndSleepBlocked?.block).toBe(true);
    expect(cliAndSleepBlocked?.reason).toContain("nested CLI spawn (pi)");

    expect(await toolCall({ toolName: "bash", input: { command: "sleep 2" } })).toBeUndefined();
    expect(await toolCall({ toolName: "bash", input: { command: 'echo "sleep 180"' } })).toBeUndefined();
  });
});
