import { describe, expect, it } from "vitest";
import {
  buildMissionSupervisionDedupMarker,
  buildMissionSupervisionMarkers,
  extractFindingCode,
  normalizeMissionSupervisionFinding,
  SAFE_SUPPRESSIBLE_FINDING_CODES,
} from "../services/missions/mission-finding-suppressions.js";

const missionId = "11111111-1111-4111-8111-111111111111";
const issueA = "22222222-2222-4222-8222-222222222222";
const issueB = "33333333-3333-4333-8333-333333333333";
const runA = "44444444-4444-4444-8444-444444444444";

function countPostedComments(markers: string[]): number {
  let oversightBodies = "";
  let posted = 0;
  for (const marker of markers) {
    if (oversightBodies.includes(marker)) continue;
    posted += 1;
    oversightBodies += `<!-- ${marker} -->\n`;
  }
  return posted;
}

describe("mission supervision comment dedup", () => {
  it("produces one marker for findings differing only in volatile counters, durations, timestamps, or hour", () => {
    const firstSweep = [
      `owner_action_grace_default_retry: ${issueA} age=5min — auto-defaulting retry_source_issue`,
      `owner_action_grace_default_dead_target: ${issueA} source=${issueB} is not actionable (terminal status=done, prior not_applied=1) — auto-default switched retry_source_issue to escalate`,
      `stale_execution_unit: source=native_workflow_run id=${runA} status=running stale_since=2026-12-21T10:00:00.000Z`,
    ];
    const nextHourSweep = [
      `owner_action_grace_default_retry: ${issueA} age=10min — auto-defaulting retry_source_issue`,
      `owner_action_grace_default_dead_target: ${issueA} source=${issueB} is not actionable (terminal status=done, prior not_applied=2) — auto-default switched retry_source_issue to escalate`,
      `stale_execution_unit: source=native_workflow_run id=${runA} status=running stale_since=2026-12-21T11:00:00.000Z`,
    ];

    const firstMarker = buildMissionSupervisionDedupMarker(missionId, firstSweep);
    const nextHourMarker = buildMissionSupervisionDedupMarker(missionId, nextHourSweep);

    expect(nextHourMarker).toBe(firstMarker);
    expect(firstMarker).toMatch(/^mission-owner-supervision-dedup:[^:]+:[0-9a-f]{16}$/);
    expect(countPostedComments([firstMarker, nextHourMarker])).toBe(1);
  });

  it("keeps the legacy hourly display marker while deduping on the hour-less normalized marker", () => {
    const findings = [`owner_action_grace_default_retry: ${issueA} age=5min — auto-defaulting retry_source_issue`];
    const first = buildMissionSupervisionMarkers(missionId, new Date("2026-12-21T10:05:00.000Z"), findings);
    const later = buildMissionSupervisionMarkers(missionId, new Date("2026-12-21T11:05:00.000Z"),
      [`owner_action_grace_default_retry: ${issueA} age=65min — auto-defaulting retry_source_issue`]);

    expect(first.displayMarker).toMatch(new RegExp(`^mission-owner-supervision:${missionId}:2026-12-21T10:[0-9a-f]{16}$`));
    expect(later.displayMarker).not.toBe(first.displayMarker);
    expect(later.dedupMarker).toBe(first.dedupMarker);
    expect(`<!-- ${first.displayMarker} -->`.includes(first.dedupMarker)).toBe(false);
    expect(countPostedComments([first.dedupMarker, later.dedupMarker])).toBe(1);
  });

  it("normalizes retry counters while preserving static issue, step, and workflow identifiers", () => {
    const finding = `owner_action_retry_dead_target_breaker: ${issueA} decision=retry_source_issue source=${issueB} not_applied=3x (terminal) run=${runA} step=step-1`;
    const normalized = normalizeMissionSupervisionFinding(finding);

    expect(normalized).toContain("not_applied=<count>");
    expect(normalizeMissionSupervisionFinding("queued_waiting_for_execution: issue age=42s")).toContain("age=<duration>");
    expect(normalizeMissionSupervisionFinding("queued_waiting_for_execution: issue age=42ms")).toContain("age=<duration>");
    expect(normalized).toContain(issueA);
    expect(normalized).toContain(issueB);
    expect(normalized).toContain(runA);
    expect(normalized).toContain("step=step-1");
  });

  it("keeps genuinely different codes and static issue IDs distinct", () => {
    const gateFinding = `plan_gate_not_ready: ${issueA} waiting for plan approval — static title`;
    const materializationFinding = `plan_decision_not_materialized: planning_issue=${issueA} comment=comment-1`;
    const otherIssueGateFinding = `plan_gate_not_ready: ${issueB} waiting for plan approval — static title`;

    expect(buildMissionSupervisionDedupMarker(missionId, [gateFinding]))
      .not.toBe(buildMissionSupervisionDedupMarker(missionId, [materializationFinding]));
    expect(buildMissionSupervisionDedupMarker(missionId, [gateFinding]))
      .not.toBe(buildMissionSupervisionDedupMarker(missionId, [otherIssueGateFinding]));
  });

  it("allowlists display-only plan and grace diagnostic codes for suppression", () => {
    const codes = [
      "plan_gate_not_ready",
      "plan_decision_not_materialized",
      "owner_action_grace_default_dead_target",
      "owner_action_grace_default_waiting",
      "owner_action_grace_default_retry",
    ];

    for (const code of codes) {
      const parsed = extractFindingCode(`${code}: issue=${issueA}`);
      expect(parsed?.code).toBe(code);
      expect(SAFE_SUPPRESSIBLE_FINDING_CODES.has(parsed?.code ?? "")).toBe(true);
    }
  });
});
