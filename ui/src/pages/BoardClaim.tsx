import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useParams, useSearchParams } from "@/lib/router";
import { accessApi } from "../api/access";
import { authApi } from "../api/auth";
import { queryKeys } from "../lib/queryKeys";
import { Button } from "@/components/ui/button";

const cardClass = "tactile-card rounded-xl border border-border bg-card p-6 text-card-foreground shadow-xs";
const eyebrowClass = "mb-1 text-[10.5px] font-semibold uppercase tracking-[0.14em] text-muted-foreground";
const insetPanelClass = "rounded-lg border border-border bg-muted/60 p-3.5 text-xs text-muted-foreground";
const pillBase = "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[10.5px] font-semibold uppercase tracking-[0.14em]";
const dangerTone = "border-[var(--pw-token-danger)]/35 bg-[var(--pw-token-danger-soft)] text-[var(--pw-token-danger-text)]";
const successTone = "border-[var(--pw-token-success)]/35 bg-[var(--pw-token-success-soft)] text-[var(--pw-token-success-text)]";
const warningTone = "border-[var(--pw-token-warning)]/35 bg-[var(--pw-token-warning-soft)] text-[var(--pw-token-warning-text)]";
const accentTone = "border-[var(--pw-token-accent)]/35 bg-[var(--pw-token-accent-soft)] text-[var(--pw-token-accent-text)]";

function getSafeBoardClaimError(error: unknown, kind: "status" | "claim"): string {
  const status = typeof error === "object" && error !== null && "status" in error
    ? Number((error as { status?: unknown }).status)
    : undefined;
  if (status === 401 || status === 403) return "인증 정보를 확인할 수 없습니다. 다시 로그인한 뒤 클레임 링크를 열어 주세요.";
  if (status === 409) return "이미 관리자 소유권 이전이 완료된 인스턴스입니다. 대시보드로 이동해 확인하세요.";
  if (kind === "claim") return "관리자 소유권 클레임 처리에 실패했습니다. 링크가 만료되지 않았는지 확인 후 다시 시도하세요.";
  return "클레임 링크를 확인할 수 없습니다. 링크가 만료되었거나 이미 사용되었는지 확인하세요.";
}

