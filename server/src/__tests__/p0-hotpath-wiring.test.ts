import { describe, expect, it } from "vitest";
import type { ExceptionHuddleMetadata } from "@paperclipai/shared/validators/exception-huddle";
import {
  buildExceptionHuddlePromptContext,
  compactExceptionHuddleDecisionText,
} from "../services/missions/exception-huddle-prompt-context.js";
import { compactDeadTargetCardText } from "../services/missions/dead-target-card-context.js";
import { truncateMissionOwnerContextText } from "../services/heartbeat-mission-owner-context.js";
import {
  compactWorkflowToolDefinition,
  compactWorkflowToolDescription,
  compactWorkflowToolInstructions,
} from "../services/heartbeat-workflow-tool-context.js";

const baseHuddle: ExceptionHuddleMetadata = {
  schemaVersion: "workflow.exception-huddle.v1",
  missionId: "mission-1",
  workflowRunId: "run-1",
  sourceStepId: "step-1",
  sourceIssueId: "issue-1",
  workProductLinks: ["artifact://evidence"],
  participants: {
    ownerAgentId: "owner-1",
    producerAgentId: "producer-1",
    validatorAgentId: "validator-1",
  },
  maxRounds: 2,
  currentRound: 1,
  timeoutAt: "2026-11-28T01:05:00.000Z",
  status: "open",
  decision: null,
  decidedByAgentId: null,
  decidedAt: null,
};

function decidedHuddle(guidance: string): ExceptionHuddleMetadata {
  return {
    ...baseHuddle,
    status: "decided",
    decision: {
      kind: "retry_with_guidance",
      rationale: "Small structured rationale",
      guidance,
      forcedByChair: false,
    },
    decidedByAgentId: "owner-1",
    decidedAt: "2026-11-28T01:03:30.000Z",
  };
}

describe("P0 hot-path compaction wiring", () => {
  it("passes small free-text inputs through unchanged", () => {
    expect(compactExceptionHuddleDecisionText("Use only cited claims")).toBe("Use only cited claims");
    expect(compactDeadTargetCardText("small error")).toBe("small error");
    expect(truncateMissionOwnerContextText("short title", 160)).toBe("short title");
    expect(compactWorkflowToolDescription("short description")).toBe("short description");
    expect(compactWorkflowToolInstructions("short instructions")).toBe("short instructions");
  });

  it("preserves workflow tool schemas and small definition fields", () => {
    const inputSchema = { type: "object", properties: { query: { type: "string" } } };
    const compacted = compactWorkflowToolDefinition({
      name: "search-docs",
      description: "short description",
      inputSchema,
      adapterType: "builtin",
      enabled: true,
      instructions: "short instructions",
    });

    expect(compacted.inputSchema).toBe(inputSchema);
    expect(compacted).toEqual({
      name: "search-docs",
      description: "short description",
      inputSchema,
      adapterType: "builtin",
      instructions: "short instructions",
    });
  });

  it("preserves huddle identifiers, exact small decision text, and control markers", () => {
    const guidance = "Use only cited claims";
    const result = buildExceptionHuddlePromptContext(decidedHuddle(guidance), { recipientRole: "producer" });

    expect(result.truncated).toBe(false);
    expect(result.markdown).toContain("- Mission ID: `mission-1`");
    expect(result.markdown).toContain("- Workflow run ID: `run-1`");
    expect(result.markdown).toContain("- Source issue ID: `issue-1`");
    expect(result.markdown).toContain("artifact://evidence");
    expect(result.markdown).toContain("`exception_huddle_decide`");
    expect(result.markdown).toContain(`- Guidance: ${JSON.stringify(guidance)}`);
  });

  it("measurably compacts oversized huddle decision text", () => {
    const input = "x".repeat(2_000);
    const compacted = compactExceptionHuddleDecisionText(input);

    expect(compacted).toHaveLength(1_200);
    expect(compacted).toContain("[truncated");
    expect(input.length - compacted.length).toBe(800);
  });

  it("uses compacted decision text inside the assembled huddle prompt", () => {
    const input = "x".repeat(2_000);
    const result = buildExceptionHuddlePromptContext(decidedHuddle(input), {
      recipientRole: "producer",
      maxChars: 5_000,
    });

    expect(result.truncated).toBe(false);
    expect(result.markdown).toContain("[truncated 831 chars]");
    expect(result.markdown).not.toContain(input);
  });

  it("measurably compacts repetitive dead-target card text", () => {
    const input = "repeat line\n".repeat(300);
    const compacted = compactDeadTargetCardText(input);

    expect(compacted).toBe("repeat line\n");
    expect(input.length - compacted.length).toBe(3_588);
  });

  it("measurably compacts oversized mission-owner titles", () => {
    const input = "x".repeat(300);
    const compacted = truncateMissionOwnerContextText(input, 160);

    expect(compacted).toHaveLength(160);
    expect(compacted).toContain("[truncated");
    expect(input.length - (compacted?.length ?? 0)).toBe(140);
  });

  it("measurably compacts oversized workflow tool descriptions", () => {
    const input = "x".repeat(500);
    const compacted = compactWorkflowToolDescription(input);

    expect(compacted).toHaveLength(320);
    expect(compacted.endsWith("...")).toBe(true);
    expect(input.length - compacted.length).toBe(180);
  });

  it("measurably compacts repetitive workflow tool instructions", () => {
    const input = "repeat line\n".repeat(400);
    const compacted = compactWorkflowToolInstructions(input);

    expect(compacted).toBe("repeat line\n");
    expect(input.length - (compacted?.length ?? 0)).toBe(4_788);
  });
});
