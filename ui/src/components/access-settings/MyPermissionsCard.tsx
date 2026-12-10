import { useContext } from "react";
import { Check, Info, Lock, ShieldCheck } from "lucide-react";
import type { WorkspaceActionKey } from "@paperwork/shared";
import { CompanyContext, type CompanyRole } from "../../context/CompanyContext";
import { useWorkspaceCapabilities } from "../../hooks/useWorkspaceCapabilities";

type RoleMeta = { label: string; description: string };

const ROLE_META: Record<CompanyRole, RoleMeta> = {
  owner: {
    label: "소유자 (Owner)",
    description: "워크스페이스의 모든 설정, 팀원·권한 관리, 승인 결정 및 삭제 권한을 보유합니다.",
  },
  admin: {
    label: "관리자 (Admin)",
    description: "워크스페이스 설정, 팀원 초대·권한 관리, 에이전트 운영 및 승인 결정을 수행할 수 있습니다.",
  },
  member: {
    label: "멤버 (Member)",
    description: "미션·이슈·워크플로우를 작성하고 실행할 수 있으며, 조직 설정 및 팀원 관리는 제한됩니다.",
  },
  viewer: {
    label: "열람 전용 (Viewer)",
    description: "워크스페이스 현황과 산출물을 열람할 수 있으며, 편집·실행 및 관리 작업은 제한됩니다.",
  },
};

const CAPABILITY_ITEMS: ReadonlyArray<{
  key: WorkspaceActionKey;
  label: string;
  detail: string;
}> = [
  { key: "workspace:read", label: "워크스페이스 열람", detail: "대시보드·미션·이슈·산출물 조회" },
  { key: "mission:write", label: "작업 작성·실행", detail: "미션·이슈 생성 및 워크플로우 실행" },
  { key: "approval:decide", label: "승인 결정", detail: "워크플로우·채용 승인 요청 처리" },
  { key: "org:settings", label: "워크스페이스 설정", detail: "회사 설정·도구·시크릿 관리" },
  { key: "members:manage", label: "팀원·권한 관리", detail: "멤버 초대, 역할 및 권한 그룹 편집" },
];

export function MyPermissionsCard({ companyId }: { companyId: string | null }) {
  const companyCtx = useContext(CompanyContext);
  const caps = useWorkspaceCapabilities(companyId);
  const role: CompanyRole = caps.role ?? companyCtx?.currentRole ?? "viewer";
  const meta = ROLE_META[role];
  const canRequestElevation = role === "viewer" || role === "member";

  return (
    <section
      data-testid="my-permissions-card"
      aria-labelledby="my-permissions-heading"
      className="rounded-lg border border-border bg-background p-3.5 tabular-nums"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h3
            id="my-permissions-heading"
            className="flex items-center gap-1.5 text-sm font-semibold text-foreground text-balance"
          >
            <ShieldCheck className="size-4 shrink-0 text-[var(--pw-token-accent)]" aria-hidden="true" />
            내 워크스페이스 권한
          </h3>
          <p className="mt-0.5 text-xs text-muted-foreground text-pretty">{meta.description}</p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <span
            data-testid="my-permissions-role"
            className="inline-flex items-center rounded-full border border-[var(--pw-token-accent)]/30 bg-[var(--pw-token-accent-soft)] px-2.5 py-0.5 text-xs font-semibold text-[var(--pw-token-accent-text)]"
          >
            {meta.label}
          </span>
          {caps.isInstanceAdmin && (
            <span className="inline-flex items-center rounded-full border border-border bg-muted px-2 py-0.5 text-[11px] font-medium text-foreground">
              인스턴스 관리자
            </span>
          )}
        </div>
      </div>

      {caps.isLoading && (
        <p role="status" className="mt-2.5 text-xs text-muted-foreground">
          권한 정보를 불러오는 중입니다...
        </p>
      )}
      {caps.isError && (
        <p role="status" className="mt-2.5 text-xs text-[var(--pw-token-warning-text)]">
          세부 권한을 불러오지 못해 안전을 위해 최소 권한 기준으로 표시하고 있습니다.
        </p>
      )}

      <ul className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-3" aria-label="적용된 권한 요약">
        {CAPABILITY_ITEMS.map((item) => {
          const allowed = caps.can(item.key);
          return (
            <li
              key={item.key}
              className="flex items-start justify-between gap-2 rounded-md border border-border bg-card px-2.5 py-2"
            >
              <div className="min-w-0">
                <div className="truncate text-xs font-medium text-foreground">{item.label}</div>
                <div className="mt-0.5 text-[11px] text-muted-foreground text-pretty">{item.detail}</div>
              </div>
              <span
                className={
                  allowed
                    ? "inline-flex shrink-0 items-center gap-1 rounded-full border border-[var(--pw-token-success)]/30 bg-[var(--pw-token-success-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--pw-token-success-text)]"
                    : "inline-flex shrink-0 items-center gap-1 rounded-full border border-border bg-muted/60 px-2 py-0.5 text-[11px] font-medium text-muted-foreground"
                }
              >
                {allowed ? (
                  <Check className="size-3" aria-hidden="true" />
                ) : (
                  <Lock className="size-3" aria-hidden="true" />
                )}
                {allowed ? "허용" : "제한"}
              </span>
            </li>
          );
        })}
      </ul>

      {canRequestElevation && (
        <div className="mt-3 flex items-start gap-2 rounded-md border border-[var(--pw-token-warning)]/30 bg-[var(--pw-token-warning-soft)] px-3 py-2 text-xs text-[var(--pw-token-warning-text)]">
          <Info className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <p className="text-pretty">
            편집이나 관리 권한이 필요하시면 워크스페이스 관리자(Admin) 또는 소유자(Owner)에게 역할 상향이나 개별 권한 부여를 요청해 주세요.
          </p>
        </div>
      )}
    </section>
  );
}