export function BoardClaimPage() {
  const queryClient = useQueryClient();
  const params = useParams();
  const [searchParams] = useSearchParams();
  const [confirmed, setConfirmed] = useState(false);
  const token = (params.token ?? "").trim();
  const code = (searchParams.get("code") ?? "").trim();
  const currentPath = useMemo(
    () => `/board-claim/${encodeURIComponent(token)}${code ? `?code=${encodeURIComponent(code)}` : ""}`,
    [token, code],
  );

  const sessionQuery = useQuery({ queryKey: queryKeys.auth.session, queryFn: () => authApi.getSession(), retry: false });
  const statusQuery = useQuery({
    queryKey: ["board-claim", token, code],
    queryFn: () => accessApi.getBoardClaimStatus(token, code),
    enabled: token.length > 0 && code.length > 0,
    retry: false,
  });

  const claimMutation = useMutation({
    mutationFn: () => accessApi.claimBoard(token, code),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.auth.session });
      await queryClient.invalidateQueries({ queryKey: queryKeys.health });
      await queryClient.invalidateQueries({ queryKey: queryKeys.companies.all });
      await queryClient.invalidateQueries({ queryKey: queryKeys.companies.stats });
      await statusQuery.refetch();
    },
  });

  if (!token || !code) {
    return (
      <div className="mx-auto max-w-xl px-4 py-10 tabular-nums">
        <div className={cardClass}>
          <span className={`${pillBase} ${dangerTone}`}>Board claim</span>
          <p role="alert" className="mt-3 text-sm text-[var(--pw-token-danger-text)]">Invalid board claim URL.</p>
          <p className="mt-1.5 text-xs text-pretty text-muted-foreground">CLI에서 출력된 전체 클레임 URL(토큰과 코드 포함)을 다시 복사해 열어 주세요.</p>
          <Button asChild variant="outline" size="sm" className="mt-4"><Link to="/get-started">온보딩 허브로 이동</Link></Button>
        </div>
      </div>
    );
  }

  if (statusQuery.isLoading || sessionQuery.isLoading) {
    return (
      <div className="mx-auto max-w-xl px-4 py-10 tabular-nums">
        <div role="status" aria-live="polite" className={`${cardClass} flex items-center gap-2.5 text-sm text-muted-foreground`}>
          <span aria-hidden className="size-2 animate-pulse rounded-full bg-primary" />
          Loading claim challenge...
        </div>
      </div>
    );
  }

  if (statusQuery.error) {
    return (
      <div className="mx-auto max-w-xl px-4 py-10 tabular-nums">
        <div role="alert" className={cardClass}>
          <span className={`${pillBase} ${dangerTone}`}>Board claim</span>
          <h1 className="mt-3 text-lg font-semibold tracking-tight text-balance text-foreground">클레임 링크를 확인할 수 없습니다</h1>
          <p className="mt-2 text-sm text-pretty text-muted-foreground">{getSafeBoardClaimError(statusQuery.error, "status")}</p>
          <div className="mt-4 flex flex-wrap gap-2">
            <Button asChild variant="outline" size="sm"><Link to="/get-started">온보딩 허브로 이동</Link></Button>
            <Button asChild variant="ghost" size="sm"><Link to="/">대시보드로 돌아가기</Link></Button>
          </div>
        </div>
      </div>
    );
  }

  const status = statusQuery.data;
  if (!status) {
    return (
      <div className="mx-auto max-w-xl px-4 py-10 tabular-nums">
        <div className={cardClass}>
          <p role="alert" className="text-sm text-[var(--pw-token-danger-text)]">Claim challenge unavailable.</p>
          <Button asChild variant="outline" size="sm" className="mt-4"><Link to="/get-started">온보딩 허브로 이동</Link></Button>
        </div>
      </div>
    );
  }

  if (status.status === "claimed") {
    return (
      <div className="mx-auto max-w-xl px-4 py-10 tabular-nums">
        <div className={cardClass}>
          <span className={`${pillBase} ${successTone}`}>
            <span aria-hidden className="size-1.5 rounded-full bg-[var(--pw-token-success)]" />
            Ownership transfer
          </span>
          <h1 className="mt-3 text-lg font-semibold tracking-tight text-balance text-foreground">Board ownership claimed</h1>
          <p role="status" aria-live="polite" className="mt-2 text-sm text-pretty text-muted-foreground">
            This instance is now linked to your authenticated user.
          </p>
          <Button asChild className="mt-5 rounded-lg bg-primary text-primary-foreground shadow-xs hover:bg-primary/90">
            <Link to="/">Open board</Link>
          </Button>
        </div>
      </div>
    );
  }

  if (!sessionQuery.data) {
    return (
      <div className="mx-auto max-w-xl px-4 py-10 tabular-nums">
        <div className={cardClass}>
          <span className={`${pillBase} ${accentTone}`}>
            <span aria-hidden className="size-1.5 rounded-full bg-[var(--pw-token-accent)]" />
            Board claim
          </span>
          <h1 className="mt-3 text-lg font-semibold tracking-tight text-balance text-foreground">Sign in required</h1>
          <p role="status" aria-live="polite" className="mt-2 text-sm text-pretty text-muted-foreground">
            Sign in or create an account, then return to this page to claim Board ownership.
          </p>
          <Button asChild className="mt-5 rounded-lg bg-primary text-primary-foreground shadow-xs hover:bg-primary/90">
            <Link to={`/auth?next=${encodeURIComponent(currentPath)}`}>Sign in / Create account</Link>
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-xl px-4 py-10 tabular-nums">
      <div className={cardClass}>
        <span className={`${pillBase} ${warningTone}`}>
          <span aria-hidden className="size-1.5 rounded-full bg-[var(--pw-token-warning)]" />
          Ownership transfer
        </span>
        <h1 className="mt-3 text-xl font-semibold tracking-tight text-balance text-foreground">Claim Board ownership</h1>
        <p className="mt-2 text-sm text-pretty text-muted-foreground">
          This will promote your user to instance admin and migrate company ownership access from local trusted mode.
        </p>

        <div className={`mt-4 ${insetPanelClass}`}>
          <div className={eyebrowClass}>Privilege impact</div>
          <p>Your account will receive full instance-admin governance over companies, members, and runtime settings.</p>
        </div>

        <label
          htmlFor="board-claim-confirm"
          className="mt-4 flex cursor-pointer items-start gap-2.5 rounded-lg border border-border bg-background/60 p-3 text-xs leading-5 text-foreground"
        >
          <input
            id="board-claim-confirm"
            type="checkbox"
            checked={confirmed}
            onChange={(event) => setConfirmed(event.target.checked)}
            aria-describedby="board-claim-confirm-hint"
            className="mt-0.5 size-4 shrink-0 rounded border-border accent-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />
          <span className="text-pretty">이 계정에 인스턴스 최고 관리자 권한을 부여하는 것에 동의합니다</span>
        </label>
        <p id="board-claim-confirm-hint" className="mt-1.5 text-[11px] text-muted-foreground">
          권한 부여에 동의해야 소유권 클레임 버튼이 활성화됩니다.
        </p>

        {claimMutation.error && (
          <p role="alert" className={`mt-4 rounded-lg border px-3 py-2 text-sm ${dangerTone}`}>
            {getSafeBoardClaimError(claimMutation.error, "claim")}
          </p>
        )}

        <Button
          type="button"
          aria-live="polite"
          className="mt-5 rounded-lg bg-primary text-primary-foreground shadow-xs hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
          onClick={() => claimMutation.mutate()}
          disabled={!confirmed || claimMutation.isPending}
        >
          {claimMutation.isPending ? "Claiming…" : "Claim ownership"}
        </Button>
      </div>
    </div>
  );
}
