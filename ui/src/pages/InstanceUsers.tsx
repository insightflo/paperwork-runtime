import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Search, ShieldCheck, ShieldOff, UserCheck, Users } from "lucide-react";
import { Button } from "@/components/ui/button";
import { accessApi, type AdminUserSummary } from "@/api/access";
import { authApi } from "@/api/auth";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { useCompany, type CompanyRole } from "@/context/CompanyContext";
import { queryKeys } from "@/lib/queryKeys";
import { ACCESS_ME_QUERY_KEY } from "@/components/access-settings/AccessRouteGuards";

type UserFilterStatus = "pending" | "suspended" | "active" | "all";
type ApprovalDraft = { companyId: string; role: CompanyRole };

const FILTER_TABS: ReadonlyArray<{ id: UserFilterStatus; label: string }> = [
  { id: "pending", label: "승인 대기" }, { id: "suspended", label: "정지됨" },
  { id: "active", label: "활성" }, { id: "all", label: "전체" },
];
const ROLE_OPTIONS: ReadonlyArray<{ value: CompanyRole; label: string }> = [
  { value: "viewer", label: "열람 전용 (viewer)" }, { value: "member", label: "멤버 (member)" },
  { value: "admin", label: "관리자 (admin)" }, { value: "owner", label: "소유자 (owner)" },
];

const STATUS_BADGE: Record<AdminUserSummary["signupStatus"], { label: string; tone: string }> = {
  pending: { label: "승인 대기", tone: "border-[var(--pw-token-warning)]/35 bg-[var(--pw-token-warning-soft)] text-[var(--pw-token-warning-text)]" },
  suspended: { label: "정지됨", tone: "border-[var(--pw-token-danger)]/35 bg-[var(--pw-token-danger-soft)] text-[var(--pw-token-danger-text)]" },
  active: { label: "활성", tone: "border-[var(--pw-token-success)]/35 bg-[var(--pw-token-success-soft)] text-[var(--pw-token-success-text)]" },
};

const panelClass = "tactile-card rounded-xl border border-border bg-card p-4 text-card-foreground shadow-xs";
const selectClass =
  "h-8 rounded-md border border-input bg-card px-2.5 text-xs font-medium text-foreground outline-none transition-colors focus:border-ring focus:ring-2 focus:ring-ring/25 disabled:cursor-not-allowed disabled:opacity-55";
const pillBase = "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium";

