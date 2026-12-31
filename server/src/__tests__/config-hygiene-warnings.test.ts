import { describe, expect, it } from "vitest";
import {
  CONFIG_HYGIENE_WARNINGS_HEADER,
  LEGACY_CONFIG_HYGIENE_WARNINGS_HEADER,
  MAX_RECOMMENDED_SERIAL_LLM_DEPTH,
  collectAgentConfigHygieneWarnings,
  collectMissingRequiredSkillWarnings,
  collectWorkflowAuthoringWarnings,
  setConfigHygieneWarningsHeader,
} from "../services/config-hygiene-warnings.js";

function llmStep(id: string, dependencies: string[] = []) {
  return { id, name: id, agentId: "agent-1", dependencies };
}

function serialChain(n: number) {
  return Array.from({ length: n }, (_, i) => llmStep(`s${i + 1}`, i > 0 ? [`s${i}`] : []));
}

/** Independent agent QA gate — fixtures that assert a clean workflow carry one. */
function qaStep(id = "qa-gate") {
  return { id, name: id, type: "qa", dependencies: [] };
}

describe("collectWorkflowAuthoringWarnings", () => {
  it("returns [] for chains at or below the recommended depth", () => {
    expect(
      collectWorkflowAuthoringWarnings([...serialChain(MAX_RECOMMENDED_SERIAL_LLM_DEPTH), qaStep()]),
    ).toEqual([]);
  });

  it("returns [] for empty or non-step input", () => {
    expect(collectWorkflowAuthoringWarnings([])).toEqual([]);
    expect(collectWorkflowAuthoringWarnings([null, "x", 5])).toEqual([]);
  });

  it("warns when serial LLM depth exceeds the recommendation", () => {
    const warnings = collectWorkflowAuthoringWarnings([...serialChain(7), qaStep()]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      code: "workflow_serial_llm_depth_high",
      severity: "warn",
    });
    expect(warnings[0]!.message).toContain("7");
    expect(warnings[0]!.message).toContain(String(MAX_RECOMMENDED_SERIAL_LLM_DEPTH));
  });

  it("excludes toolName and if/complete steps from LLM depth", () => {
    const steps = [
      llmStep("s1"),
      { id: "t1", name: "t1", toolName: "http-request", dependencies: ["s1"] },
      { id: "if1", name: "if1", type: "if", dependencies: ["t1"] },
      llmStep("s2", ["if1"]),
      llmStep("s3", ["s2"]),
      { id: "done", name: "done", type: "complete", dependencies: ["s3"] },
      qaStep(),
    ];
    // LLM depth is 3 (s1 -> s2 -> s3); tool/if/complete add hops but no LLM depth.
    expect(collectWorkflowAuthoringWarnings(steps)).toEqual([]);
  });

  it("still counts LLM steps across interleaved non-LLM steps", () => {
    const steps = [
      llmStep("s1"),
      llmStep("s2", ["s1"]),
      llmStep("s3", ["s2"]),
      { id: "t1", name: "t1", toolName: "scrape", dependencies: ["s3"] },
      llmStep("s4", ["t1"]),
      llmStep("s5", ["s4"]),
      llmStep("s6", ["s5"]),
      qaStep(),
    ];
    // 6 LLM hops in one serial path — tool hop between them does not parallelize.
    const warnings = collectWorkflowAuthoringWarnings(steps);
    expect(warnings.map((w) => w.code)).toEqual(["workflow_serial_llm_depth_high"]);
  });

  it("terminates on cycles and conditionalDependencies back-edges", () => {
    const steps = [
      llmStep("a", ["b"]),
      llmStep("b", ["a"]),
      { id: "c", name: "c", agentId: "agent-1", dependencies: [], conditionalDependencies: [{ stepId: "b", when: "qa_request_changes", isBackEdge: true, maxIterations: 3 }] },
      { id: "d", name: "d", agentId: "agent-1", dependencies: ["c"], conditionalDependencies: [{ stepId: "d", when: "always", isBackEdge: true, maxIterations: 2 }] },
      qaStep(),
    ];
    const warnings = collectWorkflowAuthoringWarnings(steps);
    expect(Array.isArray(warnings)).toBe(true);
    expect(warnings.length).toBeLessThanOrEqual(1);
  });

  it("uses dependsOn edges too", () => {
    const steps = [
      { id: "s1", name: "s1", agentId: "a" },
      { id: "s2", name: "s2", agentId: "a", dependsOn: ["s1"] },
      { id: "s3", name: "s3", agentId: "a", dependsOn: ["s2"] },
      { id: "s4", name: "s4", agentId: "a", dependsOn: ["s3"] },
      { id: "s5", name: "s5", agentId: "a", dependsOn: ["s4"] },
      { id: "s6", name: "s6", agentId: "a", dependsOn: ["s5"] },
      qaStep(),
    ];
    expect(collectWorkflowAuthoringWarnings(steps).map((w) => w.code)).toEqual([
      "workflow_serial_llm_depth_high",
    ]);
  });
});

