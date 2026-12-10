import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useParams } from "@/lib/router";
import { accessApi } from "../api/access";
import { authApi } from "../api/auth";
import { healthApi } from "../api/health";
import { queryKeys } from "../lib/queryKeys";
import { Button } from "@/components/ui/button";
import { AGENT_ADAPTER_TYPES } from "@paperwork/shared";
import type { AgentAdapterType, JoinRequest } from "@paperwork/shared";

type JoinType = "human" | "agent";
const joinAdapterOptions: AgentAdapterType[] = [...AGENT_ADAPTER_TYPES];

const adapterLabels: Record<string, string> = {
  claude_local: "Claude (local)", codex_local: "Codex (local)",
  antigravity_local: "Antigravity (local)", gemini_local: "Gemini CLI (local)",
  opencode_local: "OpenCode (local)", commandcode_local: "Command Code (local)",
  cursor: "Cursor (local)", pi_local: "Pi (local)",
  process: "Process", http: "HTTP",
};

const ENABLED_INVITE_ADAPTERS = new Set([
  "claude_local", "codex_local", "antigravity_local", "gemini_local",
  "opencode_local", "cursor", "commandcode_local",
  "pi_local",
]);

const cardClass = "tactile-card rounded-xl border border-border bg-card p-6 text-card-foreground shadow-xs";
const eyebrowClass = "mb-1 text-[10.5px] font-semibold uppercase tracking-[0.14em] text-muted-foreground";
const insetPanelClass = "rounded-lg border border-border bg-muted/60 p-3.5 text-xs text-muted-foreground";
const fieldLabelClass = `block ${eyebrowClass}`;
const inputClass =
  "w-full rounded-lg border border-input bg-card px-3 py-2 text-sm text-foreground outline-none transition-colors placeholder:text-muted-foreground/70 focus:border-primary/60 focus:ring-2 focus:ring-ring/20";
const pillBase = "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[10.5px] font-semibold uppercase tracking-[0.14em]";
const dangerTone = "border-[var(--pw-token-danger)]/35 bg-[var(--pw-token-danger-soft)] text-[var(--pw-token-danger-text)]";
const successTone = "border-[var(--pw-token-success)]/35 bg-[var(--pw-token-success-soft)] text-[var(--pw-token-success-text)]";
const warningTone = "border-[var(--pw-token-warning)]/35 bg-[var(--pw-token-warning-soft)] text-[var(--pw-token-warning-text)]";
const accentTone = "border-[var(--pw-token-accent)]/35 bg-[var(--pw-token-accent-soft)] text-[var(--pw-token-accent-text)]";

function dateTime(value: string) {
  return new Date(value).toLocaleString();
}

function readNestedString(value: unknown, path: string[]): string | null {
  let current: unknown = value;
  for (const segment of path) {
    if (!current || typeof current !== "object") return null;
    current = (current as Record<string, unknown>)[segment];
  }
  return typeof current === "string" && current.trim().length > 0 ? current : null;
}