export function InstanceUsers() {
  const { setBreadcrumbs } = useBreadcrumbs();
  const { companies } = useCompany();
  const queryClient = useQueryClient();
  const [statusFilter, setStatusFilter] = useState<UserFilterStatus>("pending");
  const [search, setSearch] = useState("");
  const [drafts, setDrafts] = useState<Record<string, ApprovalDraft>>({});
  const [feedback, setFeedback] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    setBreadcrumbs([{ label: "Instance Settings" }, { label: "사용자 및 가입 승인" }]);
  }, [setBreadcrumbs]);

  const sessionQuery = useQuery({ queryKey: queryKeys.auth.session, queryFn: () => authApi.getSession(), retry: false });
  const currentUserId = sessionQuery.data?.user.id ?? null;
  const trimmedSearch = search.trim();
  const usersQuery = useQuery({
    queryKey: ["access", "admin-users", statusFilter, trimmedSearch],
    queryFn: () => accessApi.listAdminUsers({ status: statusFilter, search: trimmedSearch || undefined }),
  });

  async function invalidateAccessCaches() {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["access", "admin-users"] }),
      queryClient.invalidateQueries({ queryKey: ACCESS_ME_QUERY_KEY }),
      queryClient.invalidateQueries({ queryKey: queryKeys.companies.all }),
    ]);
  }

  const approveMutation = useMutation({
    mutationFn: (input: { userId: string; companyId: string; role: CompanyRole; reactivateSuspended: boolean }) =>
      accessApi.approveAdminUser(input.userId, { companyId: input.companyId, role: input.role, reactivateSuspended: input.reactivateSuspended }),
    onSuccess: async (_data, vars) => {
      setActionError(null);
      setFeedback(vars.reactivateSuspended ? "정지 상태를 해제하고 워크스페이스 권한을 승인했습니다." : "가입 승인 및 워크스페이스 권한 부여를 완료했습니다.");
      await invalidateAccessCaches();
    },
    onError: (error) => {
      setFeedback(null);
      setActionError(error instanceof Error ? error.message : "사용자 승인 중 오류가 발생했습니다.");
    },
  });

  const adminRoleMutation = useMutation({
    mutationFn: (input: { userId: string; promote: boolean }) =>
      input.promote ? accessApi.promoteInstanceAdmin(input.userId) : accessApi.demoteInstanceAdmin(input.userId),
    onSuccess: async (_data, vars) => {
      setActionError(null);
      setFeedback(vars.promote ? "인스턴스 관리자 권한을 부여했습니다." : "인스턴스 관리자 권한을 해제했습니다.");
      await invalidateAccessCaches();
    },
    onError: (error) => {
      setFeedback(null);
      setActionError(error instanceof Error ? error.message : "인스턴스 관리자 권한 변경 중 오류가 발생했습니다.");
    },
  });

  function resolveDraft(user: AdminUserSummary): ApprovalDraft {
    const existing = drafts[user.id];
    if (existing) return existing;
    const suspendedMembership = user.memberships.find((m) => m.status === "suspended");
    return { companyId: suspendedMembership?.companyId ?? companies[0]?.id ?? "", role: "viewer" };
  }

  function updateDraft(user: AdminUserSummary, patch: Partial<ApprovalDraft>) {
    setDrafts((prev) => ({ ...prev, [user.id]: { ...resolveDraft(user), ...patch } }));
  }

  const counts = usersQuery.data?.counts ?? { all: 0, pending: 0, suspended: 0, active: 0 };
  const users = usersQuery.data?.users ?? [];
  const busy = approveMutation.isPending || adminRoleMutation.isPending;

  return (
    <div className="mx-auto max-w-5xl space-y-4 tabular-nums" data-testid="instance-users-page">
      <header className={panelClass}>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h1 className="flex items-center gap-2 text-base font-semibold text-balance text-foreground">
              <Users className="size-4 shrink-0 text-[var(--pw-token-accent)]" aria-hidden="true" />
              사용자 및 가입 승인
            </h1>
            <p className="mt-1 text-xs text-pretty text-muted-foreground">
              직접 가입한 계정의 워크스페이스 승인과 정지 해제, 인스턴스 관리자 권한을 관리합니다.
            </p>
          </div>
          <div className="relative w-full sm:w-64">
            <label htmlFor="instance-users-search" className="sr-only">사용자 검색</label>
            <Search className="pointer-events-none absolute left-2.5 top-2.5 size-3.5 text-muted-foreground" aria-hidden="true" />
            <input id="instance-users-search" type="search" value={search} onChange={(e) => setSearch(e.target.value)}
              placeholder="이름 또는 이메일 검색"
              className="h-8 w-full rounded-md border border-input bg-background pl-8 pr-2.5 text-xs text-foreground outline-none transition-colors placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring/25" />
          </div>
        </div>

        <div role="tablist" aria-label="사용자 상태 필터" className="mt-3 flex flex-wrap gap-1.5">
          {FILTER_TABS.map((tab) => {
            const selected = statusFilter === tab.id;
            return (
              <button key={tab.id} type="button" role="tab" aria-selected={selected} onClick={() => setStatusFilter(tab.id)}
                className={selected
                  ? "inline-flex items-center gap-1.5 rounded-md border border-primary bg-primary px-2.5 py-1 text-xs font-semibold text-primary-foreground transition-colors"
                  : "inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-muted"}>
                <span>{tab.label}</span>
                <span className="rounded-full bg-background/20 px-1.5 py-0.5 font-mono text-[10px]">{counts[tab.id]}</span>
              </button>
            );
          })}
        </div>
      </header>

      {feedback && (
        <div role="status" aria-live="polite" className="rounded-lg border border-[var(--pw-token-success)]/35 bg-[var(--pw-token-success-soft)] px-3.5 py-2 text-xs text-[var(--pw-token-success-text)]">
          {feedback}
        </div>
      )}
      {(actionError || usersQuery.error) && (
        <div role="alert" className="rounded-lg border border-[var(--pw-token-danger)]/35 bg-[var(--pw-token-danger-soft)] px-3.5 py-2 text-xs text-[var(--pw-token-danger-text)]">
          {actionError ?? (usersQuery.error instanceof Error ? usersQuery.error.message : "사용자 목록을 불러오지 못했습니다.")}
        </div>
      )}

      {usersQuery.isLoading ? (
        <div role="status" aria-live="polite" aria-busy="true" className={`${panelClass} text-xs text-muted-foreground`}>
          사용자 목록을 불러오는 중입니다...
        </div>
      ) : users.length === 0 ? (
        <div className={`${panelClass} flex flex-wrap items-center justify-between gap-3`}>
          <p className="text-xs text-pretty text-muted-foreground">조건에 해당하는 사용자가 없습니다.</p>
          {(statusFilter !== "all" || trimmedSearch.length > 0) && (
            <Button type="button" size="sm" variant="outline" onClick={() => { setStatusFilter("all"); setSearch(""); }}>
              전체 사용자 보기
            </Button>
          )}
        </div>
      ) : (
        <ul className="space-y-3" aria-label="인스턴스 사용자 목록">
          {users.map((user) => {
            const draft = resolveDraft(user);
            const isSelf = Boolean(currentUserId && currentUserId === user.id);
            const selectedMembership = user.memberships.find((m) => m.companyId === draft.companyId);
            const isReactivating = user.signupStatus === "suspended" || selectedMembership?.status === "suspended";
            const userLabel = user.name || user.email || user.id;
            const statusMeta = STATUS_BADGE[user.signupStatus];

            return (
              <li key={user.id} className={panelClass} data-testid={`admin-user-row-${user.id}`}>
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate text-sm font-semibold text-foreground">{user.name || "이름 미등록"}</span>
                      <span className={`${pillBase} ${statusMeta.tone}`}>{statusMeta.label}</span>
                      {user.isInstanceAdmin && (
                        <span className={`${pillBase} border-[var(--pw-token-accent)]/35 bg-[var(--pw-token-accent-soft)] text-[var(--pw-token-accent-text)]`}>
                          인스턴스 관리자
                        </span>
                      )}
                    </div>
                    <p className="truncate font-mono text-xs text-muted-foreground">{user.email || user.id}</p>
                  </div>
                  <div className="flex flex-col items-end gap-1">
                    <Button type="button" size="sm" variant="outline" disabled={isSelf || busy}
                      title={isSelf ? "본인 계정의 인스턴스 관리자 권한은 변경할 수 없습니다." : undefined}
                      onClick={() => adminRoleMutation.mutate({ userId: user.id, promote: !user.isInstanceAdmin })}>
                      {user.isInstanceAdmin ? <ShieldOff className="size-3.5" aria-hidden="true" /> : <ShieldCheck className="size-3.5" aria-hidden="true" />}
                      {user.isInstanceAdmin ? "인스턴스 관리자 해제" : "인스턴스 관리자 부여"}
                    </Button>
                    {isSelf && <span className="text-[11px] text-muted-foreground">본인 계정은 변경할 수 없습니다.</span>}
                  </div>
                </div>

                <div className="mt-3 rounded-lg border border-border bg-background px-3 py-2">
                  <div className="text-[11px] font-semibold text-muted-foreground">소속 워크스페이스</div>
                  {user.memberships.length === 0 ? (
                    <p className="mt-1 text-xs text-muted-foreground">소속된 워크스페이스가 없습니다.</p>
                  ) : (
                    <ul className="mt-1.5 flex flex-wrap gap-1.5">
                      {user.memberships.map((m) => (
                        <li key={m.companyId} className="inline-flex items-center gap-1.5 rounded-md border border-border bg-card px-2 py-0.5 text-xs text-foreground">
                          <span className="font-medium">{m.companyName}</span>
                          <span className="font-mono text-[11px] text-muted-foreground">{m.membershipRole ?? "viewer"}</span>
                          {m.status === "suspended" && <span className="text-[10px] font-semibold text-[var(--pw-token-danger-text)]">정지됨</span>}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>

                <div className="mt-3 flex flex-wrap items-center gap-2">
                  <select aria-label={`${userLabel} 워크스페이스 선택`} className={selectClass} value={draft.companyId} disabled={busy || companies.length === 0} onChange={(event) => updateDraft(user, { companyId: event.target.value })}>
                    {companies.length === 0 ? <option value="">워크스페이스 없음</option> : companies.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                  </select>
                  <select aria-label={`${userLabel} 역할 선택`} className={selectClass} value={draft.role} disabled={busy} onChange={(event) => updateDraft(user, { role: event.target.value as CompanyRole })}>
                    {ROLE_OPTIONS.map((opt) => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
                  </select>
                  <Button type="button" size="sm" disabled={busy || !draft.companyId}
                    className="h-8 bg-primary px-3 text-xs text-primary-foreground hover:bg-primary/90"
                    onClick={() => approveMutation.mutate({ userId: user.id, companyId: draft.companyId, role: draft.role, reactivateSuspended: isReactivating })}>
                    <UserCheck className="size-3.5" aria-hidden="true" />
                    {isReactivating ? "정지 해제 및 승인" : "가입 승인 / 권한 부여"}
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
