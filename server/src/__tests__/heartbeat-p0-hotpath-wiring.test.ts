import { afterEach, describe, expect, it, vi } from "vitest";
import {
  compactRunResultTextForHotPath,
  RUN_RESULT_COMPACTION_MIN_CHARS,
  stringifyRunResultJson,
} from "../services/heartbeat-run-result-text.js";
import {
  compactWakeFreeText,
  enrichWakeContextSnapshot,
  WAKE_FREE_TEXT_MAX_CHARS,
} from "../services/heartbeat-wake-context.js";
import {
  compactWorkflowKnowledgeContent,
  resolveWorkflowStepKnowledgeContext,
  WORKFLOW_KNOWLEDGE_ENTRY_MAX_CHARS,
} from "../services/heartbeat-workflow-knowledge-context.js";
import { knowledgeService, type KnowledgeBase } from "../services/knowledge/base.js";
import { workflowService } from "../services/workflow/engine.js";

afterEach(() => vi.restoreAllMocks());

const kb = (id: string, companyId = "company"): KnowledgeBase => ({
  id,
  companyId,
  name: `KB ${id}`,
  type: "static",
  description: "",
  maxTokenBudget: 100,
  config: {},
  createdAt: new Date(),
  updatedAt: new Date(),
});

function mockKnowledgeRetrieval(content: string, error?: string) {
  vi.spyOn(workflowService, "getStepExecutionContractForIssue").mockResolvedValue({
    workflowRunId: "run",
    workflowId: "workflow",
    stepId: "research",
    stepName: "Research",
    knowledgeBaseIds: ["kb-1"],
  } as never);
  vi.spyOn(knowledgeService, "listAccessible").mockResolvedValue([kb("kb-1")]);
  vi.spyOn(knowledgeService, "retrieve").mockResolvedValue({
    content,
    tokenCount: Math.ceil(content.length / 4),
    source: "static",
    ...(error ? { error } : {}),
  });
  return {
    db: {} as never,
    companyId: "company",
    agentId: "agent",
    issueId: "issue",
    taskKey: null,
    issueTitle: null,
    issueDescription: null,
    note: null,
  };
}

