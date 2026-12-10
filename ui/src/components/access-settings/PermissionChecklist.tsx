import { PERMISSION_KEYS, type PermissionKey } from "@paperwork/shared";
import type { AccessGrantInput } from "../../api/access";
import { ScopeGrantPicker } from "./ScopeGrantPicker";
import {
  addScopedGrant,
  hasGrant,
  PERMISSION_DESCRIPTIONS,
  PERMISSION_LABELS,
  removeScopedGrant,
  toggleGrant,
  type GrantLike,
  type ScopeOptionItem,
} from "./utils";

export function PermissionChecklist({
  grants,
  inheritedKeys,
  disabled,
  onToggle,
  onChangeGrants,
  projects,
  agents,
}: {
  grants: readonly GrantLike[] | undefined;
  inheritedKeys?: ReadonlySet<string>;
  disabled: boolean;
  onToggle?: (permissionKey: PermissionKey, checked: boolean) => void;
  onChangeGrants?: (nextGrants: AccessGrantInput[]) => void;
  projects?: readonly ScopeOptionItem[];
  agents?: readonly ScopeOptionItem[];
}) {
  const grantedCount = PERMISSION_KEYS.filter(
    (key) => hasGrant(grants, key) || Boolean(inheritedKeys?.has(key)),
  ).length;
  const totalCount = PERMISSION_KEYS.length;

  const handleToggle = (permissionKey: PermissionKey, checked: boolean) => {
    if (onChangeGrants) {
      onChangeGrants(toggleGrant(grants, permissionKey, checked));
      return;
    }
    onToggle?.(permissionKey, checked);
  };

  return (
    <div className="space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-medium text-muted-foreground">
          Toggle permissions granted to this principal
        </span>
        <span
          className={`inline-flex items-center rounded-full border px-2 py-0.5 font-mono text-[10.5px] font-semibold tabular-nums ${
            grantedCount > 0
              ? "border-[var(--pw-token-accent)]/30 bg-[var(--pw-token-accent-soft)] text-[var(--pw-token-accent-text)]"
              : "border-border bg-muted text-muted-foreground"
          }`}
        >
          {grantedCount}/{totalCount} granted
        </span>
      </div>
      <div className="grid gap-2 xl:grid-cols-2">
        {PERMISSION_KEYS.map((permissionKey) => {
          const checked = hasGrant(grants, permissionKey);
          const inherited = Boolean(inheritedKeys?.has(permissionKey));
          const highlighted = checked || inherited;
          const keyGrants = (grants ?? []).filter((grant) => grant.permissionKey === permissionKey);

          return (
            <div
              key={permissionKey}
              className={`min-w-0 rounded-lg border px-2.5 py-2 text-sm transition-colors ${
                disabled ? "opacity-60" : ""
              } ${
                highlighted
                  ? "border-[var(--pw-token-accent)]/40 bg-[var(--pw-token-accent-soft)]"
                  : "border-border bg-card hover:bg-accent/40"
              }`}
            >
              <label
                className={`flex min-h-6 items-start gap-2.5 ${
                  disabled ? "cursor-not-allowed" : "cursor-pointer"
                }`}
              >
                <input
                  className="mt-0.5 h-4 w-4 shrink-0 rounded border-input accent-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 focus-visible:ring-offset-1"
                  type="checkbox"
                  checked={checked}
                  disabled={disabled}
                  onChange={(event) => handleToggle(permissionKey, event.target.checked)}
                />
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-center gap-1.5 font-medium text-foreground">
                    <span>{PERMISSION_LABELS[permissionKey]}</span>
                    {inherited && (
                      <span
                        data-testid={`inherited-badge-${permissionKey}`}
                        className="inline-flex items-center rounded-full border border-[var(--pw-token-accent)]/35 bg-[var(--pw-token-accent-soft)] px-1.5 py-0.5 text-[10px] font-semibold leading-none text-[var(--pw-token-accent-text)]"
                      >
                        그룹 상속
                      </span>
                    )}
                  </span>
                  <span className="block text-xs text-muted-foreground">
                    {PERMISSION_DESCRIPTIONS[permissionKey]}
                  </span>
                </span>
              </label>

              {onChangeGrants && checked && (
                <ScopeGrantPicker
                  permissionKey={permissionKey}
                  grants={keyGrants}
                  projects={projects}
                  agents={agents}
                  disabled={disabled}
                  onAddScope={(scope) =>
                    onChangeGrants(addScopedGrant(grants, permissionKey, scope))
                  }
                  onRemoveScope={(scopeKey) =>
                    onChangeGrants(removeScopedGrant(grants, permissionKey, scopeKey))
                  }
                />
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
