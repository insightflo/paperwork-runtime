import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";

export type ProviderAuthId = "claude" | "codex" | "pi" | "commandcode" | "devin";

export type LocalAuthEvidence =
  | "api_key_env_present"
  | "credential_file_present"
  | "managed_env_present"
  | "missing"
  | "probe_error";

export interface FileProbeMeta {
  exists: boolean;
  isSymlink: boolean;
  sizeBytes: number;
  mtimeEpochMs: number;
  inode: number;
}

export interface ProviderAuthStatus {
  provider: ProviderAuthId;
  evidence: LocalAuthEvidence;
  envVar?: string;
  credentialPath?: string;
  credentialMeta?: FileProbeMeta;
  errorPath?: string;
  auxiliaryPresent?: string[];
}

export interface LoginActionPlan {
  provider: ProviderAuthId;
  command: string;
  args: string[];
  interactive: boolean;
  notes: string[];
}

export interface ProviderAuthPanelProps {
  providers: ProviderAuthStatus[];
  loading?: boolean;
  error?: string | null;
  loginPlans?: Partial<Record<ProviderAuthId, LoginActionPlan>>;
  selectedLoginProvider?: ProviderAuthId | null;
  loginPlanLoadingProvider?: ProviderAuthId | null;
  onRefresh?: () => void;
  onRequestLoginPlan?: (provider: ProviderAuthId) => void;
}

const POSIX_SAFE_UNQUOTED = /^[A-Za-z0-9_./:@+-]+$/;

const POSIX_RESERVED_WORDS = new Set([
  "if", "then", "elif", "else", "fi", "for", "do", "done", "case", "esac",
  "while", "until", "in", "time", "!", "{", "}", "[[", "]]", "select",
  "function", "coproc",
]);