describe("workflow_missing_qa_step warning", () => {
  const producer = (id = "produce") => ({ id, name: id, agentId: "agent-1", dependencies: [] });

  it("warns when a definition has work steps but no QA step", () => {
    const warnings = collectWorkflowAuthoringWarnings([producer()]);
    expect(warnings.map((w) => w.code)).toEqual(["workflow_missing_qa_step"]);
    expect(warnings[0]).toMatchObject({ code: "workflow_missing_qa_step", severity: "warn" });
    expect(warnings[0]!.message).toMatch(/^[\x20-\x7e]+$/);
    expect(warnings[0]!.message).toContain("no QA step");
    expect(warnings[0]!.message).toContain("add");
  });

  it("does not warn when an agent QA step is present in each accepted form", () => {
    const qaForms = [
      { id: "qa", name: "qa", type: "qa", dependencies: [] },
      { id: "qa", name: "qa", type: "validation", dependencies: [] },
      { id: "qa", name: "qa", type: "validator", dependencies: [] },
      { id: "qa", name: "qa", qaType: "delivery", dependencies: [] },
      { id: "qa", name: "qa", qaType: "plan", dependencies: [] },
      { id: "qa", name: "qa", qaType: "custom-check", dependencies: [] },
    ];
    for (const qa of qaForms) {
      expect(collectWorkflowAuthoringWarnings([producer(), qa])).toEqual([]);
    }
  });

  it("does not warn when a mechanical QA tool step is present", () => {
    expect(collectWorkflowAuthoringWarnings([
      producer(),
      { id: "qa", name: "qa", toolName: "qa-review", qaType: "delivery", dependencies: [] },
    ])).toEqual([]);
  });

  it("warns when a step is merely named qa without a structural QA marker", () => {
    const warnings = collectWorkflowAuthoringWarnings([
      producer(),
      { id: "review", name: "qa", title: "qa", agentId: "agent-1", dependencies: [] },
    ]);
    expect(warnings.map((w) => w.code)).toEqual(["workflow_missing_qa_step"]);
  });

  it("returns no warning and does not throw for empty, non-array or malformed steps", () => {
    expect(collectWorkflowAuthoringWarnings([])).toEqual([]);
    expect(collectWorkflowAuthoringWarnings(null as unknown as unknown[])).toEqual([]);
    expect(collectWorkflowAuthoringWarnings({ steps: [] } as unknown as unknown[])).toEqual([]);
    expect(
      collectWorkflowAuthoringWarnings([{}, { id: "" }, { id: 3 }, null, "x", 5, []]),
    ).toEqual([]);
    // Control-only steps (if / complete / human_wait) are not work steps.
    expect(collectWorkflowAuthoringWarnings([
      { id: "branch", type: "if", dependencies: [] },
      { id: "hold", type: "human_wait", dependencies: [] },
      { id: "done", type: "complete", dependencies: [] },
    ])).toEqual([]);
  });

  it("returns both the serial-depth and missing-QA warnings for a deep chain without QA", () => {
    const warnings = collectWorkflowAuthoringWarnings(serialChain(7));
    expect(warnings.map((w) => w.code).sort()).toEqual([
      "workflow_missing_qa_step",
      "workflow_serial_llm_depth_high",
    ]);
    // The existing serial-depth warning keeps its code and text, em dash included.
    const serial = warnings.find((w) => w.code === "workflow_serial_llm_depth_high")!;
    expect(serial.message).toContain("7");
    expect(serial.message).toContain("\u2014");
  });

  it("escapes every non-ASCII code unit in the serialized warnings header", () => {
    const warnings = collectWorkflowAuthoringWarnings(serialChain(7));
    expect(warnings).toHaveLength(2);
    const headers: Record<string, string> = {};
    setConfigHygieneWarningsHeader(
      { setHeader: (name: string, value: string) => { headers[name] = value; } },
      warnings,
    );
    for (const name of [CONFIG_HYGIENE_WARNINGS_HEADER, LEGACY_CONFIG_HYGIENE_WARNINGS_HEADER]) {
      const raw = headers[name]!;
      expect(raw).toMatch(/^[\x20-\x7e]*$/);
      expect(JSON.parse(raw)).toEqual(warnings);
    }
  });
});

