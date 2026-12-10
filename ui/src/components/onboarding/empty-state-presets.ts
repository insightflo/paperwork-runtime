export interface EmptyStatePreset {
  message: string;
  description: string;
  action?: string;
  secondaryAction: string;
  secondaryHref: string;
}

export const ONBOARDING_HUB_PATH = "/get-started";
export const ONBOARDING_HUB_CTA_LABEL = "온보딩 허브 열기";

export const EMPTY_STATE_PRESETS = {
  dashboardNoCompany: {
    message: "Paperwork에 오신 것을 환영합니다.",
    description: "첫 회사와 AI 에이전트를 연결하면 실시간 텔레메트리와 미션 관제가 이곳에 표시됩니다.",
    action: "빠른 시작 마법사 열기",
    secondaryAction: ONBOARDING_HUB_CTA_LABEL,
    secondaryHref: ONBOARDING_HUB_PATH,
  },
  dashboardSelectCompany: {
    message: "대시보드를 보려면 회사를 선택하거나 생성하세요.",
    description: "사이드바에서 회사를 선택하거나 온보딩 허브에서 초기 설정을 완료할 수 있습니다.",
    secondaryAction: ONBOARDING_HUB_CTA_LABEL,
    secondaryHref: ONBOARDING_HUB_PATH,
  },
  missionsDefault: {
    message: "아직 등록된 미션이 없습니다.",
    description: "첫 미션을 만들어 목표를 정의하고 에이전트에게 작업을 위임해 보세요.",
    action: "새 미션 만들기",
    secondaryAction: ONBOARDING_HUB_CTA_LABEL,
    secondaryHref: ONBOARDING_HUB_PATH,
  },
  missionsFiltered: {
    message: "현재 필터나 검색어에 일치하는 미션이 없습니다.",
    description: "필터를 초기화해 전체 미션 목록으로 돌아가거나 온보딩 허브에서 시작 가이드를 확인하세요.",
    action: "필터 초기화",
    secondaryAction: ONBOARDING_HUB_CTA_LABEL,
    secondaryHref: ONBOARDING_HUB_PATH,
  },
  projectsDefault: {
    message: "아직 등록된 워크 컨텍스트가 없습니다.",
    description: "저장소, 문서, 운영 목표를 묶는 워크 컨텍스트를 추가하면 에이전트가 맥락을 공유합니다.",
    action: "워크 컨텍스트 추가",
    secondaryAction: ONBOARDING_HUB_CTA_LABEL,
    secondaryHref: ONBOARDING_HUB_PATH,
  },
  companySkillsDefault: {
    message: "아직 등록된 스킬이 없습니다.",
    description: "새 스킬을 만들거나 GitHub URL·로컬 경로를 불러와 에이전트 역량을 확장해 보세요.",
    action: "첫 스킬 만들기",
    secondaryAction: ONBOARDING_HUB_CTA_LABEL,
    secondaryHref: ONBOARDING_HUB_PATH,
  },
  workflowsDefault: {
    message: "아직 정의된 워크플로가 없습니다.",
    description: "반복되는 협업 절차를 워크플로로 정의해 두면 에이전트가 단계별로 자동 실행합니다.",
    secondaryAction: ONBOARDING_HUB_CTA_LABEL,
    secondaryHref: ONBOARDING_HUB_PATH,
  },
} as const satisfies Record<string, EmptyStatePreset>;
