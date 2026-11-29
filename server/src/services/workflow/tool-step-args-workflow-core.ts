// server/src/services/workflow/tool-step-args-workflow-core.ts
//
// [Stage 3C W3 — render-tool-args 브리지] 비동기 dispatch 경계의 tool 인자 해석+렌더.
//   핀/활동로그 코레오그래피는 기존 selected-input 트랜잭션 안에 두고, 템플릿 렌더는
//   Rust workflow-core(render-tool-args) SSOT 브리지만 사용한다. TS 렌더 fallback 은 제거됐다
//   (archive/ts-engines-pre-rust-removal-20261129 백업 참조).
import { withSelectedInputTransaction } from "./selected-input-transaction.js";
import { renderToolArgsWithNodeFallback } from "./workflow-core-client.js";
import {
  resolveWorkflowToolStepArgValuesBody,
  type ResolvedToolStepArgValues,
  type ToolStepArgsResolutionInput,
} from "./tool-step-args.js";

/**
 * 해석 값({args, runDate, runId, pathsByStepId, runMetadata})만 커밋하고 최종 렌더는 호출자가
 *   수행한다. 같은 트랜잭션 안에서 Rust fail-closed 렌더를 한 번 검증하므로 unresolved 토큰은
 *   핀 전체 롤백으로 닫힌다(all-or-none — workflow-selector-registration-race.test.ts 의
 *   선-핀 롤백 계약 유지). 검증 실패·바이너리 실패 모두 TS fallback 없이 롤백된다.
 *   [의도된 트레이드오프] Rust SSOT 검증을 커밋 후로 옮기면 실패 시 첫 핀을 원자적으로
 *   롤백할 수 없으므로 이 검증은 트랜잭션 안에 둔다. workflow-core-client 는 비동기 spawn
 *   으로 이벤트 루프 점유를 제거하지만, 잠금 창은 helper timeout 까지 연장될 수 있다.
 */
export const resolveWorkflowToolStepArgValues = withSelectedInputTransaction(
  async (input: ToolStepArgsResolutionInput): Promise<ResolvedToolStepArgValues> => {
    const values = await resolveWorkflowToolStepArgValuesBody(input);
    await renderToolArgsWithNodeFallback(values);
    return values;
  },
);

/**
 * dispatch 경계용 해석+렌더. 해석 커밋 후 최종 렌더도 같은 Rust SSOT 브리지가 수행한다.
 *   트랜잭션 내부 호출 여부와 무관하게 TS 렌더 경로로 분기하지 않는다.
 */
export async function resolveWorkflowToolStepArgsViaWorkflowCore(
  input: ToolStepArgsResolutionInput,
): Promise<unknown> {
  return renderToolArgsWithNodeFallback(await resolveWorkflowToolStepArgValues(input));
}
