import { useState } from "react";
import {
  toPermissionScopeKey,
  type PermissionKey,
  type PermissionScope,
  type PermissionScopeKind,
} from "@paperwork/shared";
import { X } from "lucide-react";
import {
  formatScopeBadge,
  grantScopeKey,
  type GrantLike,
  type ScopeOptionItem,
} from "./utils";

const SELECT_CLASS =
  "h-7 min-w-0 max-w-full rounded-md border border-input bg-card px-2 text-xs text-foreground outline-none transition-colors focus:border-ring focus:ring-2 focus:ring-ring/25 disabled:cursor-not-allowed disabled:opacity-55";

function chipToneClass(scope: PermissionScope | null | undefined): string {
  if (!scope || scope.kind === "company") {
    return "border-border bg-muted text-foreground";
  }
  if (scope.kind === "project") {
    return "border-[var(--pw-token-accent)]/35 bg-[var(--pw-token-accent-soft)] text-[var(--pw-token-accent-text)]";
  }
  return "border-[var(--pw-token-success)]/35 bg-[var(--pw-token-success-soft)] text-[var(--pw-token-success-text)]";
}

export function ScopeGrantPicker({
  permissionKey,
  grants,
  projects = [],
  agents = [],
  disabled,
  onAddScope,
  onRemoveScope,
}: {
  permissionKey: PermissionKey;
  grants: readonly GrantLike[];
  projects?: readonly ScopeOptionItem[];
  agents?: readonly ScopeOptionItem[];
  disabled: boolean;
  onAddScope: (scope: PermissionScope | null) => void;
  onRemoveScope: (scopeKey: string) => void;
}) {
  const [kind, setKind] = useState<PermissionScopeKind>("company");
  const [selectedId, setSelectedId] = useState("");

  const scopedGrants = grants.filter((grant) => grant.permissionKey === permissionKey);
  const targetOptions = kind === "project" ? projects : kind === "agent_subtree" ? agents : [];
  const effectiveTargetId = targetOptions.some((item) => item.id === selectedId)
    ? selectedId
    : (targetOptions[0]?.id ?? "");

  const needsTarget = kind !== "company";
  const targetMissing = needsTarget && !effectiveTargetId;
  const candidateScope: PermissionScope | null =
    kind === "company"
      ? null
      : kind === "project"
        ? (effectiveTargetId ? { kind: "project", projectId: effectiveTargetId } : null)
        : (effectiveTargetId ? { kind: "agent_subtree", rootAgentId: effectiveTargetId } : null);
  const candidateKey = toPermissionScopeKey(candidateScope);
  const alreadyAdded = !targetMissing && scopedGrants.some((grant) => grantScopeKey(grant) === candidateKey);
  const canAdd = !disabled && !targetMissing && !alreadyAdded;

  const handleKindChange = (nextKind: PermissionScopeKind) => {
    setKind(nextKind);
    if (nextKind === "project") setSelectedId(projects[0]?.id ?? "");
    else if (nextKind === "agent_subtree") setSelectedId(agents[0]?.id ?? "");
    else setSelectedId("");
  };

  const handleAdd = () => {
    if (!canAdd) return;
    onAddScope(candidateScope);
  };

  return (
    <div
      className="mt-2 space-y-2 border-t border-border/70 pt-2"
      data-testid={`scope-grant-picker-${permissionKey}`}
    >
      {scopedGrants.length > 0 && (
        <div className="flex flex-wrap gap-1.5 min-w-0">
          {scopedGrants.map((grant) => {
            const scopeKey = grantScopeKey(grant);
            const badgeLabel = formatScopeBadge(grant.scope, { projects, agents });
            return (
              <span
                key={scopeKey}
                data-testid={`scope-chip-${permissionKey}-${scopeKey}`}
                className={`inline-flex max-w-full items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium leading-tight ${chipToneClass(grant.scope)}`}
              >
                <span className="truncate">{badgeLabel}</span>
                <button
                  type="button"
                  disabled={disabled}
                  aria-label={`${badgeLabel} 범위 제거`}
                  onClick={() => onRemoveScope(scopeKey)}
                  className="inline-flex size-4 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-background/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <X className="size-3" aria-hidden="true" />
                </button>
              </span>
            );
          })}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-1.5 min-w-0">
        <select
          aria-label="범위 유형"
          value={kind}
          disabled={disabled}
          onChange={(event) => handleKindChange(event.target.value as PermissionScopeKind)}
          className={SELECT_CLASS}
        >
          <option value="company">회사 전체</option>
          <option value="project">특정 프로젝트</option>
          <option value="agent_subtree">조직 하위 트리 (에이전트 이하)</option>
        </select>

        {kind === "project" && (
          <select
            aria-label="대상 프로젝트"
            value={effectiveTargetId}
            disabled={disabled || projects.length === 0}
            onChange={(event) => setSelectedId(event.target.value)}
            className={`${SELECT_CLASS} flex-1`}
          >
            {projects.length === 0 ? (
              <option value="">선택 가능한 프로젝트 없음</option>
            ) : (
              projects.map((project) => (
                <option key={project.id} value={project.id}>
                  {project.name}
                </option>
              ))
            )}
          </select>
        )}

        {kind === "agent_subtree" && (
          <select
            aria-label="대상 에이전트"
            value={effectiveTargetId}
            disabled={disabled || agents.length === 0}
            onChange={(event) => setSelectedId(event.target.value)}
            className={`${SELECT_CLASS} flex-1`}
          >
            {agents.length === 0 ? (
              <option value="">선택 가능한 에이전트 없음</option>
            ) : (
              agents.map((agent) => (
                <option key={agent.id} value={agent.id}>
                  {agent.name}
                </option>
              ))
            )}
          </select>
        )}

        <button
          type="button"
          disabled={!canAdd}
          onClick={handleAdd}
          className="inline-flex h-7 shrink-0 items-center justify-center rounded-md border border-border bg-card px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
        >
          + 범위 추가
        </button>
      </div>
    </div>
  );
}
