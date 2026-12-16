import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { evaluateContextBudgetPreflight, parseContextBudgetPreflightPolicy, type ContextBudgetEstimate } from "../services/context-budget-preflight.js";
import { computePreflightSectionAllocation } from "../services/context-budget-section-allocation.js";

const tempDirs: string[] = [];

afterAll(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

function makeEstimate(overrides: Partial<ContextBudgetEstimate> = {}): ContextBudgetEstimate {
  return {
    promptTemplateChars: 40,
    bootstrapPromptChars: 0,
    renderedPromptChars: 40,
    renderedBootstrapPromptChars: 0,
    instructionsChars: 0,
    sessionHandoffChars: 0,
    runtimeNoteChars: 0,
    estimatedChars: 40,
    estimatedTokens: 10,
    ...overrides,
  };
}

const basePreflightInput = {
  adapterType: "codex_local",
  agent: { id: "agent-1", companyId: "company-1", name: "Agent One", role: "engineer" },
  runId: "run-1",
  cwd: process.cwd(),
};

type PreflightInput = Parameters<typeof evaluateContextBudgetPreflight>[0];
function runPreflight(input: Pick<PreflightInput, "runtimeConfig" | "adapterConfig"> & Partial<PreflightInput>) {
  return evaluateContextBudgetPreflight({
    ...basePreflightInput,
    context: {},
    hasResumableSession: true,
    ...input,
  });
}

describe("computePreflightSectionAllocation", () => {
  it("returns null for null, disabled, or zero-budget policies", () => {
    const estimate = makeEstimate();
    expect(computePreflightSectionAllocation(estimate, null)).toBeNull();
    expect(computePreflightSectionAllocation(estimate, { enabled: false, maxEstimatedChars: 400, maxEstimatedTokens: 100 })).toBeNull();
    expect(computePreflightSectionAllocation(estimate, { enabled: true, maxEstimatedChars: 0, maxEstimatedTokens: 0 })).toBeNull();
    expect(computePreflightSectionAllocation(estimate, { enabled: true, maxEstimatedChars: 400, maxEstimatedTokens: 100, reserveOutputTokens: 100 })).toBeNull();
  });

  it("handles tiny budget (1 token) without throwing and avoids phantom minTokens on empty sections", () => {
    const bothRequired = makeEstimate({ renderedPromptChars: 20, instructionsChars: 20 });
    for (const policy of [
      { enabled: true, maxEstimatedChars: 0, maxEstimatedTokens: 1 },
      { enabled: true, maxEstimatedChars: 1, maxEstimatedTokens: 0 },
      { enabled: true, maxEstimatedChars: 4, maxEstimatedTokens: 0 },
    ]) {
      const allocation = computePreflightSectionAllocation(bothRequired, policy);
      expect(allocation).not.toBeNull();
      expect(allocation?.budgetTokens).toBe(1);
      expect(allocation?.sectionBudgets.totalBudget).toBe(1);
      expect(allocation?.sectionBudgets.allocatedTotal).toBe(1);
      const rendered = allocation?.sectionBudgets.sections.find((s) => s.name === "rendered_prompt");
      const instructions = allocation?.sectionBudgets.sections.find((s) => s.name === "instructions");
      expect(rendered).toMatchObject({ allocatedTokens: 1, starvedBelowMin: false });
      expect(instructions).toMatchObject({ allocatedTokens: 0, starvedBelowMin: true });
      expect(allocation?.windowDecision.overflowRequiredTokens).toBeGreaterThan(0);
    }

    const emptyPrompt = makeEstimate({ renderedPromptChars: 0, instructionsChars: 8 });
    const singleRequired = computePreflightSectionAllocation(emptyPrompt, {
      enabled: true,
      maxEstimatedChars: 0,
      maxEstimatedTokens: 1,
    });
    expect(singleRequired?.sectionBudgets.sections.find((s) => s.name === "rendered_prompt")).toMatchObject({ allocatedTokens: 0, starvedBelowMin: false });
    expect(singleRequired?.sectionBudgets.sections.find((s) => s.name === "instructions")).toMatchObject({ allocatedTokens: 1, starvedBelowMin: false });

    const allZero = computePreflightSectionAllocation(
      makeEstimate({ renderedPromptChars: 0 }),
      { enabled: true, maxEstimatedChars: 0, maxEstimatedTokens: 10 },
    );
    expect(allZero?.topSection).toBeNull();
  });

  it("derives budget tokens, drops optional sections, protects runtime brief, and breaks ties deterministically", () => {
    const estimate = makeEstimate({
      renderedPromptChars: 80,
      instructionsChars: 80,
      bootstrapPromptChars: 8,
      renderedBootstrapPromptChars: 80,
      agentMemoryChars: 80,
      visionBriefChars: 80,
      sessionHandoffChars: 80,
      runtimeNoteChars: 40,
    });

    const charOnly = computePreflightSectionAllocation(estimate, { enabled: true, maxEstimatedChars: 400, maxEstimatedTokens: 0 });
    const tokenOnly = computePreflightSectionAllocation(estimate, { enabled: true, maxEstimatedChars: 0, maxEstimatedTokens: 80 });
    const dualLimit = computePreflightSectionAllocation(estimate, { enabled: true, maxEstimatedChars: 400, maxEstimatedTokens: 60 });

    expect(charOnly?.budgetTokens).toBe(100);
    expect(tokenOnly?.budgetTokens).toBe(80);
    expect(dualLimit?.budgetTokens).toBe(60);

    // Required sections use 70/80 tokens; all 20-token optional sections overflow and are dropped.
    expect(tokenOnly?.windowDecision.includedIds).toEqual([
      "rendered_prompt",
      "instructions",
      "session_handoff_and_runtime_note",
    ]);
    expect(tokenOnly?.windowDecision.excludedIds).toEqual([
      "bootstrap_prompt",
      "agent_memory",
      "vision_delegation_brief",
    ]);
    expect(tokenOnly?.windowDecision.excludedIds).not.toContain("session_handoff_and_runtime_note");
    expect(tokenOnly?.windowDecision.overflowRequiredTokens).toBe(0);
    expect(tokenOnly?.sectionChars.session_handoff_and_runtime_note).toBe(120);
    expect(tokenOnly?.sectionBudgets.allocatedTotal).toBe(80);

    // Equal-token tie: rendered_prompt (30) vs instructions (30) with 0 optional -> rendered_prompt wins
    const tied = computePreflightSectionAllocation(
      makeEstimate({ renderedPromptChars: 120, instructionsChars: 120 }),
      { enabled: true, maxEstimatedChars: 0, maxEstimatedTokens: 100 },
    );
    expect(tied?.topSection).toEqual({ name: "rendered_prompt", tokens: 30 });
  });

  it("reserveOutputTokens shrinks only token-derived input budget, never char-derived budget", () => {
    const estimate = makeEstimate({
      renderedPromptChars: 120,
      instructionsChars: 80,
      renderedBootstrapPromptChars: 80,
      sessionHandoffChars: 40,
    });
    const fullPolicy = parseContextBudgetPreflightPolicy({ heartbeat: { contextBudgetPreflight: { maxEstimatedTokens: 80 } } });
    const reservedPolicy = parseContextBudgetPreflightPolicy({ heartbeat: { contextBudgetPreflight: { maxEstimatedTokens: 80, reserveOutputTokens: 20 } } });
    const fullInput = computePreflightSectionAllocation(estimate, fullPolicy);
    const reserved = computePreflightSectionAllocation(estimate, reservedPolicy);
    const charOnlyReserved = computePreflightSectionAllocation(estimate, {
      enabled: true,
      maxEstimatedChars: 280,
      maxEstimatedTokens: 0,
      reserveOutputTokens: 30,
    });

    expect(fullPolicy?.reserveOutputTokens).toBe(0);
    expect(reservedPolicy?.reserveOutputTokens).toBe(20);
    expect(fullInput?.windowDecision.availableInputTokens).toBe(80);
    expect(fullInput?.windowDecision.includedIds).toContain("bootstrap_prompt");
    expect(reserved?.windowDecision.availableInputTokens).toBe(60);
    expect(reserved?.windowDecision.excludedIds).toContain("bootstrap_prompt");
    expect(charOnlyReserved?.budgetTokens).toBe(70);
    expect(charOnlyReserved?.windowDecision.availableInputTokens).toBe(70);
  });
});

describe("evaluateContextBudgetPreflight section allocation integration", () => {
  it("returns allocation: null when disabled and populates non-overflowing allocation under budget", async () => {
    const disabled = await runPreflight({
      runtimeConfig: { heartbeat: { contextBudgetPreflight: { enabled: false, maxEstimatedTokens: 50 } } },
      adapterConfig: { promptTemplate: "Short prompt." },
    });
    expect(disabled.blocked).toBe(false);
    expect(disabled.allocation).toBeNull();

    const underBudget = await runPreflight({
      runtimeConfig: { heartbeat: { contextBudgetPreflight: { maxEstimatedTokens: 500 } } },
      adapterConfig: { promptTemplate: "Short prompt." },
    });
    expect(underBudget.blocked).toBe(false);
    expect(underBudget.allocation).not.toBeNull();
    expect(underBudget.allocation?.windowDecision.overflowRequiredTokens).toBe(0);
    expect(underBudget.excludedSectionIds).toEqual([]);
  });

  it("returns no excluded ids when exact under-budget usage only overflows per-section rounding", async () => {
    const result = await runPreflight({
      runtimeConfig: { heartbeat: { contextBudgetPreflight: { maxEstimatedTokens: 68 } } },
      adapterConfig: { promptTemplate: "p", bootstrapPromptTemplate: "b" },
      hasResumableSession: false,
      agentMemoryBrief: "m",
      visionBrief: "v",
    });

    expect(result.estimate.estimatedTokens).toBe(68);
    expect(result.allocation?.windowDecision.excludedIds).toContain("vision_delegation_brief");
    expect(result.blocked).toBe(false);
    expect(result.excludedSectionIds).toEqual([]);
  });

  it("drops optional sections to bring an over-budget run back under budget", async () => {
    const result = await runPreflight({
      runtimeConfig: { heartbeat: { contextBudgetPreflight: { maxEstimatedTokens: 80 } } },
      adapterConfig: { promptTemplate: "Go.", bootstrapPromptTemplate: "b".repeat(80) },
      hasResumableSession: false,
      agentMemoryBrief: "m".repeat(160),
      visionBrief: "v".repeat(120),
    });

    expect(result.blocked).toBe(false);
    expect(result.reason).toBeNull();
    expect(result.excludedSectionIds).toEqual(["bootstrap_prompt", "agent_memory", "vision_delegation_brief"]);
    expect(result.excludedSectionIds).not.toContain("session_handoff_and_runtime_note");
    expect(result.estimate.agentMemoryChars).toBe(160);
    expect(result.estimate.visionBriefChars).toBe(120);
    expect(result.estimate.estimatedTokens).toBeGreaterThan(80);
  });

  it("does not subtract reserveOutputTokens twice when token and char budgets coincide", async () => {
    const result = await runPreflight({
      runtimeConfig: { heartbeat: { contextBudgetPreflight: { maxEstimatedTokens: 100, reserveOutputTokens: 30, maxEstimatedChars: 280 } } },
      adapterConfig: { promptTemplate: "p" },
      agentMemoryBrief: "m".repeat(80),
    });

    expect(result.estimate.estimatedChars).toBeGreaterThan(280);
    expect(result.blocked).toBe(false);
    expect(result.excludedSectionIds).toContain("agent_memory");
    expect(result.allocation?.windowDecision.availableInputTokens).toBe(70);
  });

  it("separates required-overflow blocking from separator-accurate optional drops", async () => {
    const adapterConfig = { promptTemplate: "Go.", bootstrapPromptTemplate: "b".repeat(80) };
    const input = {
      adapterConfig,
      hasResumableSession: false,
      agentMemoryBrief: "m".repeat(160),
      visionBrief: "v".repeat(120),
    };
    const blocked = await runPreflight({
      ...input,
      runtimeConfig: { heartbeat: { contextBudgetPreflight: { maxEstimatedChars: 262 } } },
    });
    const passing = await runPreflight({
      ...input,
      runtimeConfig: { heartbeat: { contextBudgetPreflight: { maxEstimatedChars: 265 } } },
    });

    expect(blocked.blocked).toBe(true);
    expect(blocked.reason).toContain("chars exceeds budget");
    expect(blocked.allocation?.windowDecision.overflowRequiredTokens).toBe(0);
    expect(passing.blocked).toBe(false);
    expect(passing.excludedSectionIds).toEqual(["bootstrap_prompt", "agent_memory", "vision_delegation_brief"]);
  });

  it("drops optional sections in reverse priority when separator rounding exceeds budget without allocator exclusions", async () => {
    const result = await runPreflight({
      runtimeConfig: { heartbeat: { contextBudgetPreflight: { maxEstimatedChars: 273 } } },
      adapterConfig: { promptTemplate: "p", bootstrapPromptTemplate: "b" },
      hasResumableSession: false,
      agentMemoryBrief: "mm",
      visionBrief: "vvvv",
    });

    expect(result.estimate.estimatedChars).toBe(274);
    expect(result.allocation?.windowDecision.excludedIds).toEqual([]);
    expect(result.blocked).toBe(false);
    expect(result.excludedSectionIds).toEqual(["vision_delegation_brief"]);
  });

  it("enriches token-budget and char-budget block reasons with top section", async () => {
    const overTokens = await runPreflight({
      runtimeConfig: { heartbeat: { contextBudgetPreflight: { maxEstimatedTokens: 20 } } },
      adapterConfig: { promptTemplate: "p".repeat(400) },
    });
    expect(overTokens.blocked).toBe(true);
    expect(overTokens.reason).toContain("tokens exceeds budget");
    expect(overTokens.reason).toContain("(top section: rendered_prompt=");
    expect(overTokens.allocation?.topSection?.name).toBe("rendered_prompt");

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-budget-alloc-"));
    tempDirs.push(dir);
    const instructionsFilePath = path.join(dir, "AGENTS.md");
    await fs.writeFile(instructionsFilePath, "I".repeat(600), "utf8");

    const overChars = await runPreflight({
      cwd: dir,
      runtimeConfig: { heartbeat: { contextBudgetPreflight: { maxEstimatedChars: 100 } } },
      adapterConfig: { promptTemplate: "Go.", instructionsFilePath },
    });
    expect(overChars.blocked).toBe(true);
    expect(overChars.reason).toContain("chars exceeds budget");
    expect(overChars.reason).toContain("(top section: instructions=");
    expect(overChars.allocation?.topSection?.name).toBe("instructions");
  });
});
