import { buildPaperclipRuntimeBrief } from "@paperclipai/adapter-utils";
import { describe, expect, it } from "vitest";
import { buildPiUserPrompt } from "./prompt-sections.js";

const BOOTSTRAP = "Bootstrap the agent once.";
const HEARTBEAT = "Follow the Paperclip heartbeat procedure exactly.";
const LIVE_RUNTIME_BRIEF_INTRO =
  "The following Paperclip runtime brief is the live run context for this run; " +
  "use it as context for the heartbeat instructions above.";

function buildPrompt(input: {
  canResumeSession?: boolean;
  context: Record<string, unknown>;
}) {
  return buildPiUserPrompt({
    canResumeSession: input.canResumeSession ?? false,
    renderedBootstrapPrompt: input.canResumeSession ? "" : BOOTSTRAP,
    renderedHeartbeatPrompt: HEARTBEAT,
    context: input.context,
  });
}

describe("buildPiUserPrompt", () => {
  it("places stable bootstrap and heartbeat sections before the volatile runtime brief in a fresh session", () => {
    const context = { taskKey: "TASK-1", issueId: "issue-1", missionId: "mission-1" };
    const result = buildPrompt({ context });
    const runtimeBrief = buildPaperclipRuntimeBrief(context);

    expect(result.runtimeBrief).toBe(runtimeBrief);
    expect(result.userPrompt).toBe(
      [BOOTSTRAP, HEARTBEAT, LIVE_RUNTIME_BRIEF_INTRO, runtimeBrief].join("\n\n"),
    );
    expect(result.userPrompt.indexOf(BOOTSTRAP)).toBe(0);
    expect(result.userPrompt.indexOf(HEARTBEAT)).toBeGreaterThan(result.userPrompt.indexOf(BOOTSTRAP));
    expect(result.userPrompt.indexOf(LIVE_RUNTIME_BRIEF_INTRO)).toBeGreaterThan(result.userPrompt.indexOf(HEARTBEAT));
    expect(result.userPrompt.indexOf(runtimeBrief)).toBeGreaterThan(result.userPrompt.indexOf(LIVE_RUNTIME_BRIEF_INTRO));
  });

  it("shares an identical leading user-message prefix across fresh runs for different issues and missions", () => {
    const first = buildPrompt({
      context: { taskKey: "TASK-1", issueId: "issue-1", missionId: "mission-1" },
    });
    const second = buildPrompt({
      context: { taskKey: "TASK-2", issueId: "issue-2", missionId: "mission-2" },
    });
    const marker = "Paperclip runtime brief:";
    const firstPrefix = first.userPrompt.slice(0, first.userPrompt.indexOf(marker));
    const secondPrefix = second.userPrompt.slice(0, second.userPrompt.indexOf(marker));

    expect(first.userPrompt).toContain("issue-1");
    expect(second.userPrompt).toContain("issue-2");
    expect(first.userPrompt).not.toBe(second.userPrompt);
    expect(firstPrefix).toBe(secondPrefix);
    expect(firstPrefix).toBe(`${BOOTSTRAP}\n\n${HEARTBEAT}\n\n${LIVE_RUNTIME_BRIEF_INTRO}\n\n`);
  });

  it("keeps the resumed-session append ordering unchanged", () => {
    const context = { taskKey: "TASK-1", issueId: "issue-1", missionId: "mission-1" };
    const result = buildPrompt({ canResumeSession: true, context });
    const runtimeBrief = buildPaperclipRuntimeBrief(context);

    expect(result.userPrompt).toBe([runtimeBrief, HEARTBEAT].join("\n\n"));
    expect(result.userPrompt).not.toContain(LIVE_RUNTIME_BRIEF_INTRO);
    expect(result.userPrompt).not.toContain(BOOTSTRAP);
  });
});
