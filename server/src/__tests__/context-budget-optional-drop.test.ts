import { describe, expect, it } from "vitest";
import { buildPaperclipRuntimeBrief } from "@paperwork/adapter-utils";
import { evaluateContextBudgetPreflight } from "../services/context-budget-preflight.js";
import {
  buildVisionDelegationBrief,
  prepareHeartbeatAdapterExecution,
} from "../services/heartbeat-execution-prepare.js";

type PrepareInput = Parameters<typeof prepareHeartbeatAdapterExecution>[0];

const agent = {
  id: "agent-m4b",
  companyId: "company-m4b",
  name: "M4b Agent",
  adapterType: "claude_local",
  adapterConfig: {},
};

function makePrepareInput(overrides: Partial<PrepareInput> = {}): PrepareInput {
  return {
    adapterType: "claude_local",
    runId: "run-m4b",
    agent,
    runtime: { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
    config: {
      promptTemplate: "HEARTBEAT_MARKER {{agent.name}}",
      bootstrapPromptTemplate: "BOOTSTRAP_MARKER",
      visionCommand: "vision-bin",
      visionModel: "vision-model",
    },
    context: { taskKey: "task-m4b", issueId: "issue-m4b" },
    ...overrides,
  };
}

describe("prepareHeartbeatAdapterExecution optional section drops", () => {
  it("drops only the requested optional sections and preserves runtime plus heartbeat sections", async () => {
    const input = makePrepareInput({
      agentMemoryBrief: "MEMORY_MARKER {{context.issueId}}",
      excludedContextSectionIds: ["bootstrap_prompt", "agent_memory", "vision_delegation_brief"],
    });
    const prepared = await prepareHeartbeatAdapterExecution(input);
    const runtimeBrief = buildPaperclipRuntimeBrief(input.context);

    expect(runtimeBrief).toContain("Paperwork runtime brief:");
    expect(prepared.prompt).not.toContain("BOOTSTRAP_MARKER");
    expect(prepared.prompt).not.toContain("MEMORY_MARKER");
    expect(prepared.prompt).not.toContain("Paperwork vision delegation");
    expect(prepared.prompt).not.toContain("vision-bin");
    expect(prepared.prompt).toContain(runtimeBrief);
    expect(prepared.prompt).toContain("HEARTBEAT_MARKER M4b Agent");
    expect(prepared.promptMetrics?.bootstrapPromptChars).toBe(0);
    expect(prepared.promptMetrics?.visionDelegationPromptChars).toBeUndefined();
    expect(prepared.promptMetrics?.sessionHandoffChars).toBe(runtimeBrief.length);
    expect(prepared.promptMetrics?.heartbeatPromptChars).toBe("HEARTBEAT_MARKER M4b Agent".length);
  });

  it("never drops the runtime brief when its protected control-plane id is passed", async () => {
    const input = makePrepareInput({
      excludedContextSectionIds: ["session_handoff_and_runtime_note", "unknown_optional_section"],
    });
    const prepared = await prepareHeartbeatAdapterExecution(input);
    const runtimeBrief = buildPaperclipRuntimeBrief(input.context);

    expect(runtimeBrief.length).toBeGreaterThan(0);
    expect(prepared.prompt).toContain(runtimeBrief);
    expect(prepared.prompt).toContain("HEARTBEAT_MARKER M4b Agent");
    expect(prepared.promptMetrics?.sessionHandoffChars).toBe(runtimeBrief.length);
  });

  it("matches the legacy prompt byte-for-byte when exclusions are omitted or empty", async () => {
    const memory = "## Agent Operational Memory\n- [rule] literal: keep {{context.issueId}} verbatim";
    const withoutExclusions = await prepareHeartbeatAdapterExecution(makePrepareInput({ agentMemoryBrief: memory }));
    const withEmptyExclusions = await prepareHeartbeatAdapterExecution(
      makePrepareInput({ agentMemoryBrief: memory, excludedContextSectionIds: [] }),
    );

    expect(withEmptyExclusions.prompt).toBe(withoutExclusions.prompt);
    expect(withoutExclusions.prompt).toContain(memory);
    expect(withoutExclusions.prompt).toContain("keep {{context.issueId}} verbatim");
    expect(withoutExclusions.prompt).toContain("BOOTSTRAP_MARKER");
    expect(withoutExclusions.prompt).toContain("Paperwork vision delegation");
    expect(withoutExclusions.promptMetrics?.bootstrapPromptChars).toBe("BOOTSTRAP_MARKER".length);
    expect(withoutExclusions.promptMetrics?.visionDelegationPromptChars).toBeGreaterThan(0);
  });

  it("consumes preflight excludedSectionIds end-to-end and fits the token budget", async () => {
    const context = { taskKey: "task-m4b-budget", issueId: "issue-m4b-budget" };
    const adapterConfig = {
      promptTemplate: "Go.",
      bootstrapPromptTemplate: `BOOTSTRAP-${"b".repeat(70)}`,
    };
    const agentMemoryBrief = `MEMORY-${"m".repeat(153)}`;
    const visionBrief = buildVisionDelegationBrief({});
    const preflight = await evaluateContextBudgetPreflight({
      runtimeConfig: { heartbeat: { contextBudgetPreflight: { maxEstimatedTokens: 90 } } },
      adapterType: "claude_local",
      adapterConfig,
      agent: { id: agent.id, companyId: agent.companyId, name: agent.name },
      runId: "run-m4b-budget",
      context,
      hasResumableSession: false,
      cwd: process.cwd(),
      agentMemoryBrief,
      visionBrief,
    });

    expect(preflight.blocked).toBe(false);
    expect(preflight.reason).toBeNull();
    expect(preflight.excludedSectionIds).toEqual(["bootstrap_prompt", "agent_memory", "vision_delegation_brief"]);

    const prepared = await prepareHeartbeatAdapterExecution(makePrepareInput({
      runId: "run-m4b-budget",
      config: adapterConfig,
      context,
      agentMemoryBrief,
      excludedContextSectionIds: preflight.excludedSectionIds,
    }));
    const runtimeBrief = buildPaperclipRuntimeBrief(context);

    expect(prepared.prompt).not.toContain("BOOTSTRAP-");
    expect(prepared.prompt).not.toContain("MEMORY-");
    expect(prepared.prompt).not.toContain("Paperwork vision delegation");
    expect(prepared.prompt).toContain(runtimeBrief);
    expect(prepared.prompt).toContain("Go.");
    expect(Math.ceil(prepared.prompt.length / 4)).toBeLessThanOrEqual(90);
    expect(prepared.promptMetrics?.bootstrapPromptChars).toBe(0);
    expect(prepared.promptMetrics?.visionDelegationPromptChars).toBeUndefined();
  });
});
