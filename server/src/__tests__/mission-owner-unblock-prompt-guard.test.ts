import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { missionOwnerDecisionSubmitSchema } from "@paperwork/shared";
import { describe, expect, it } from "vitest";
import {
  buildMainExecutorBrief,
  buildMissionOwnerUnblockDescription,
} from "../services/missions/mission-owner-unblock-description.js";
import {
  buildMainExecutorOversightDescription,
  MISSION_OWNER_HUMAN_INPUT_INSTRUCTIONS,
} from "../services/missions/oversight-human-input-instructions.js";
import {
  buildStructuredCardDefinition,
  MISSION_OWNER_HUMAN_INPUT_CARD_MAPPING_FAILED,
} from "../services/missions/human-card-options-contract.js";

const ACTIVE_REWORK_GUARD = "Never submit `request_input` or `escalate` while another workflow/rework step in this mission is actively `running`";
const CONCRETE_REASON_GUARD = "always include a concrete `reason` and `nextAction` (blank requests are rejected)";

function repoFile(relative: string): string {
  return fileURLToPath(new URL(`../../../${relative}`, import.meta.url));
}

const CARD_ACTION_ID_PAIRS = [
  ["revise_input_retry", "retry-revised-input"], ["replan_mission", "replan-mission"], ["approve_owner_step", "approve"],
  ["reassign_owner", "reassign-owner"], ["cancel_mission", "cancel-mission"], ["hold_decision", "hold"],
  ["reject_request", "reject"], ["resume_run", "resume-this-run"], ["restart_from_start", "restart-workflow-from-start"],
] as const;

function expectClosedCardActionContract(target: string): void {
  for (const [action, optionId] of CARD_ACTION_ID_PAIRS) {
    expect(target).toContain(action);
    expect(target).toContain(optionId);
  }
  expect(target).toContain("distinct allowed `action`");
  expect(target).toContain("exact fixed `id` or omit `id` so the server derives it");
  expect(target).toContain("`recommendedOptionId` must be the chosen option's fixed `id`");
  expect(target).toContain("404");
  expect(target).toContain("410");
  expect(target).toContain("invalid_url");
}

