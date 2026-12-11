export type BotCallableScopeKey = "self_only" | "team" | "company";
export type BotDataScopeKey = "self" | "team" | "company";
export type BotApprovalKey = "required" | "auto";
export type FolderModeKey = "ro" | "rw";
export type CapabilityPresetKey = "read_only" | "team_collab" | "approval_exec";
export type LocalTaskKindKey = "list_dir" | "read_file" | "shell_exec";

export const BOT_SCOPE_LABELS: Readonly<Record<BotCallableScopeKey, string>> = {
  self_only: "내 작업만",
  team: "팀 전체",
  company: "회사 전체",
};

export const BOT_DATA_SCOPE_LABELS: Readonly<Record<BotDataScopeKey, string>> = {
  self: "내 작업만",
  team: "팀 전체",
  company: "회사 전체",
};

export const BOT_APPROVAL_LABELS: Readonly<Record<BotApprovalKey, string>> = {
  required: "실행 전 승인 필요",
  auto: "자동 실행",
};

export const FOLDER_MODE_LABELS: Readonly<Record<FolderModeKey, string>> = {
  ro: "읽기 전용",
  rw: "읽기·쓰기 (주의)",
};

export const BOT_KIND_LABELS = {
  personal: "개인 봇",
  team: "팀 봇",
  company: "회사 공용 봇",
  personal_terminal: "개인 단말",
  worker_node: "공용 실행 노드",
  endpoint: "로컬 실행기",
  telegram: "텔레그램",
  slack: "슬랙",
  discord: "디스코드",
  kakaotalk: "카카오톡",
  voice: "음성 통화",
} as const;

export interface CapabilityPresetDefinition {
  key: CapabilityPresetKey;
  label: string;
  description: string;
  callableBy: BotCallableScopeKey;
  dataScope: BotDataScopeKey;
  approvalRequired: boolean;
  capabilityKeys: readonly string[];
}

export const CAPABILITY_PRESETS: Readonly<Record<CapabilityPresetKey, CapabilityPresetDefinition>> = {
  read_only: {
    key: "read_only",
    label: "읽기 전용",
    description: "내 작업 범위에서 문서·검색 조회만 안전하게 허용합니다.",
    callableBy: "self_only",
    dataScope: "self",
    approvalRequired: false,
    capabilityKeys: ["web.search", "doc.summarize", "files.read"],
  },
  team_collab: {
    key: "team_collab",
    label: "팀 협업",
    description: "팀원이 공유 문서 요약과 회의 기록 정리를 바로 호출합니다.",
    callableBy: "team",
    dataScope: "team",
    approvalRequired: false,
    capabilityKeys: ["web.search", "doc.summarize", "meetings.transcribe"],
  },
  approval_exec: {
    key: "approval_exec",
    label: "승인 기반 실행",
    description: "외부 변경이나 명령 실행 전에 소유자 승인을 거칩니다.",
    callableBy: "team",
    dataScope: "team",
    approvalRequired: true,
    capabilityKeys: ["deploy.check", "files.write", "shell.exec"],
  },
};

export interface CapabilityCatalogItem {
  key: string;
  label: string;
  description: string;
  dataScope: BotDataScopeKey;
  approvalRequired: boolean;
}

export const CAPABILITY_CATALOG: readonly CapabilityCatalogItem[] = [
  { key: "web.search", label: "웹 검색", description: "공개 웹 자료를 찾아 요약합니다.", dataScope: "company", approvalRequired: false },
  { key: "doc.summarize", label: "문서 요약", description: "문서와 노트의 핵심 내용을 정리합니다.", dataScope: "team", approvalRequired: false },
  { key: "meetings.transcribe", label: "회의록 정리", description: "회의 내용을 액션 아이템으로 요약합니다.", dataScope: "team", approvalRequired: false },
  { key: "mail.triage", label: "메일 분류", description: "받은 메일을 우선순위별로 분류합니다.", dataScope: "self", approvalRequired: true },
  { key: "files.read", label: "파일 읽기", description: "허용된 폴더의 파일 내용을 조회합니다.", dataScope: "self", approvalRequired: false },
  { key: "files.write", label: "파일 수정", description: "허용된 폴더의 파일을 생성하거나 수정합니다.", dataScope: "self", approvalRequired: true },
  { key: "deploy.check", label: "배포 상태 점검", description: "배포 전 체크리스트와 상태를 점검합니다.", dataScope: "team", approvalRequired: true },
  { key: "shell.exec", label: "명령 실행", description: "지정된 단말에서 셸 명령을 실행합니다.", dataScope: "self", approvalRequired: true },
];

export const LOCAL_TASK_PRESETS: Readonly<Record<LocalTaskKindKey, { label: string; description: string }>> = {
  list_dir: { label: "폴더 살펴보기", description: "허용된 폴더 안의 파일 목록을 확인합니다." },
  read_file: { label: "파일 읽기", description: "선택한 파일의 텍스트 내용을 읽어옵니다." },
  shell_exec: { label: "명령 실행", description: "허용된 작업 폴더 안에서 명령을 실행합니다." },
};

export const BOT_CTA = {
  saveChanges: "변경 저장", connectDevice: "기기 연결", disconnectDevice: "연결 해제",
  approve: "승인", reject: "거절", revokeBot: "봇 폐기",
  issuePairingCode: "페어링 코드 발급", testConnection: "연결 확인", addCapability: "기능 추가", cancel: "취소",
} as const;

export const BOT_EMPTY_COPY = {
  bots: "등록된 봇이 없습니다. 상단에서 첫 커넥터를 연결해 시작하세요.",
  terminals: "연결된 실행 노드가 없습니다. 기기를 연결하면 여기에 상태가 표시됩니다.",
  endpoints: "연결된 개인 단말이 없습니다. 페어링 코드를 발급해 내 PC를 연결하세요.",
  channels: "연결된 공유 채널이 없습니다. 외부 메신저를 연결해 알림을 받아보세요.",
  approvals: "지금 검토할 승인 요청이 없습니다.",
  capabilities: "등록된 기능이 없습니다. 아래에서 추천 프리셋이나 기능을 추가하세요.",
  localTasks: "아직 실행한 로컬 작업 기록이 없습니다.",
} as const;

const UNIT_COUNTERS: Readonly<Record<string, string>> = {
  기능: "개", 봇: "개", 채널: "개", 폴더: "개", 단말: "대", 기기: "대", 노드: "대",
  멤버: "명", 담당자: "명", 승인: "건", "승인 대기": "건", 요청: "건", 작업: "건", 기록: "건", 변경: "건",
};
const DIRECT_COUNTERS = new Set(["개", "건", "대", "명", "곳"]);

export function formatCountLabel(count: number, noun: string): string {
  const safe = Number.isFinite(count) ? Math.max(0, Math.trunc(count)) : 0;
  const trimmed = noun.trim() || "항목";
  if (DIRECT_COUNTERS.has(trimmed)) return `${safe}${trimmed}`;
  return `${trimmed} ${safe}${UNIT_COUNTERS[trimmed] ?? "건"}`;
}

export function formatOwnerSummary(ownerName?: string | null, count?: number, unit = "기능"): string {
  const trimmed = ownerName?.trim();
  const ownerPart = trimmed ? `담당 ${trimmed}` : "담당자 미지정";
  if (typeof count !== "number" || !Number.isFinite(count)) return ownerPart;
  return `${ownerPart} · ${formatCountLabel(count, unit)}`;
}
