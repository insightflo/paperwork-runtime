export const DEFAULT_TASK_TITLE =
  "Hire your first engineer and create a hiring plan";

export const DEFAULT_TASK_DESCRIPTION = `You are the CEO. You set the direction for the company.

- hire a founding engineer
- write a hiring plan
- break the roadmap into concrete work items and start delegating work`;

export interface StarterTaskTemplate {
  readonly id: string;
  readonly label: string;
  readonly title: string;
  readonly description: string;
}

export const STARTER_TASK_TEMPLATES: readonly StarterTaskTemplate[] = [
  {
    id: "codebase-audit",
    label: "코드베이스 첫 점검",
    title: "코드베이스 구조 점검 및 우선 개선 체크리스트 작성",
    description: [
      "현재 프로젝트의 디렉터리 구조, 빌드 및 테스트 상태, 주요 리스크를 점검하세요.",
      "",
      "- 핵심 진입점과 모듈 경계 요약",
      "- 실패하거나 누락된 테스트·빌드 항목 확인",
      "- 우선순위별 개선 체크리스트 3~5개 제안",
    ].join("\n"),
  },
  {
    id: "weekly-briefing",
    label: "주간 브리핑 리포트",
    title: "주간 핵심 진행 현황 및 우선순위 브리핑 작성",
    description: [
      "이번 주 완료된 작업과 진행 중인 핵심 과제를 한눈에 볼 수 있게 정리하세요.",
      "",
      "- 완료 항목 및 주요 산출물 요약",
      "- 현재 블로커와 의사결정이 필요한 항목",
      "- 다음 주 최우선 실행 과제 3가지",
    ].join("\n"),
  },
  {
    id: "bug-triage",
    label: "버그 트리아지",
    title: "오픈 이슈·버그 분류 및 수정 우선순위 정리",
    description: [
      "보고된 오류와 미해결 이슈를 영향도와 재현 가능성 기준으로 분류하세요.",
      "",
      "- 심각도(긴급/높음/보통)별 이슈 그룹화",
      "- 재현 단계와 추정 원인 메모",
      "- 즉시 착수할 상위 수정 대상 제안",
    ].join("\n"),
  },
] as const;

export function findStarterTemplateById(
  id: string,
): StarterTaskTemplate | undefined {
  return STARTER_TASK_TEMPLATES.find((template) => template.id === id);
}