export function InviteLandingPage() {
  const queryClient = useQueryClient();
  const params = useParams();
  const token = (params.token ?? "").trim();
  const [joinType, setJoinType] = useState<JoinType>("human");
  const [agentName, setAgentName] = useState("");
  const [adapterType, setAdapterType] = useState<AgentAdapterType>("claude_local");
  const [capabilities, setCapabilities] = useState("");
  const [result, setResult] = useState<{ kind: "bootstrap" | "join"; payload: unknown } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const healthQuery = useQuery({ queryKey: queryKeys.health, queryFn: () => healthApi.get(), retry: false });
  const sessionQuery = useQuery({ queryKey: queryKeys.auth.session, queryFn: () => authApi.getSession(), retry: false });
  const inviteQuery = useQuery({
    queryKey: queryKeys.access.invite(token),
    queryFn: () => accessApi.getInvite(token),
    enabled: token.length > 0,
    retry: false,
  });

  const invite = inviteQuery.data;
  const allowedJoinTypes = invite?.allowedJoinTypes ?? "both";
  const availableJoinTypes = useMemo(() => {
    if (invite?.inviteType === "bootstrap_ceo") return ["human"] as JoinType[];
    if (allowedJoinTypes === "both") return ["human", "agent"] as JoinType[];
    return [allowedJoinTypes] as JoinType[];
  }, [invite?.inviteType, allowedJoinTypes]);

  useEffect(() => {
    if (!availableJoinTypes.includes(joinType)) {
      setJoinType(availableJoinTypes[0] ?? "human");
    }
  }, [availableJoinTypes, joinType]);

  const requiresAuthForHuman =
    joinType === "human" &&
    healthQuery.data?.deploymentMode === "authenticated" &&
    !sessionQuery.data;

  const acceptMutation = useMutation({
    mutationFn: async () => {
      if (!invite) throw new Error("Invite not found");
      if (invite.inviteType === "bootstrap_ceo" || joinType === "human") {
        return accessApi.acceptInvite(token, { requestType: "human" });
      }
      return accessApi.acceptInvite(token, {
        requestType: "agent",
        agentName: agentName.trim(),
        adapterType,
        capabilities: capabilities.trim() || null,
      });
    },
    onSuccess: async (payload) => {
      setError(null);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.auth.session }),
        queryClient.invalidateQueries({ queryKey: queryKeys.companies.all }),
        queryClient.invalidateQueries({ queryKey: ["access", "me"] }),
      ]);
      const asBootstrap = payload && typeof payload === "object" && "bootstrapAccepted" in (payload as Record<string, unknown>);
      setResult({ kind: asBootstrap ? "bootstrap" : "join", payload });
    },
    onError: (err) => setError(err instanceof Error ? err.message : "Failed to accept invite"),
  });

  if (!token) {
    return (
      <div className="mx-auto max-w-xl px-4 py-10 tabular-nums">
        <div className={cardClass}>
          <span className={`${pillBase} ${dangerTone}`}>Invite access</span>
          <p role="alert" className="mt-3 text-sm text-[var(--pw-token-danger-text)]">Invalid invite token.</p>
        </div>
      </div>
    );
  }

  if (inviteQuery.isLoading || healthQuery.isLoading || sessionQuery.isLoading) {
    return (
      <div className="mx-auto max-w-xl px-4 py-10 tabular-nums">
        <div role="status" aria-live="polite" className={`${cardClass} flex items-center gap-2.5 text-sm text-muted-foreground`}>
          <span aria-hidden className="size-2 animate-pulse rounded-full bg-primary" />
          Loading invite...
        </div>
      </div>
    );
  }

  if (inviteQuery.error || !invite) {
    return (
      <div className="mx-auto max-w-xl px-4 py-10 tabular-nums">
        <div role="alert" className={cardClass}>
          <span className={`${pillBase} ${dangerTone}`}>Invite access</span>
          <h1 className="mt-3 text-lg font-semibold tracking-tight text-balance text-foreground">Invite not available</h1>
          <p className="mt-2 text-sm text-pretty text-muted-foreground">This invite may be expired, revoked, or already used.</p>
        </div>
      </div>
    );
  }

  if (result?.kind === "bootstrap") {
    return (
      <div className="mx-auto max-w-xl px-4 py-10 tabular-nums">
        <div className={cardClass}>
          <span className={`${pillBase} ${successTone}`}>
            <span aria-hidden className="size-1.5 rounded-full bg-[var(--pw-token-success)]" />
            Bootstrap access
          </span>
          <h1 className="mt-3 text-lg font-semibold tracking-tight text-balance text-foreground">Bootstrap complete</h1>
          <p role="status" aria-live="polite" className="mt-2 text-sm text-pretty text-muted-foreground">
            The first instance admin is now configured. You can continue to the board.
          </p>
          <Button asChild className="mt-5 rounded-lg bg-primary text-primary-foreground shadow-xs hover:bg-primary/90">
            <Link to="/">Open board</Link>
          </Button>
        </div>
      </div>
    );
  }

  if (result?.kind === "join") {
    const payload = result.payload as JoinRequest & {
      autoApproved?: boolean;
      claimSecret?: string;
      claimApiKeyPath?: string;
      onboarding?: Record<string, unknown>;
      diagnostics?: Array<{ code: string; level: "info" | "warn"; message: string; hint?: string }>;
    };
    const isAutoApproved = payload.status === "approved" || payload.autoApproved === true;
    if (isAutoApproved) {
      return (
        <div className="mx-auto max-w-xl px-4 py-10 tabular-nums">
          <div className={cardClass}>
            <span className={`${pillBase} ${successTone}`}>
              <span aria-hidden className="size-1.5 rounded-full bg-[var(--pw-token-success)]" />
              워크스페이스 합류 완료
            </span>
            <h1 className="mt-3 text-lg font-semibold tracking-tight text-balance text-foreground">초대가 승인되었습니다</h1>
            <p role="status" aria-live="polite" className="mt-2 text-sm text-pretty text-muted-foreground">
              초대가 즉시 승인되어 워크스페이스에 합류했습니다!
            </p>
            <Button asChild className="mt-5 rounded-lg bg-primary text-primary-foreground shadow-xs hover:bg-primary/90">
              <Link to="/">워크스페이스로 이동</Link>
            </Button>
          </div>
        </div>
      );
    }
    const claimSecret = typeof payload.claimSecret === "string" ? payload.claimSecret : null;
    const claimApiKeyPath = typeof payload.claimApiKeyPath === "string" ? payload.claimApiKeyPath : null;
    const onboardingSkillUrl = readNestedString(payload.onboarding, ["skill", "url"]);
    const onboardingSkillPath = readNestedString(payload.onboarding, ["skill", "path"]);
    const onboardingInstallPath = readNestedString(payload.onboarding, ["skill", "installPath"]);
    const onboardingTextUrl = readNestedString(payload.onboarding, ["textInstructions", "url"]);
    const onboardingTextPath = readNestedString(payload.onboarding, ["textInstructions", "path"]);
    const diagnostics = Array.isArray(payload.diagnostics) ? payload.diagnostics : [];
    return (
      <div className="mx-auto max-w-xl px-4 py-10 tabular-nums">
        <div className={cardClass}>
          <span className={`${pillBase} ${warningTone}`}>
            <span aria-hidden className="size-1.5 rounded-full bg-[var(--pw-token-warning)]" />
            Join approval
          </span>
          <h1 className="mt-3 text-lg font-semibold tracking-tight text-balance text-foreground">Join request submitted</h1>
          <p role="status" aria-live="polite" className="mt-2 text-sm text-pretty text-muted-foreground">
            Your request is pending admin approval. You will not have access until approved.
          </p>
          <div className={`mt-4 ${insetPanelClass}`}>
            <div className={eyebrowClass}>Request ID</div>
            <div className="font-mono text-foreground">{payload.id}</div>
          </div>
          {claimSecret && claimApiKeyPath && (
            <div className={`mt-3 space-y-1 rounded-lg border p-3.5 text-xs ${warningTone}`}>
              <p className="mb-1 text-[10.5px] font-semibold uppercase tracking-[0.14em]">One-time claim secret (save now)</p>
              <p className="break-all font-mono text-foreground">{claimSecret}</p>
              <p className="break-all font-mono text-muted-foreground">POST {claimApiKeyPath}</p>
            </div>
          )}
          {(onboardingSkillUrl || onboardingSkillPath || onboardingInstallPath) && (
            <div className={`mt-3 space-y-1 ${insetPanelClass}`}>
              <p className={eyebrowClass}>Paperwork skill bootstrap</p>
              {onboardingSkillUrl && <p className="break-all font-mono text-foreground">GET {onboardingSkillUrl}</p>}
              {!onboardingSkillUrl && onboardingSkillPath && <p className="break-all font-mono text-foreground">GET {onboardingSkillPath}</p>}
              {onboardingInstallPath && <p className="break-all font-mono text-muted-foreground">Install to {onboardingInstallPath}</p>}
            </div>
          )}
          {(onboardingTextUrl || onboardingTextPath) && (
            <div className={`mt-3 space-y-1 ${insetPanelClass}`}>
              <p className={eyebrowClass}>Agent-readable onboarding text</p>
              {onboardingTextUrl && <p className="break-all font-mono text-foreground">GET {onboardingTextUrl}</p>}
              {!onboardingTextUrl && onboardingTextPath && <p className="break-all font-mono text-foreground">GET {onboardingTextPath}</p>}
            </div>
          )}
          {diagnostics.length > 0 && (
            <div className={`mt-3 space-y-2 ${insetPanelClass}`}>
              <p className={eyebrowClass}>Connectivity diagnostics</p>
              {diagnostics.map((diag) => (
                <div key={`${diag.code}:${diag.message}`} className="space-y-0.5">
                  <p className={diag.level === "warn" ? "font-medium text-[var(--pw-token-warning-text)]" : "text-[var(--pw-token-info-text)]"}>
                    [{diag.level}] {diag.message}
                  </p>
                  {diag.hint && <p className="break-all font-mono text-muted-foreground">{diag.hint}</p>}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-xl px-4 py-10 tabular-nums">
      <div className={cardClass}>
        <span className={`${pillBase} ${accentTone}`}>
          <span aria-hidden className="size-1.5 rounded-full bg-[var(--pw-token-accent)]" />
          {invite.inviteType === "bootstrap_ceo" ? "Bootstrap access" : "Invite intake"}
        </span>
        <h1 className="mt-3 text-xl font-semibold tracking-tight text-balance text-foreground">
          {invite.inviteType === "bootstrap_ceo" ? "Bootstrap your Paperwork instance" : "Join this Paperwork company"}
        </h1>
        <p className="mt-2 text-sm text-pretty text-muted-foreground">Invite expires {dateTime(invite.expiresAt)}.</p>

        {invite.inviteType !== "bootstrap_ceo" && (
          <div className="mt-5 inline-flex gap-1.5 rounded-lg border border-border bg-muted p-1">
            {availableJoinTypes.map((type) => (
              <button
                key={type}
                type="button" aria-pressed={joinType === type}
                onClick={() => setJoinType(type)}
                className={`rounded-md px-3 py-1.5 text-xs font-semibold transition-colors ${
                  joinType === type
                    ? "bg-primary text-primary-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                Join as {type}
              </button>
            ))}
          </div>
        )}

        {joinType === "agent" && invite.inviteType !== "bootstrap_ceo" && (
          <div className={`mt-4 space-y-3 ${insetPanelClass}`}>
            <label htmlFor="invite-agent-name" className="block text-sm">
              <span className={fieldLabelClass}>Agent name</span>
              <input
                id="invite-agent-name" className={inputClass}
                value={agentName}
                onChange={(event) => setAgentName(event.target.value)}
              />
            </label>
            <label htmlFor="invite-adapter-type" className="block text-sm">
              <span className={fieldLabelClass}>Adapter type</span>
              <select
                id="invite-adapter-type" className={inputClass}
                value={adapterType}
                onChange={(event) => setAdapterType(event.target.value as AgentAdapterType)}
              >
                {joinAdapterOptions.map((type) => (
                  <option key={type} value={type} disabled={!ENABLED_INVITE_ADAPTERS.has(type)}>
                    {adapterLabels[type] ?? type}{!ENABLED_INVITE_ADAPTERS.has(type) ? " (Coming soon)" : ""}
                  </option>
                ))}
              </select>
            </label>
            <label htmlFor="invite-capabilities" className="block text-sm">
              <span className={fieldLabelClass}>Capabilities (optional)</span>
              <textarea
                id="invite-capabilities" className={inputClass}
                rows={4}
                value={capabilities}
                onChange={(event) => setCapabilities(event.target.value)}
              />
            </label>
          </div>
        )}

        {requiresAuthForHuman && (
          <div aria-live="polite" className={`mt-4 rounded-lg border p-3.5 text-sm ${warningTone}`}>
            Sign in or create an account before submitting a human join request.
            <div className="mt-2.5">
              <Button asChild size="sm" variant="outline" className="rounded-lg border-[var(--pw-token-warning)]/40 bg-card text-[var(--pw-token-warning-text)] hover:bg-[var(--pw-token-warning-soft)]">
                <Link to={`/auth?next=${encodeURIComponent(`/invite/${token}`)}`}>Sign in / Create account</Link>
              </Button>
            </div>
          </div>
        )}

        {error && (
          <p role="alert" className={`mt-4 rounded-lg border px-3 py-2 text-sm ${dangerTone}`}>
            {error}
          </p>
        )}

        <Button type="button" aria-live="polite"
          className="mt-5 rounded-lg bg-primary text-primary-foreground shadow-xs hover:bg-primary/90"
          disabled={
            acceptMutation.isPending ||
            (joinType === "agent" && invite.inviteType !== "bootstrap_ceo" && agentName.trim().length === 0) ||
            requiresAuthForHuman
          }
          onClick={() => acceptMutation.mutate()}
        >
          {acceptMutation.isPending
            ? "Submitting…"
            : invite.inviteType === "bootstrap_ceo"
              ? "Accept bootstrap invite"
              : "Submit join request"}
        </Button>
      </div>
    </div>
  );
}
