// server/src/services/missions/revision-plan-declaration-targets.ts
//
// [파일 목적] decision.steps 구조화 의존성 선언의 명시 대상 집계를 Rust SSOT 에 위임하는
//   얇은 어댑터. readStepDeclaredDependencyUnitIds 구현은 crates/mission-core 가 단일 출처다.
//   Original TS implementation archived at tag: archive/ts-engines-pre-rust-removal-20261129.
// [연결] revision-plan-template-inheritance.ts — 상속의 명시 의존성 선언 판정이 이 계약을 쓴다.
// [수정시 주의] 이 계약을 normalizer 와 다르게 바꾸면 steps 선언이 상속 게이트에서 다른 유닛에
//   적용되어 생략된 필수 템플릿 연결이 조용히 누락된다(2026-10-03 revision-mission 확정 결함).
import { readStepDeclaredDependencyUnitIdsViaRust } from "./mission-core-client-s9.js";

type PlanRecord = Record<string, unknown>;

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

export function readUnitId(unit: PlanRecord): string | null {
  return readNonEmptyString(unit.id);
}

export function hasDependencyDeclaration(unit: PlanRecord): boolean {
  return ["dependencies", "dependsOn", "after"].some((key) => Object.prototype.hasOwnProperty.call(unit, key));
}

export function readStepDeclaredDependencyUnitIds(
  decision: PlanRecord,
  declaredUnits: readonly PlanRecord[],
): Set<string> {
  return readStepDeclaredDependencyUnitIdsViaRust(decision, declaredUnits);
}
