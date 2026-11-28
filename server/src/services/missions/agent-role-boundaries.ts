// Thin Rust SSOT adapter for liaison/mode classification — implementation lives exclusively in crates/mission-core.
// Original TS implementation archived at tag: archive/ts-engines-pre-rust-removal-20261129.
import {
  isMissionExecutionLiaisonAgentViaRust,
  resolveHermesOpsModeViaRust,
} from "./mission-core-client-s8.js";

export const RUNNABLE_MISSION_EXECUTION_ASSIGNEE_STATUSES = new Set(["active", "idle", "running"]);

export type MissionExecutionAssigneeAgent = {
  readonly name: string;
  readonly adapterType: string;
  readonly runtimeConfig: unknown;
  readonly metadata?: unknown;
};

// [P3] Hermes Ops liaison 권한 모드. 기본 advisor(read-only) — 최소 권한 원칙.
//   supervision/relay/admin은 runtimeConfig.hermesOpsMode로 명시 설정했을 때만(hermes-ops-mutation-guard가 소비).
export type HermesOpsMode = "advisor" | "supervision" | "relay" | "admin";

export function isMissionExecutionLiaisonAgent(agent: MissionExecutionAssigneeAgent): boolean {
  return isMissionExecutionLiaisonAgentViaRust(agent);
}

// [P3] liaison 모드 결정. runtimeConfig.hermesOpsMode가 명시값이면 그것, 아니면 advisor(최소 권한).
export function resolveHermesOpsMode(agent: MissionExecutionAssigneeAgent): HermesOpsMode {
  return resolveHermesOpsModeViaRust(agent);
}

// [P3] auth.ts가 authn 시 한 번 호출 — isHermesOpsLiaison + hermesOpsMode를 req.actor에 부착.
//   predicate를 두 번 부르지 않도록 identity를 한 번에 산출한다.
export function resolveHermesOpsLiaisonIdentity(
  agent: MissionExecutionAssigneeAgent,
): { isHermesOpsLiaison: boolean; hermesOpsMode?: HermesOpsMode } {
  if (!isMissionExecutionLiaisonAgent(agent)) {
    return { isHermesOpsLiaison: false };
  }
  return { isHermesOpsLiaison: true, hermesOpsMode: resolveHermesOpsMode(agent) };
}

export function describeMissionExecutionLiaisonBoundary(agent: MissionExecutionAssigneeAgent): string {
  return `${agent.name} is a Hermes operations liaison. It may monitor/report and signal the mission main executor, but it must not directly execute mission ACTION or QA issues.`;
}

export function isRunnableMissionExecutionAssigneeStatus(status: string | null | undefined): boolean {
  return RUNNABLE_MISSION_EXECUTION_ASSIGNEE_STATUSES.has(status ?? "");
}