function shellToken(token: string, commandPosition: boolean): string {
  if (POSIX_SAFE_UNQUOTED.test(token) && !(commandPosition && POSIX_RESERVED_WORDS.has(token))) {
    return token;
  }
  return `'${token.replace(/'/g, `'\\''`)}'`;
}

export function formatShellCommand(command: string, args: string[]): string {
  return [command, ...args].map((token, index) => shellToken(token, index === 0)).join(" ");
}

const EVIDENCE_LABEL: Record<LocalAuthEvidence, string> = {
  api_key_env_present: "API key env detected (local)",
  credential_file_present: "Credential file detected (local)",
  managed_env_present: "Managed env detected (local)",
  missing: "No local credentials detected",
  probe_error: "Local probe error",
};

const EVIDENCE_BADGE: Record<LocalAuthEvidence, string> = {
  api_key_env_present:
    "border-[var(--pw-token-success)]/35 bg-[var(--pw-token-success-soft)] text-[var(--pw-token-success-text)]",
  credential_file_present:
    "border-[var(--pw-token-success)]/35 bg-[var(--pw-token-success-soft)] text-[var(--pw-token-success-text)]",
  managed_env_present:
    "border-[var(--pw-token-success)]/35 bg-[var(--pw-token-success-soft)] text-[var(--pw-token-success-text)]",
  missing:
    "border-border bg-muted text-muted-foreground",
  probe_error:
    "border-[var(--pw-token-warning)]/35 bg-[var(--pw-token-warning-soft)] text-[var(--pw-token-warning-text)]",
};

const EVIDENCE_DOT: Record<LocalAuthEvidence, string> = {
  api_key_env_present: "bg-[var(--pw-token-success)]",
  credential_file_present: "bg-[var(--pw-token-success)]",
  managed_env_present: "bg-[var(--pw-token-success)]",
  missing: "bg-muted-foreground/60",
  probe_error: "bg-[var(--pw-token-warning)]",
};

function ProviderRow({
  status,
  plan,
  planLoading,
  selectedLoginProvider,
  onRequestLoginPlan,
}: {
  status: ProviderAuthStatus;
  plan?: LoginActionPlan;
  planLoading: boolean;
  selectedLoginProvider: ProviderAuthId | null;
  onRequestLoginPlan?: (provider: ProviderAuthId) => void;
}) {
  const meta = status.credentialMeta;
  return (
    <li className="rounded-xl border border-border bg-background/70 p-3 transition-colors duration-150 hover:border-[var(--pw-token-border-strong)]">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-semibold text-foreground">{status.provider}</span>
        <Badge variant="outline" className={EVIDENCE_BADGE[status.evidence]}>
          <span aria-hidden className={`size-1.5 rounded-full ${EVIDENCE_DOT[status.evidence]}`} />
          {EVIDENCE_LABEL[status.evidence]}
        </Badge>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          className="ml-auto border border-[var(--pw-token-accent)]/35 bg-[var(--pw-token-accent-soft)] font-semibold text-[var(--pw-token-accent-text)] transition-colors hover:bg-[var(--pw-token-accent)]/20"
          disabled={!onRequestLoginPlan || planLoading}
          onClick={() => onRequestLoginPlan?.(status.provider)}
        >
          {planLoading ? "Preparing…" : "Login Command"}
        </Button>
      </div>
      <div className="mt-2 grid gap-1 break-all font-mono text-[11px] leading-4 text-muted-foreground tabular-nums">
        {status.envVar && <p>env: {status.envVar}</p>}
        {status.credentialPath && (
          <p>
            credential: {status.credentialPath}
            {meta ? ` (${meta.isSymlink ? "symlink · " : ""}${meta.sizeBytes} B)` : ""}
          </p>
        )}
        {status.errorPath && <p>error at: {status.errorPath}</p>}
      </div>
      {plan && plan.provider === selectedLoginProvider && (
        <div className="mt-3 rounded-lg border border-[var(--pw-token-accent)]/30 bg-[var(--pw-token-accent-soft)] p-3">
          <p className="text-xs font-medium text-muted-foreground text-pretty">
            Run in your terminal{plan.interactive ? " (interactive sign-in)" : ""}:
          </p>
          <code className="mt-2 block break-all rounded-md border border-border bg-card px-2 py-1.5 font-mono text-xs text-[var(--pw-token-accent-text)] tabular-nums">
            {formatShellCommand(plan.command, plan.args)}
          </code>
          {plan.notes.length > 0 && (
            <ul className="mt-2 list-disc pl-4 text-xs leading-5 text-muted-foreground text-pretty">
              {plan.notes.map((note) => (
                <li key={note}>{note}</li>
              ))}
            </ul>
          )}
        </div>
      )}
    </li>
  );
}

export function ProviderAuthPanel({
  providers,
  loading = false,
  error = null,
  loginPlans,
  selectedLoginProvider = null,
  loginPlanLoadingProvider = null,
  onRefresh,
  onRequestLoginPlan,
}: ProviderAuthPanelProps) {
  return (
    <section className="tactile-card rounded-xl border border-border bg-card p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-xs font-semibold uppercase tracking-wider text-foreground text-balance">Provider Auth</h2>
        <span className="text-xs text-muted-foreground text-pretty">
          Local evidence only — remote sign-in state is not verified.
        </span>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          className="ml-auto border border-border bg-background font-semibold text-muted-foreground transition-colors hover:border-[var(--pw-token-accent)]/35 hover:bg-accent hover:text-foreground"
          disabled={loading}
          onClick={onRefresh}
        >
          Refresh
        </Button>
      </div>
      {loading && (
        <p role="status" className="mt-3 flex items-center gap-2 text-sm text-muted-foreground">
          <span aria-hidden className="size-2 rounded-full bg-primary motion-safe:animate-pulse" />
          Checking local credentials…
        </p>
      )}
      {error ? (
        <p role="alert" className="mt-3 rounded-lg border border-[var(--pw-token-danger)]/35 bg-[var(--pw-token-danger-soft)] px-3 py-2 text-sm font-medium text-[var(--pw-token-danger-text)]">
          Provider auth status is currently unavailable.
        </p>
      ) : null}
      <ul className="mt-4 grid gap-2.5">
        {providers.map((status) => (
          <ProviderRow
            key={status.provider}
            status={status}
            plan={loginPlans?.[status.provider]}
            planLoading={loginPlanLoadingProvider === status.provider}
            selectedLoginProvider={selectedLoginProvider}
            onRequestLoginPlan={onRequestLoginPlan}
          />
        ))}
      </ul>
    </section>
  );
}
