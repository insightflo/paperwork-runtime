import type { Request } from 'express';
import { canonicalQaJson } from '@paperwork/shared';
import { assertBoard, getActorInfo } from './authz.js';
import { workflowDefinitions, type Db } from '@paperwork/db';
import { eq } from 'drizzle-orm';
import { workflowService } from '../services/workflow/engine.js';
import type { WorkflowDefinitionRevisionActor } from '../services/workflow/definition-revisions.js';

function policy(steps: unknown): string {
  if (!Array.isArray(steps)) return '[]';
  return canonicalQaJson(steps.filter(step => step?.qaConfig !== undefined || step?.deliveryVerification !== undefined || step?.capAcceptance !== undefined)
    .map(step => ({ id: step.id, qaConfig: step.qaConfig, deliveryVerification: step.deliveryVerification, capAcceptance: step.capAcceptance }))
    .sort((a, b) => a.id.localeCompare(b.id)));
}

/** Whole-step deletion/omission is a policy removal too, not an authorization bypass. */
export function assertWorkflowQaConfigWrite(req: Request, previousSteps: unknown = []) {
  if (req.body.steps !== undefined && policy(req.body.steps) !== policy(previousSteps)) assertBoard(req);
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

/** Serialize the policy comparison with the write; a stale route read cannot remove a new board policy. */
export async function updateAuthorizedWorkflowDefinition(db: Db, id: string, req: Request) {
  // [S7-1 stage B3] 인증된 행위자를 두 분기(평문/트랜잭션)에 같은 값으로 전달한다.
  const actor = workflowDefinitionRevisionActor(req);
  if (req.actor.type !== 'agent' || req.body.steps === undefined) {
    return workflowService.updateDefinition(db, id, req.body, { actor });
  }
  return db.transaction(async tx => {
    const [current] = await tx.select({ steps: workflowDefinitions.stepsJson }).from(workflowDefinitions)
      .where(eq(workflowDefinitions.id, id)).for('update');
    if (!current) return null;
    assertWorkflowQaConfigWrite(req, current.steps);
    return workflowService.updateDefinition(tx as unknown as Db, id, req.body, { actor });
  });
}