describe("collectAgentConfigHygieneWarnings", () => {
  it("warns on thinking 'max' for researcher and pm roles", () => {
    for (const role of ["researcher", "pm"]) {
      const warnings = collectAgentConfigHygieneWarnings({
        role,
        adapterType: "claude_local",
        adapterConfig: { thinking: "max" },
      });
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatchObject({ code: "agent_excessive_thinking", severity: "warn" });
      expect(warnings[0]!.message).toContain("low");
    }
  });

  it("warns on effort 'max' for non-ceo/qa roles", () => {
    const warnings = collectAgentConfigHygieneWarnings({
      role: "engineer",
      adapterType: "codex_local",
      adapterConfig: { effort: "max" },
    });
    expect(warnings.map((w) => w.code)).toEqual(["agent_excessive_thinking"]);
  });

  it("returns [] for thinking 'low'", () => {
    expect(
      collectAgentConfigHygieneWarnings({
        role: "researcher",
        adapterType: "claude_local",
        adapterConfig: { thinking: "low" },
      }),
    ).toEqual([]);
  });

  it("returns [] for thinking 'medium' on ceo and qa roles", () => {
    for (const role of ["ceo", "qa"]) {
      expect(
        collectAgentConfigHygieneWarnings({
          role,
          adapterType: "claude_local",
          adapterConfig: { thinking: "medium" },
        }),
      ).toEqual([]);
    }
  });

  it("does not warn on 'max' for ceo/qa roles", () => {
    for (const role of ["ceo", "qa"]) {
      expect(
        collectAgentConfigHygieneWarnings({
          role,
          adapterType: "claude_local",
          adapterConfig: { thinking: "max" },
        }),
      ).toEqual([]);
    }
  });

  it("warns when commandcode_local pm/researcher/general leaves effort unset", () => {
    for (const role of ["pm", "researcher", "general"]) {
      const warnings = collectAgentConfigHygieneWarnings({
        role,
        adapterType: "commandcode_local",
        adapterConfig: {},
      });
      expect(warnings.map((w) => w.code)).toEqual(["agent_unset_commandcode_effort"]);
      expect(warnings[0]!.message).toContain("low");
    }
  });

  it("returns [] for commandcode_local pm with effort 'low'", () => {
    expect(
      collectAgentConfigHygieneWarnings({
        role: "pm",
        adapterType: "commandcode_local",
        adapterConfig: { effort: "low" },
      }),
    ).toEqual([]);
  });

  it("does not warn on unset effort for engineering roles or other adapters", () => {
    expect(
      collectAgentConfigHygieneWarnings({
        role: "engineer",
        adapterType: "commandcode_local",
        adapterConfig: {},
      }),
    ).toEqual([]);
    expect(
      collectAgentConfigHygieneWarnings({
        role: "pm",
        adapterType: "claude_local",
        adapterConfig: {},
      }),
    ).toEqual([]);
  });

  it("handles missing fields safely", () => {
    expect(collectAgentConfigHygieneWarnings({})).toEqual([]);
    expect(collectAgentConfigHygieneWarnings({ role: null, adapterType: null, adapterConfig: null })).toEqual([]);
  });
});

