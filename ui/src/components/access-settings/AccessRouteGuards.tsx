import { useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Clock3, LogOut, RefreshCw, ShieldAlert, ShieldOff } from "lucide-react";
import { Link, Outlet, useNavigate } from "@/lib/router";
import { Button } from "@/components/ui/button";
import { accessApi } from "../../api/access";
import { authApi } from "../../api/auth";
import { healthApi } from "../../api/health";
import { queryKeys } from "../../lib/queryKeys";

export const ACCESS_ME_QUERY_KEY = ["access", "me"] as const;

const cardClass = "tactile-card rounded-xl border border-border bg-card p-6 text-card-foreground shadow-xs";
const pillBase = "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-semibold";
const warningTone = "border-[var(--pw-token-warning)]/35 bg-[var(--pw-token-warning-soft)] text-[var(--pw-token-warning-text)]";
const dangerTone = "border-[var(--pw-token-danger)]/35 bg-[var(--pw-token-danger-soft)] text-[var(--pw-token-danger-text)]";

export function AccountPendingPage({
  status,
  userEmail,
}: {
  status: "pending" | "suspended";
  userEmail?: string | null;
}) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [refreshMessage, setRefreshMessage] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const isSuspended = status === "suspended";

  async function handleRefreshStatus() {
    setRefreshing(true);
    setActionError(null);
    setRefreshMessage(null);
    try {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ACCESS_ME_QUERY_KEY }),
        queryClient.invalidateQueries({ queryKey: queryKeys.companies.all }),
        queryClient.invalidateQueries({ queryKey: queryKeys.auth.session }),
      ]);
      setRefreshMessage("계정 승인 상태를 다시 확인했습니다.");
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "상태를 확인하는 중 오류가 발생했습니다.");
    } finally {
      setRefreshing(false);
    }
  }

  const signOutMutation = useMutation({
    mutationFn: () => authApi.signOut(),
    onSuccess: async () => {
      setActionError(null);
      queryClient.setQueryData(queryKeys.auth.session, null);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.auth.session }),
        queryClient.invalidateQueries({ queryKey: ACCESS_ME_QUERY_KEY }),
        queryClient.invalidateQueries({ queryKey: queryKeys.companies.all }),
      ]);
      navigate("/auth", { replace: true });
    },
    onError: (error) => {
      setActionError(error instanceof Error ? error.message : "로그아웃 중 오류가 발생했습니다.");
    },
  });

  return (
    <div className="flex min-h-dvh items-center justify-center bg-background px-4 py-10 text-foreground tabular-nums">
      <div className={`w-full max-w-lg ${cardClass}`} data-testid="account-pending-page">
        <span className={`${pillBase} ${isSuspended ? dangerTone : warningTone}`}>
          {isSuspended ? <ShieldOff className="size-3.5" aria-hidden="true" /> : <Clock3 className="size-3.5" aria-hidden="true" />}
          {isSuspended ? "계정 정지됨" : "승인 대기 중"}
        </span>
        <h1 className="mt-3 text-lg font-semibold text-balance text-foreground">
          {isSuspended ? "계정 접근이 정지되었습니다" : "관리자 승인 대기 중입니다"}
        </h1>
        <p className="mt-2 text-sm text-pretty text-muted-foreground">
          {isSuspended
            ? "계정 접근이 정지되었습니다. 인스턴스 관리자에게 문의하세요."
            : "관리자 승인 대기 중입니다. 초대 링크가 있다면 링크로 바로 참여하거나 관리자에게 승인을 요청하세요."}
        </p>

        {userEmail && (
          <div className="mt-4 rounded-lg border border-border bg-muted/60 px-3.5 py-2.5 text-xs text-muted-foreground">
            <div className="font-medium text-foreground">로그인된 계정</div>
            <div className="mt-0.5 truncate font-mono">{userEmail}</div>
          </div>
        )}

        {refreshMessage && (
          <p role="status" aria-live="polite" className="mt-4 rounded-lg border border-border bg-muted/60 px-3 py-2 text-xs text-foreground">
            {refreshMessage}
          </p>
        )}
        {actionError && (
          <p role="alert" className={`mt-4 rounded-lg border px-3 py-2 text-xs ${dangerTone}`}>
            {actionError}
          </p>
        )}

        <div className="mt-5 flex flex-wrap items-center gap-2.5">
          <Button
            type="button"
            disabled={refreshing || signOutMutation.isPending}
            className="bg-primary text-primary-foreground shadow-xs hover:bg-primary/90"
            onClick={() => void handleRefreshStatus()}
          >
            <RefreshCw className="size-3.5" aria-hidden="true" />
            {refreshing ? "확인 중..." : "상태 다시 확인"}
          </Button>
          <Button type="button" variant="outline" disabled={signOutMutation.isPending} onClick={() => signOutMutation.mutate()}>
            <LogOut className="size-3.5" aria-hidden="true" />
            {signOutMutation.isPending ? "로그아웃 중..." : "로그아웃"}
          </Button>
        </div>
      </div>
    </div>
  );
}

export function InstanceAdminGuard({ children }: { children?: ReactNode }) {
  const healthQuery = useQuery({ queryKey: queryKeys.health, queryFn: () => healthApi.get(), retry: false });
  const isLocalTrusted = healthQuery.data?.deploymentMode === "local_trusted";
  const meQuery = useQuery({
    queryKey: ACCESS_ME_QUERY_KEY,
    queryFn: () => accessApi.getMe(),
    enabled: !healthQuery.isLoading && !isLocalTrusted,
    retry: false,
  });

  if (healthQuery.isLoading || (!isLocalTrusted && meQuery.isLoading)) {
    return (
      <div className="mx-auto max-w-xl px-4 py-12">
        <div role="status" aria-live="polite" aria-busy="true" className={`${cardClass} text-sm text-muted-foreground`}>
          인스턴스 관리자 권한을 확인하는 중입니다...
        </div>
      </div>
    );
  }

  if (isLocalTrusted || meQuery.data?.isInstanceAdmin === true) return <>{children ?? <Outlet />}</>;

  return (
    <div className="mx-auto max-w-xl px-4 py-12 tabular-nums">
      <div role="alert" className={cardClass} data-testid="instance-admin-forbidden">
        <span className={`${pillBase} ${dangerTone}`}>
          <ShieldAlert className="size-3.5" aria-hidden="true" />
          403 · 접근 권한 없음
        </span>
        <h1 className="mt-3 text-lg font-semibold text-balance text-foreground">인스턴스 관리자 권한이 필요합니다</h1>
        <p className="mt-2 text-sm text-pretty text-muted-foreground">
          인스턴스 설정은 인스턴스 관리자만 접근할 수 있습니다. 권한이 필요하시면 인스턴스 관리자에게 문의하세요.
        </p>
        <Button asChild className="mt-5 bg-primary text-primary-foreground shadow-xs hover:bg-primary/90">
          <Link to="/">워크스페이스 홈으로 이동</Link>
        </Button>
      </div>
    </div>
  );
}
