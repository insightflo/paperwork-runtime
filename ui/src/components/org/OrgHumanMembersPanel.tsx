import { useContext, useId, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown, Lock, ShieldCheck, Users } from "lucide-react";
import { accessApi, type CompanyAccessMember } from "../../api/access";
import { CompanyContext, type CompanyRole } from "../../context/CompanyContext";
import { useWorkspaceCapabilities } from "../../hooks/useWorkspaceCapabilities";
import { queryKeys } from "../../lib/queryKeys";
import { cn } from "../../lib/utils";
import { memberDisplayName } from "../access-settings/utils";

export interface OrgHumanMembersPanelProps {
  companyId: string;
  companyPrefix?: string | null;
  defaultExpanded?: boolean;
}

const ACCENT_TONE = "border-[var(--pw-token-accent)]/35 bg-[var(--pw-token-accent-soft)] text-[var(--pw-token-accent-text)]";
const ROLE_META: Record<CompanyRole, { label: string; scope: string; tone: string }> = {
  owner: { label: "소유자", scope: "조직 전체 설정, 팀원·권한 관리, 에이전트 운영 및 삭제 권한", tone: ACCENT_TONE },
  admin: { label: "관리자", scope: "조직 설정, 팀원 초대·권한 관리, 에이전트 운영 및 승인 결정 권한", tone: ACCENT_TONE },
  member: { label: "멤버", scope: "미션·이슈·워크플로우 작성 및 실행 가능 (조직·팀원 관리는 제한)", tone: "border-border bg-muted/70 text-foreground" },
  viewer: { label: "열람 전용", scope: "조직도·미션·산출물 열람만 가능 (생성·편집 및 관리 작업 제한)", tone: "border-border bg-muted/60 text-muted-foreground" },
};

function normalizeRole(raw: string | null | undefined): CompanyRole {
  return raw === "owner" || raw === "admin" || raw === "member" || raw === "viewer" ? raw : "viewer";
}

function statusMeta(status: CompanyAccessMember["status"]) {
  if (status === "active") {
    return { label: "활성", tone: "border-[var(--pw-token-success)]/35 bg-[var(--pw-token-success-soft)] text-[var(--pw-token-success-text)]" };
  }
  if (status === "suspended") {
    return { label: "정지됨", tone: "border-[var(--pw-token-danger)]/35 bg-[var(--pw-token-danger-soft)] text-[var(--pw-token-danger-text)]" };
  }
  return { label: "대기", tone: "border-[var(--pw-token-warning)]/35 bg-[var(--pw-token-warning-soft)] text-[var(--pw-token-warning-text)]" };
}

