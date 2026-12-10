import { createContext, useContext, useEffect, useState } from "react";
import type { PermissionKey } from "@paperwork/shared";
import { Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { AccessGrantInput, CompanyAccessMember, PermissionGroup, PermissionGroupDetail } from "../../api/access";
import { PermissionChecklist } from "./PermissionChecklist";
import { getErrorMessage, memberDisplayName, shortId, type ScopeOptionItem } from "./utils";

export type AccessGroupScopeContextValue = {
  onUpdateGroupGrants?: (group: PermissionGroup, nextGrants: AccessGrantInput[]) => void;
  projects?: readonly ScopeOptionItem[];
  agents?: readonly ScopeOptionItem[];
};

export const AccessGroupScopeContext = createContext<AccessGroupScopeContextValue>({});

const TACTILE_INPUT =
  "min-w-0 rounded-lg border border-input bg-card px-2.5 py-1.5 text-sm text-foreground outline-none transition-colors placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring/25";

const TACTILE_CHECKBOX =
  "size-4 shrink-0 rounded border-input accent-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 focus-visible:ring-offset-1";

export function AccessGroupDetail({
  group,
  detail,
  detailLoading,
  detailError,
  members,
  editingName,
  editingDescription,
  disabled,
  onEditingNameChange,
  onEditingDescriptionChange,
  onSaveGroup,
  onToggleStatus,
  onDeleteGroup,
  onToggleMember,
  onToggleGrant,
  onUpdateGroupGrants,
  projects,
  agents,
}: {
  group: PermissionGroup | null;
  detail: PermissionGroupDetail | null;
  detailLoading: boolean;
  detailError: unknown;
  members: CompanyAccessMember[];
  editingName: string;
  editingDescription: string;
  disabled: boolean;
  onEditingNameChange: (value: string) => void;
  onEditingDescriptionChange: (value: string) => void;
  onSaveGroup: () => void;
  onToggleStatus: (status: "active" | "suspended") => void;
  onDeleteGroup: () => void;
  onToggleMember: (userId: string, checked: boolean) => void;
  onToggleGrant: (permissionKey: PermissionKey, checked: boolean) => void;
  onUpdateGroupGrants?: (group: PermissionGroup, nextGrants: AccessGrantInput[]) => void;
  projects?: readonly ScopeOptionItem[];
  agents?: readonly ScopeOptionItem[];
}) {
  const [confirmDelete, setConfirmDelete] = useState(false);
  const scopeCtx = useContext(AccessGroupScopeContext);
  const handleUpdateGroupGrants = onUpdateGroupGrants ?? scopeCtx.onUpdateGroupGrants;
  const resolvedProjects = projects ?? scopeCtx.projects;
  const resolvedAgents = agents ?? scopeCtx.agents;

  useEffect(() => {
    setConfirmDelete(false);
  }, [group?.id]);

  if (!group) {
    return (
      <div className="text-sm text-muted-foreground">
        Select a group to manage members and inherited permissions.
      </div>
    );
  }

  const memberIds = new Set(detail?.members.map((member) => member.userId) ?? []);
  const groupDirty =
    editingName.trim() !== group.name ||
    editingDescription.trim() !== (group.description ?? "");
  const isActive = group.status === "active";

  return (
    <div className="space-y-4 lg:border-l lg:border-border lg:pl-4" data-testid="access-group-detail">
      <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
        <input
          className={TACTILE_INPUT}
          type="text"
          value={editingName}
          placeholder="Group name"
          disabled={disabled}
          onChange={(event) => onEditingNameChange(event.target.value)}
        />
        <input
          className={TACTILE_INPUT}
          type="text"
          value={editingDescription}
          placeholder="Description"
          disabled={disabled}
          onChange={(event) => onEditingDescriptionChange(event.target.value)}
        />
        <Button
          size="sm"
          onClick={onSaveGroup}
          disabled={disabled || !editingName.trim() || !groupDirty}
          className="bg-primary text-primary-foreground hover:bg-primary/90"
        >
          Save
        </Button>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
        <label
          className={`inline-flex items-center gap-2 rounded-lg border px-2.5 py-1.5 text-sm transition-colors ${
            disabled ? "cursor-not-allowed opacity-60" : "cursor-pointer"
          } ${
            isActive
              ? "border-[var(--pw-token-success)]/35 bg-[var(--pw-token-success-soft)] text-foreground"
              : "border-border bg-muted/60 text-muted-foreground"
          }`}
        >
          <input
            type="checkbox"
            className={TACTILE_CHECKBOX}
            checked={isActive}
            disabled={disabled}
            onChange={(event) => onToggleStatus(event.target.checked ? "active" : "suspended")}
          />
          <span>Active group</span>
          <span
            className={`rounded-full px-1.5 py-px font-mono text-[10px] font-semibold uppercase ${
              isActive
                ? "bg-[var(--pw-token-success-soft)] text-[var(--pw-token-success-text)]"
                : "bg-muted text-muted-foreground"
            }`}
          >
            {isActive ? "Active" : "Suspended"}
          </span>
        </label>
        {confirmDelete ? (
          <div className="flex items-center gap-1.5">
            <span className="text-xs text-destructive">Delete “{group.name}”?</span>
            <Button
              size="sm"
              variant="destructive"
              onClick={() => {
                setConfirmDelete(false);
                onDeleteGroup();
              }}
              disabled={disabled}
            >
              Confirm delete
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() => setConfirmDelete(false)}
              disabled={disabled}
            >
              Cancel
            </Button>
          </div>
        ) : (
          <Button
            size="sm"
            variant="outline"
            onClick={() => setConfirmDelete(true)}
            disabled={disabled}
            className="border-destructive/35 text-destructive hover:bg-destructive/10 hover:text-destructive"
          >
            <Trash2 className="h-3.5 w-3.5" />
            Delete
          </Button>
        )}
      </div>

      {detailLoading && (
        <div className="text-sm text-muted-foreground">Loading group details...</div>
      )}
      {Boolean(detailError) && (
        <div className="text-sm text-destructive">
          {getErrorMessage(detailError, "Failed to load group details.")}
        </div>
      )}
      {!detailLoading && !detailError && (
        <div className="grid gap-4">
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                Members
              </div>
              <span className="rounded-full border border-border bg-muted px-2 py-0.5 font-mono text-[10.5px] font-semibold tabular-nums text-muted-foreground">
                {memberIds.size}/{members.length}
              </span>
            </div>
            {members.length === 0 ? (
              <div className="text-sm text-muted-foreground">No users can be added yet.</div>
            ) : (
              <div className="grid gap-1.5">
                {members.map((member) => {
                  const checked = memberIds.has(member.principalId);
                  return (
                    <label
                      key={member.id}
                      className={`flex min-h-10 items-center justify-between gap-3 rounded-lg border px-2.5 py-2 text-sm transition-colors ${
                        disabled ? "cursor-not-allowed opacity-60" : "cursor-pointer"
                      } ${
                        checked
                          ? "border-[var(--pw-token-accent)]/40 bg-[var(--pw-token-accent-soft)]"
                          : "border-border bg-card hover:bg-accent/40"
                      }`}
                    >
                      <span className="min-w-0">
                        <span className="block truncate font-medium text-foreground">
                          {memberDisplayName(member)}
                        </span>
                        <span className="block truncate text-xs text-muted-foreground">
                          {member.user?.email ?? shortId(member.principalId)}
                        </span>
                      </span>
                      <input
                        type="checkbox"
                        className={TACTILE_CHECKBOX}
                        checked={checked}
                        disabled={disabled}
                        onChange={(event) => onToggleMember(member.principalId, event.target.checked)}
                      />
                    </label>
                  );
                })}
              </div>
            )}
          </div>
          <div className="space-y-2">
            <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
              Group permissions
            </div>
            <PermissionChecklist
              grants={detail?.grants ?? []}
              disabled={disabled || !detail}
              onToggle={onToggleGrant}
              onChangeGrants={
                handleUpdateGroupGrants ? (next) => handleUpdateGroupGrants(group, next) : undefined
              }
              projects={resolvedProjects}
              agents={resolvedAgents}
            />
          </div>
        </div>
      )}
    </div>
  );
}