describe("collectMissingRequiredSkillWarnings", () => {
  const attachedByAgentId = new Map<string, ReadonlySet<string>>([
    ["agent-1", new Set(["report-for-beginners", "company/edu-deck-solo"])],
  ]);

  it("warns when a required company skill is not attached to the step's agent", () => {
    const warnings = collectMissingRequiredSkillWarnings(
      [{ id: "draft", agentId: "agent-1", requiredCompanySkills: ["missing-skill"] }],
      attachedByAgentId,
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ code: "missing_required_company_skill", severity: "warn" });
    expect(warnings[0]!.message).toBe(
      "Step 'draft' requires company skill(s) [missing-skill] not attached to agent 'agent-1'.",
    );
    expect(warnings[0]!.message).toMatch(/^[\x20-\x7e]+$/);
  });

  it("passes when the required skill matches an attached key exactly", () => {
    expect(
      collectMissingRequiredSkillWarnings(
        [{ id: "draft", agentId: "agent-1", requiredCompanySkills: ["report-for-beginners"] }],
        attachedByAgentId,
      ),
    ).toEqual([]);
  });

  it("passes when the required slug matches the last segment of a canonical prefixed key", () => {
    expect(
      collectMissingRequiredSkillWarnings(
        [{ id: "deck", agentId: "agent-1", requiredCompanySkills: ["edu-deck-solo"] }],
        attachedByAgentId,
      ),
    ).toEqual([]);
  });

  it("skips steps without requiredCompanySkills or with an empty array", () => {
    expect(
      collectMissingRequiredSkillWarnings(
        [
          { id: "a", agentId: "agent-1" },
          { id: "b", agentId: "agent-1", requiredCompanySkills: [] },
          { id: "c", agentId: "agent-1", requiredCompanySkills: ["   "] },
          null,
          "x",
        ],
        attachedByAgentId,
      ),
    ).toEqual([]);
    expect(
      collectMissingRequiredSkillWarnings(null as unknown as unknown[], attachedByAgentId),
    ).toEqual([]);
  });

  it("skips steps without a non-empty string agentId", () => {
    expect(
      collectMissingRequiredSkillWarnings(
        [
          { id: "a", requiredCompanySkills: ["missing-skill"] },
          { id: "b", agentId: "   ", requiredCompanySkills: ["missing-skill"] },
          { id: "c", agentId: 42, requiredCompanySkills: ["missing-skill"] },
        ],
        attachedByAgentId,
      ),
    ).toEqual([]);
  });

  it("treats an unknown agent as an empty attachment set", () => {
    const warnings = collectMissingRequiredSkillWarnings(
      [{ id: "ghost", agentId: "agent-404", requiredCompanySkills: ["report-for-beginners"] }],
      attachedByAgentId,
    );
    expect(warnings.map((w) => w.code)).toEqual(["missing_required_company_skill"]);
    expect(warnings[0]!.message).toContain("agent 'agent-404'");
  });

  it("deduplicates required skill entries per step (case-insensitive)", () => {
    const warnings = collectMissingRequiredSkillWarnings(
      [{ id: "dupe", agentId: "agent-1", requiredCompanySkills: ["missing-skill", "missing-skill", "Missing-Skill"] }],
      attachedByAgentId,
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.message).toBe(
      "Step 'dupe' requires company skill(s) [missing-skill] not attached to agent 'agent-1'.",
    );
  });
});