describe("heartbeat P0 hot-path wiring", () => {
  it("passes small wake, knowledge, and run-result contracts through unchanged", async () => {
    const enriched = enrichWakeContextSnapshot({
      contextSnapshot: {
        issueId: "issue-1",
        taskKey: "task-1",
        note: "short operator note",
        prompt: "short prompt",
      },
      reason: "retry_failed_run",
      source: "automation",
      triggerDetail: "manual",
      payload: { issueId: "issue-1", commentId: "comment-1", missionId: "mission-1" },
    });

    expect(enriched.contextSnapshot).toMatchObject({
      issueId: "issue-1",
      taskKey: "task-1",
      note: "short operator note",
      prompt: "short prompt",
      commentId: "comment-1",
      wakeCommentId: "comment-1",
      missionId: "mission-1",
      wakeReason: "retry_failed_run",
      wakeTriggerDetail: "manual",
    });
    expect(enriched.taskKey).toBe("task-1");
    expect(enriched.issueIdFromPayload).toBe("issue-1");
    expect(enriched.commentIdFromPayload).toBe("comment-1");

    const smallKnowledge = "rules\n[ARTIFACT]: /tmp/evidence.json";
    const resolved = await resolveWorkflowStepKnowledgeContext(
      mockKnowledgeRetrieval(smallKnowledge, "small retrieval error"),
    );
    expect(resolved?.entries[0]?.content).toBe(smallKnowledge);
    expect(resolved?.entries[0]?.contentCompaction).toBeUndefined();
    expect(resolved?.entries[0]?.error).toBe("small retrieval error");
    expect(resolved?.entries[0]?.errorCompaction).toBeUndefined();

    const smallObject = {
      receiptId: "receipt-1",
      approvalId: "approval-1",
      marker: "[ARTIFACT]: /tmp/evidence.json",
    };
    expect(stringifyRunResultJson(smallObject)).toBe(JSON.stringify(smallObject));
    const smallText = [
      "approvalId: approval-1",
      "receiptId: receipt-1",
      "[ARTIFACT]: /tmp/evidence.json",
    ].join("\n");
    expect(stringifyRunResultJson(smallText)).toBe(smallText);
  });

  it("compacts oversized wake note and workflow knowledge with saved-char metrics", async () => {
    const repeatedLine = "KB rule: keep output scoped\n";
    const wakeNote = `${repeatedLine.repeat(450)}final unique instructions`;
    const wakeCompaction = compactWakeFreeText(wakeNote);

    expect(wakeCompaction).toMatchObject({
      compacted: true,
      originalChars: 12_625,
      compactedChars: 53,
      charsSaved: 12_572,
      duplicateLinesRemoved: 449,
      truncated: false,
    });

    const enriched = enrichWakeContextSnapshot({
      contextSnapshot: { note: wakeNote, prompt: "short prompt" },
      reason: null,
      source: "automation",
      triggerDetail: null,
      payload: null,
    });
    expect(enriched.contextSnapshot.note).toBe(wakeCompaction.text);
    expect(enriched.contextSnapshot.prompt).toBe("short prompt");

    const hardCappedWake = compactWakeFreeText(
      `${"x".repeat(WAKE_FREE_TEXT_MAX_CHARS)}tail`,
    );
    expect(hardCappedWake.truncated).toBe(true);
    expect(hardCappedWake.text.length).toBeLessThanOrEqual(WAKE_FREE_TEXT_MAX_CHARS);
    expect(hardCappedWake.text.endsWith("tail")).toBe(true);

    const knowledgeContent = `${repeatedLine.repeat(600)}final checklist: keep receipts`;
    const knowledgeCompaction = compactWorkflowKnowledgeContent(knowledgeContent);
    expect(knowledgeCompaction.compaction).toEqual({
      compacted: true,
      originalChars: 16_830,
      compactedChars: 58,
      charsSaved: 16_772,
      duplicateLinesRemoved: 599,
      truncated: false,
      omittedChars: 0,
    });

    const resolved = await resolveWorkflowStepKnowledgeContext(mockKnowledgeRetrieval(knowledgeContent));
    expect(resolved?.entries[0]?.content).toBe(knowledgeCompaction.text);
    expect(resolved?.entries[0]?.contentCompaction).toEqual(knowledgeCompaction.compaction);

    const hardCappedKnowledge = compactWorkflowKnowledgeContent(
      `${"x".repeat(WORKFLOW_KNOWLEDGE_ENTRY_MAX_CHARS)}tail`,
    );
    expect(hardCappedKnowledge.compaction.truncated).toBe(true);
    expect(hardCappedKnowledge.text.length).toBeLessThanOrEqual(WORKFLOW_KNOWLEDGE_ENTRY_MAX_CHARS);
    expect(hardCappedKnowledge.text.endsWith("tail")).toBe(true);
  });

  it("compacts oversized workflow knowledge retrieval errors with frame metrics", async () => {
    const frames = Array.from(
      { length: 100 },
      (_, index) => `    at loadNode${index} (/repo/node_modules/pkg/index.js:${index}:1)`,
    );
    const errorText = ["Error: retrieval failed", ...frames].join("\n");
    const resolved = await resolveWorkflowStepKnowledgeContext(mockKnowledgeRetrieval("rules", errorText));
    const entry = resolved?.entries[0];

    expect(entry?.error).toContain("Error: retrieval failed");
    expect(entry?.error).toContain("100 stack frames omitted");
    expect(entry?.errorCompaction).toMatchObject({
      compacted: true,
      originalChars: errorText.length,
      omittedFrames: 100,
      truncated: false,
    });
    expect(entry?.errorCompaction?.charsSaved).toBeGreaterThan(5_000);
  });

  it("compacts oversized run-result error text without losing machine markers", () => {
    const nodeModulesFrames = Array.from(
      { length: 400 },
      (_, index) => `    at loader${index} (/repo/node_modules/pkg/index.js:${index}:1)`,
    );
    const appFrames = Array.from(
      { length: 24 },
      (_, index) => `    at worker${index} (/repo/src/worker.ts:${index}:1)`,
    );
    const runText = [
      "Error: tool failed",
      ...nodeModulesFrames,
      ...appFrames,
      "approvalId: approval-1",
      "receiptId: receipt-1",
      "evidenceUri: paperclip://evidence/receipt-1",
      "[ARTIFACT]: /tmp/evidence.json",
    ].join("\n");

    expect(runText.length).toBeGreaterThan(RUN_RESULT_COMPACTION_MIN_CHARS);
    const compacted = compactRunResultTextForHotPath(runText);

    expect(compacted.compacted).toBe(true);
    expect(compacted.keptFrames).toBe(12);
    expect(compacted.omittedFrames).toBe(412);
    expect(compacted.truncated).toBe(false);
    expect(compacted.charsSaved).toBeGreaterThan(10_000);
    expect(compacted.text).toContain("Error: tool failed");
    expect(compacted.text).toContain("approvalId: approval-1");
    expect(compacted.text).toContain("receiptId: receipt-1");
    expect(compacted.text).toContain("evidenceUri: paperclip://evidence/receipt-1");
    expect(compacted.text).toContain("[ARTIFACT]: /tmp/evidence.json");
    expect(stringifyRunResultJson(runText)).toBe(compacted.text);
  });
});