export function OrgHumanMembersPanel({ companyId, companyPrefix, defaultExpanded = true }: OrgHumanMembersPanelProps) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const headingId = useId();
  const contentId = useId();
  const companyCtx = useContext(CompanyContext);
  const caps = useWorkspaceCapabilities(companyId);
  const canManageMembers = caps.can("members:manage");
  const myRole: CompanyRole = caps.role ?? companyCtx?.currentRole ?? "viewer";
  const myMeta = ROLE_META[myRole];
  const resolvedPrefix = companyPrefix ?? companyCtx?.selectedCompany?.issuePrefix ?? null;
  const accessSettingsHref = resolvedPrefix
    ? `/${resolvedPrefix}/company/settings?tab=access`
    : "/company/settings?tab=access";

  const membersQuery = useQuery({
    queryKey: queryKeys.access.members(companyId),
    queryFn: () => accessApi.listMembers(companyId),
    enabled: Boolean(companyId) && canManageMembers,
    retry: false,
  });

  const humanMembers = useMemo(
    () => (membersQuery.data ?? []).filter((member) => member.principalType === "user"),
    [membersQuery.data],
  );

  return (
    <section
      aria-labelledby={headingId}
      data-testid="org-human-members-panel"
      className="tactile-card w-full shrink-0 rounded-[12px] border border-border bg-card text-card-foreground tabular-nums"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5">
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={contentId}
          onClick={() => setExpanded((prev) => !prev)}
          className="flex min-w-0 flex-1 items-center gap-2 rounded-md text-left transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Users className="size-4 shrink-0 text-[var(--pw-token-accent)]" aria-hidden="true" />
          <h2 id={headingId} className="truncate text-xs font-semibold text-foreground text-balance">
            조직 팀원 및 권한
          </h2>
          <span
            data-testid="org-human-my-role"
            className={cn("inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-semibold", myMeta.tone)}
          >
            <ShieldCheck className="size-3" aria-hidden="true" />
            내 역할: {myMeta.label}
          </span>
          {canManageMembers && !membersQuery.isLoading && !membersQuery.isError && (
            <span className="shrink-0 font-mono text-[11px] text-muted-foreground">{humanMembers.length}명</span>
          )}
          <ChevronDown
            className={cn("ml-auto size-4 shrink-0 text-muted-foreground transition-transform duration-150", expanded && "rotate-180")}
            aria-hidden="true"
          />
        </button>
        <Link
          to={accessSettingsHref}
          className="inline-flex shrink-0 items-center rounded-md border border-border bg-background px-2.5 py-1 text-[11px] font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {canManageMembers ? "권한 관리" : "내 권한 보기"}
        </Link>
      </div>

      {expanded && (
        <div id={contentId} className="border-t border-border px-3.5 py-2.5">
          <p className="text-xs text-muted-foreground text-pretty">{myMeta.scope}</p>
          {canManageMembers ? (
            <div className="mt-2.5">
              {membersQuery.isLoading ? (
                <p role="status" className="text-xs text-muted-foreground">팀원 목록을 불러오는 중입니다...</p>
              ) : membersQuery.isError ? (
                <p role="alert" className="text-xs text-[var(--pw-token-danger-text)]">
                  팀원 목록을 불러오지 못했습니다. 권한 관리 페이지에서 다시 확인해 주세요.
                </p>
              ) : humanMembers.length === 0 ? (
                <p className="text-xs text-muted-foreground">등록된 팀원이 없습니다.</p>
              ) : (
                <ul aria-label="워크스페이스 팀원 목록" className="grid max-h-44 gap-2 overflow-y-auto sm:grid-cols-2 lg:grid-cols-3">
                  {humanMembers.map((member) => {
                    const roleInfo = ROLE_META[normalizeRole(member.membershipRole)];
                    const status = statusMeta(member.status);
                    return (
                      <li key={member.id} className="flex items-center justify-between gap-2 rounded-lg border border-border bg-background px-2.5 py-2">
                        <div className="min-w-0">
                          <div className="truncate text-xs font-medium text-foreground">{memberDisplayName(member)}</div>
                          {member.user?.name && member.user?.email && (
                            <div className="truncate font-mono text-[11px] text-muted-foreground">{member.user.email}</div>
                          )}
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          <span className={cn("inline-flex items-center rounded-full border px-2 py-0.5 text-[10px] font-semibold", roleInfo.tone)}>
                            {roleInfo.label}
                          </span>
                          <span className={cn("inline-flex items-center rounded-full border px-1.5 py-0.5 text-[10px] font-medium", status.tone)}>
                            {status.label}
                          </span>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          ) : (
            <div className="mt-2.5 flex items-start gap-2 rounded-lg border border-border bg-muted/50 px-3 py-2 text-xs text-muted-foreground">
              <Lock className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
              <p className="text-pretty">
                팀원 명단 조회 및 권한 관리는 워크스페이스 관리자(Admin) 또는 소유자(Owner)에게만 허용됩니다. 내 세부 권한은{" "}
                <Link to={accessSettingsHref} className="font-medium text-foreground underline underline-offset-2">
                  내 권한 보기
                </Link>
                에서 확인할 수 있습니다.
              </p>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
