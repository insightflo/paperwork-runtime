import { useMemo } from "react";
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

export function BoardClaimPage() {
  const queryClient = useQueryClient();
  const params = useParams();
  const [searchParams] = useSearchParams();
  const token = (params.token ?? "").trim();
  const code = (searchParams.get("code") ?? "").trim();
  const currentPath = useMemo(
    () => `/board-claim/${encodeURIComponent(token)}${code ? `?code=${encodeURIComponent(code)}` : ""}`,
    [token, code],
  );

  const sessionQuery = useQuery({
    queryKey: queryKeys.auth.session,
    queryFn: () => authApi.getSession(),
    retry: false,
  });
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
          <span className={`${pillBase} ${dangerTone}`}>
            Board claim
          </span>
          <p role="alert" className="mt-3 text-sm text-[var(--pw-token-danger-text)]">Invalid board claim URL.</p>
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
          <span className={`${pillBase} ${dangerTone}`}>
            Board claim
          </span>
          <h1 className="mt-3 text-lg font-semibold tracking-tight text-balance text-foreground">Claim challenge unavailable</h1>
          <p className="mt-2 text-sm text-pretty text-muted-foreground">
            {statusQuery.error instanceof Error ? statusQuery.error.message : "Challenge is invalid or expired."}
          </p>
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

        {claimMutation.error && (
          <p role="alert" className={`mt-4 rounded-lg border px-3 py-2 text-sm ${dangerTone}`}>
            {claimMutation.error instanceof Error ? claimMutation.error.message : "Failed to claim board ownership"}
          </p>
        )}

        <Button type="button" aria-live="polite"
          className="mt-5 rounded-lg bg-primary text-primary-foreground shadow-xs hover:bg-primary/90"
          onClick={() => claimMutation.mutate()}
          disabled={claimMutation.isPending}
        >
          {claimMutation.isPending ? "Claiming…" : "Claim ownership"}
        </Button>
      </div>
    </div>
  );
}