describe("mission owner unblock prompt guard", () => {
  it("includes active-rework and concrete-reason guard text in the same bullet", () => {
    const description = buildMissionOwnerUnblockDescription(
      { id: "mission-1", title: "Mission" },
      {
        id: "source-1",
        identifier: "SRC-1",
        title: "Source",
        status: "blocked",
        assigneeAgentId: "agent-1",
      },
    );

    const guardLine = description
      .split("\n")
      .find((line) => line.startsWith("- Never submit `request_input`"));

    expect(guardLine).toBeDefined();
    expect(guardLine).toContain(ACTIVE_REWORK_GUARD);
    expect(guardLine).toContain("let active rework or Exception Huddle finish first");
    expect(guardLine).toContain(CONCRETE_REASON_GUARD);
  });

  it.each(["en", "ko"] as const)(
    "enforces Alternatives-First options, recommendation, and exhaustion evidence in unblock descriptions (%s)",
    (language) => {
      const brief = buildMainExecutorBrief({
        missionGoal: "Ship report",
        currentSituation: "Source issue SRC-1 is blocked.",
      });
      const description = buildMissionOwnerUnblockDescription(
        { id: "mission-1", title: "Mission" },
        {
          id: "source-1",
          identifier: "SRC-1",
          title: "Source",
          status: "blocked",
          assigneeAgentId: "agent-1",
        },
        { language },
      );

      for (const target of [brief, description]) {
        expectClosedCardActionContract(target);
        expect(target).toContain("Alternatives-First");
        expect(target).toContain("structuredOptions");
        expect(target).toContain("recommendedOptionId");
        expect(target).toContain("recommendationReason");
        expect(target).toContain("outcomeSummary");
        expect(target).toContain("exact search queries/results");
        expect(target).toContain("never silently rewrite user-specified targets");
        expect(target).toContain("확인해 주세요");
        expect(target).toContain("올바른 값을 주세요");
      }

      const schemaLine = description
        .split("\n")
        .find((line) => line.startsWith("Body schema:"));
      expect(schemaLine).toBeDefined();
      expect(schemaLine).toContain("structuredOptions?");
      expect(schemaLine).toContain("recommendedOptionId?");
      expect(schemaLine).toContain("recommendationReason?");

      expect(description).toContain(
        language === "ko"
          ? "대안 우선(Alternatives-First) 제출 계약"
          : "Alternatives-First submission contract",
      );
    },
  );

  it("enforces Alternatives-First options and recommendation in oversight human-input instructions", () => {
    const built = buildMainExecutorOversightDescription({
      missionTitle: "Alpha Research",
      workflowName: "Deep Dive",
    });

    for (const target of [MISSION_OWNER_HUMAN_INPUT_INSTRUCTIONS, built]) {
      expectClosedCardActionContract(target);
      expect(target).toContain("4-Step Alternatives-First Principle");
      expect(target).toContain("structuredOptions");
      expect(target).toContain("recommendedOptionId");
      expect(target).toContain("recommendationReason");
      expect(target).toContain("label, action, outcomeSummary");
      expect(target).toContain("exact search queries/results");
      expect(target).toContain("why each path is impossible");
      expect(target).toContain("never silently rewrite user-specified targets");
      expect(target).toContain("never submit bare generic escalations");
      expect(target).toContain("확인해 주세요");
      expect(target).toContain("올바른 값을 주세요");
    }
  });

  it("enforces Alternatives-First in runtime skill docs and bans immediate bare escalation advice", async () => {
    const [skill, apiReference] = await Promise.all([
      readFile(repoFile("skills/paperclip/SKILL.md"), "utf8"),
      readFile(repoFile("skills/paperclip/references/api-reference.md"), "utf8"),
    ]);

    for (const doc of [skill, apiReference]) {
      expectClosedCardActionContract(doc);
      expect(doc).toContain("Alternatives-First");
      expect(doc).toContain("structuredOptions");
      expect(doc).toContain("recommendedOptionId");
      expect(doc).toContain("recommendationReason");
      expect(doc).toContain("what was searched and why each path is impossible");
      expect(doc).toContain("Never silently rewrite user-specified targets");
      expect(doc).toContain("POST /api/issues/{id}/owner-recovery/decision");
      expect(doc).not.toMatch(/escalate immediately/i);
    }

    expect(skill).not.toContain(
      "**Escalate** through `chainOfCommand` when stuck: comment the blocker",
    );
    expect(apiReference).toContain("`reason`, `nextAction`, `evidence`");
  });

  it("passes the documented closed-card payload through schema and fail-closed card builder", () => {
    const payload = {
      decision: "escalate" as const,
      reason: "https://github.com/mvanhorn/la returned HTTP 404 repository not found during collection.",
      nextAction: "Choose a recovery path for the dead source repository.",
      evidence: "GET https://github.com/mvanhorn/la -> HTTP 404 repository not found",
      recommendedOptionId: "retry-revised-input",
      recommendationReason: "The dead target cannot resume; corrected input is the least invasive recovery.",
      structuredOptions: [
        {
          id: "retry-revised-input", label: "Correct the mvanhorn/la repository URL and retry", action: "revise_input_retry",
          outcomeSummary: "Requests the corrected target URL, then retries collection from the source step.", recommended: true,
        },
        {
          id: "replan-mission", label: "Replan around an alternative source", action: "replan_mission",
          outcomeSummary: "Replaces the dead repository with an approved alternative source and revises the mission plan.",
        },
        {
          id: "cancel-mission", label: "Cancel the mission", action: "cancel_mission",
          outcomeSummary: "Stops recovery work and closes the mission without further retries.",
        },
      ],
    };

    expect(missionOwnerDecisionSubmitSchema.safeParse(payload).success).toBe(true);
    const built = buildStructuredCardDefinition(payload.structuredOptions, {
      failureContext: `${payload.reason}\n${payload.evidence}`,
    });
    expect(built.definition.options.map((option) => option.id)).toEqual([
      "retry-revised-input",
      "replan-mission",
      "cancel-mission",
    ]);
    expect(built.definition.options.find((option) => option.id === payload.recommendedOptionId)?.recommended).toBe(true);

    const mismatchedId = structuredClone(payload);
    mismatchedId.structuredOptions[0]!.id = "opt-1";
    expect(missionOwnerDecisionSubmitSchema.safeParse(mismatchedId).success).toBe(true);
    expect(() => buildStructuredCardDefinition(mismatchedId.structuredOptions, { failureContext: payload.reason })).toThrowError(
      expect.objectContaining({ status: 422, details: { code: MISSION_OWNER_HUMAN_INPUT_CARD_MAPPING_FAILED } }),
    );

    const customAction = structuredClone(payload);
    customAction.structuredOptions[0]!.action = "use_candidate_repo";
    customAction.structuredOptions[0]!.id = "opt-1";
    expect(missionOwnerDecisionSubmitSchema.safeParse(customAction).success).toBe(true);
    expect(() => buildStructuredCardDefinition(customAction.structuredOptions, { failureContext: payload.reason })).toThrowError(
      expect.objectContaining({ status: 422, details: { code: MISSION_OWNER_HUMAN_INPUT_CARD_MAPPING_FAILED } }),
    );
  });
});
