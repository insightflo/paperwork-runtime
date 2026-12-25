import type { Request } from 'express';
import { canonicalQaJson } from '@paperwork/shared';
import { assertBoard, getActorInfo } from './authz.js';
import { workflowDefinitions, type Db } from '@paperwork/db';
import { eq } from 'drizzle-orm';
import { workflowService } from '../services/workflow/engine.js';
import type {
  WorkflowDefinition,
  WorkflowDefinitionUpdateResult,
} from '../services/workflow/types.js';
import type { WorkflowDefinitionRevisionActor } from '../services/workflow/definition-revisions.js';

function policy(steps: unknown): string {
  if (!Array.isArray(steps)) return '[]';
  return canonicalQaJson(steps.filter(step => step?.qaConfig !== undefined || step?.deliveryVerification !== undefined || step?.capAcceptance !== undefined)
    .map(step => ({ id: step.id, qaConfig: step.qaConfig, deliveryVerification: step.deliveryVerification, capAcceptance: step.capAcceptance }))
    .sort((a, b) => a.id.localeCompare(b.id)));
}

/** Whole-step deletion/omission is a policy removal too, not an authorization bypass.
 * [S7-1 stage C2, 결정 8] 검사할 steps 를 명시적으로 받는다 — 복원 요청에는 본문 steps 가 없고,
 * 서비스의 authorizeSteps 콜백이 마스킹을 푼 복원 steps 를 넘겨준다. 기존 호출자(create·edit)는
 * 그 전에 req.body 에서 읽던 것을 그대로 넘긴다. */
export function assertWorkflowQaConfigWrite(req: Request, steps: unknown, previousSteps: unknown = []) {
  if (steps !== undefined && policy(steps) !== policy(previousSteps)) assertBoard(req);
}

/**
 * [S7-1 stage B3] 인증 미들웨어가 만든 req.actor 를 개정 기록 행위자로 매핑한다.
 * agent 요청은 agent id 만, board 요청은 활동 로그 actorId 와 같은 사용자 id(local implicit
 * board 는 "local-board", 세션/보드키 인스턴스 관리자는 실제 사용자 id)만 담는다.
 * 본문 필드나 검증되지 않은 헤더는 결코 근거로 쓰지 않는다(getActorInfo 재사용).
 */
export function workflowDefinitionRevisionActor(req: Request): WorkflowDefinitionRevisionActor {
  const actor = getActorInfo(req);
  return actor.actorType === 'agent'
    ? { agentId: actor.agentId }
    : { userId: actor.actorId };
}

/** Serialize the policy comparison with the write; a stale route read cannot remove a new board policy.
 * [S7-1 stage C2, 결정 8] 패치를 명시적으로 받는다 — 복원 경로처럼 req.body 에 steps 가 없는
 * 호출자도 같은 헬퍼를 쓸 수 있다. PATCH 호출자는 검증된 req.body 를 그대로 넘긴다.
 *
 * [S7-1b] 검증된 PATCH 본문의 선택 expectedLatestRevisionId 는 정의 패치에서 분리해 쓰기
 * 옵션으로만 내려간다 — 절대 컬럼 패치(Drizzle set)에 닿지 않고 changedFields 에도 남지 않게
 * 라우트에서 걷어낸다(stage B). 양 분기(평문/트랜잭션)가 같은 옵션을 전달한다.
 * 반환값은 store 의 갱신 결과 — 잠긴 트랜잭션 안에서 읽은 개정 id 두 개를 실어 올린다.
 * (engine.updateDefinition 의 선언 반환형은 WorkflowDefinition | null 로 좁혀 있지만 실제
 * 반환값은 store 결과를 그대로 전달하므로 항상 id 를 포함한다 — 이 다운캐스트는 안전하다.)
 */
export async function updateAuthorizedWorkflowDefinition(
  db: Db,
  id: string,
  req: Request,
  patch: Partial<Omit<WorkflowDefinition, "id" | "createdAt" | "updatedAt">> & {
    /** [S7-1b] 저장이 시작된 뷰의 최신 개정 id — uuid 또는 null(리비전 없음). */
    expectedLatestRevisionId?: string | null;
  },
): Promise<WorkflowDefinitionUpdateResult | null> {
  // [S7-1 stage B3] 인증된 행위자를 두 분기(평문/트랜잭션)에 같은 값으로 전달한다.
  const actor = workflowDefinitionRevisionActor(req);
  // [S7-1b] 기대 리비전 id 는 패치에서 제거한다 — undefined 면 옵션에서도 생략해 기존 호출자의
  //   호출 모양과 완전히 같게 유지한다(mock 계약 포함).
  const { expectedLatestRevisionId, ...definitionPatch } = patch;
  const writeOptions = expectedLatestRevisionId === undefined
    ? { actor }
    : { actor, expectedLatestRevisionId };
  if (req.actor.type !== 'agent' || definitionPatch.steps === undefined) {
    return workflowService.updateDefinition(db, id, definitionPatch, writeOptions) as Promise<WorkflowDefinitionUpdateResult | null>;
  }
  return db.transaction(async tx => {
    const [current] = await tx.select({ steps: workflowDefinitions.stepsJson }).from(workflowDefinitions)
      .where(eq(workflowDefinitions.id, id)).for('update');
    if (!current) return null;
    assertWorkflowQaConfigWrite(req, definitionPatch.steps, current.steps);
    return workflowService.updateDefinition(tx as unknown as Db, id, definitionPatch, writeOptions) as Promise<WorkflowDefinitionUpdateResult | null>;
  });
}
