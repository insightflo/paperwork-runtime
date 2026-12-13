import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  evaluateContextBudgetPreflight,
  type ContextBudgetEstimate,
} from "../services/context-budget-preflight.js";
import { computePreflightSectionAllocation } from "../services/context-budget-section-allocation.js";

const tempDirs: string[] = [];

afterAll(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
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
  agent: {
    id: "agent-1",
    companyId: "company-1",
    name: "Agent One",
    role: "engineer",
  },
  runId: "run-1",
  cwd: process.cwd(),
};

describe("computePreflightSectionAllocation", () => {
  it("returns null for null, disabled, or zero-budget policies", () => {
    const estimate = makeEstimate();
    expect(computePreflightSectionAllocation(estimate, null)).toBeNull();
    expect(
      computePreflightSectionAllocation(estimate, {
        enabled: false,
        maxEstimatedChars: 400,
        maxEstimatedTokens: 100,
      }),
    ).toBeNull();
    expect(
      computePreflightSectionAllocation(estimate, {
        enabled: true,
        maxEstimatedChars: 0,
        maxEstimatedTokens: 0,
      }),
    ).toBeNull();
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
    expect(
      singleRequired?.sectionBudgets.sections.find((s) => s.name === "rendered_prompt"),
    ).toMatchObject({ allocatedTokens: 0, starvedBelowMin: false });
    expect(
      singleRequired?.sectionBudgets.sections.find((s) => s.name === "instructions"),
    ).toMatchObject({ allocatedTokens: 1, starvedBelowMin: false });

    const allZero = computePreflightSectionAllocation(
      makeEstimate({ renderedPromptChars: 0 }),
      { enabled: true, maxEstimatedChars: 0, maxEstimatedTokens: 10 },
    );
    expect(allZero?.topSection).toBeNull();
  });

  it("derives budget tokens, excludes overflowing optional sections, and breaks ties deterministically", () => {
    const estimate = makeEstimate({
      renderedPromptChars: 120,
      instructionsChars: 120,
      renderedBootstrapPromptChars: 80,
      sessionHandoffChars: 120,
      runtimeNoteChars: 40,
    });

    const charOnly = computePreflightSectionAllocation(estimate, {
      enabled: true,
      maxEstimatedChars: 400,
      maxEstimatedTokens: 0,
    });
    const tokenOnly = computePreflightSectionAllocation(estimate, {
      enabled: true,
      maxEstimatedChars: 0,
      maxEstimatedTokens: 80,
    });
    const dualLimit = computePreflightSectionAllocation(estimate, {
      enabled: true,
      maxEstimatedChars: 400,
      maxEstimatedTokens: 60,
    });

    expect(charOnly?.budgetTokens).toBe(100);
    expect(tokenOnly?.budgetTokens).toBe(80);
    expect(dualLimit?.budgetTokens).toBe(60);

    // 30 (rendered_prompt) + 30 (instructions) + 20 (bootstrap) = 80 fits; +40 handoff/note overflows
    expect(tokenOnly?.windowDecision.includedIds).toEqual([
      "rendered_prompt",
      "instructions",
      "bootstrap_prompt",
    ]);
    expect(tokenOnly?.windowDecision.excludedIds).toEqual(["session_handoff_and_runtime_note"]);
    expect(tokenOnly?.sectionBudgets.allocatedTotal).toBe(80);

    // Equal-token tie: rendered_prompt (30) vs instructions (30) with 0 optional -> rendered_prompt wins
    const tied = computePreflightSectionAllocation(
      makeEstimate({ renderedPromptChars: 120, instructionsChars: 120 }),
      { enabled: true, maxEstimatedChars: 0, maxEstimatedTokens: 100 },
    );
    expect(tied?.topSection).toEqual({ name: "rendered_prompt", tokens: 30 });
  });
});

describe("evaluateContextBudgetPreflight section allocation integration", () => {
  it("returns allocation: null when disabled and populates non-overflowing allocation under budget", async () => {
    const disabled = await evaluateContextBudgetPreflight({
      ...basePreflightInput,
      runtimeConfig: { heartbeat: { contextBudgetPreflight: { enabled: false, maxEstimatedTokens: 50 } } },
      adapterConfig: { promptTemplate: "Short prompt." },
      context: {},
      hasResumableSession: true,
    });
    expect(disabled.blocked).toBe(false);
    expect(disabled.allocation).toBeNull();

    const underBudget = await evaluateContextBudgetPreflight({
      ...basePreflightInput,
      runtimeConfig: { heartbeat: { contextBudgetPreflight: { maxEstimatedTokens: 500 } } },
      adapterConfig: { promptTemplate: "Short prompt." },
      context: {},
      hasResumableSession: true,
    });
    expect(underBudget.blocked).toBe(false);
    expect(underBudget.allocation).not.toBeNull();
    expect(underBudget.allocation?.windowDecision.overflowRequiredTokens).toBe(0);
  });

  it("enriches token-budget and char-budget block reasons with top section", async () => {
    const overTokens = await evaluateContextBudgetPreflight({
      ...basePreflightInput,
      runtimeConfig: { heartbeat: { contextBudgetPreflight: { maxEstimatedTokens: 20 } } },
      adapterConfig: { promptTemplate: "p".repeat(400) },
      context: {},
      hasResumableSession: true,
    });
    expect(overTokens.blocked).toBe(true);
    expect(overTokens.reason).toContain("tokens exceeds budget");
    expect(overTokens.reason).toContain("(top section: rendered_prompt=");
    expect(overTokens.allocation?.topSection?.name).toBe("rendered_prompt");

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-budget-alloc-"));
    tempDirs.push(dir);
    const instructionsFilePath = path.join(dir, "AGENTS.md");
    await fs.writeFile(instructionsFilePath, "I".repeat(600), "utf8");

    const overChars = await evaluateContextBudgetPreflight({
      ...basePreflightInput,
      cwd: dir,
      runtimeConfig: { heartbeat: { contextBudgetPreflight: { maxEstimatedChars: 100 } } },
      adapterConfig: { promptTemplate: "Go.", instructionsFilePath },
      context: {},
      hasResumableSession: true,
    });
    expect(overChars.blocked).toBe(true);
    expect(overChars.reason).toContain("chars exceeds budget");
    expect(overChars.reason).toContain("(top section: instructions=");
    expect(overChars.allocation?.topSection?.name).toBe("instructions");
  });
});
