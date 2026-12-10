import type { CompanyUserSearchResult, PermissionKey } from "@paperwork/shared";
import { UserPlus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { AccessGrantInput, CompanyAccessMember } from "../../api/access";
import { PermissionChecklist } from "./PermissionChecklist";
import { getErrorMessage, memberDisplayName, shortId, type ScopeOptionItem } from "./utils";
import type { CompanyMemberRole } from "./useAccessSettingsController";

const MEMBER_ROLES: CompanyMemberRole[] = ["owner", "admin", "member", "viewer"];
const selectClass =
  "h-8 w-full rounded-md border border-input bg-card px-2 text-xs font-medium text-foreground outline-none transition-colors focus:border-ring focus:ring-2 focus:ring-ring/25 disabled:cursor-not-allowed disabled:opacity-55";

function memberRole(value: string | null): CompanyMemberRole {
  return value === "owner" || value === "admin" || value === "member" || value === "viewer" ? value : "member";
}

type AccessUsersViewProps = {
  members: CompanyAccessMember[];
  groupById: Map<string, { id: string; name: string }>;
  inheritedPermissionKeysByMemberId?: ReadonlyMap<string, ReadonlySet<string>>;
  inheritedPermissionKeys?: ReadonlySet<string>;
  disabled: boolean;
  onToggleGrant: (member: CompanyAccessMember, permissionKey: PermissionKey, checked: boolean) => void;
  onUpdateUserGrants?: (member: CompanyAccessMember, nextGrants: AccessGrantInput[]) => void;
  projects?: readonly ScopeOptionItem[];
  agents?: readonly ScopeOptionItem[];
  memberSearchQuery: string;
  onMemberSearchQueryChange: (value: string) => void;
  searchResults: CompanyUserSearchResult[];
  searchLoading: boolean;
  searchError: unknown;
  selectedUserId: string | null;
  onSelectUser: (userId: string) => void;
  addUserPending: boolean;
  onAddSelectedUser: () => void;
  memberLifecyclePending?: boolean;
  onMemberRoleChange?: (member: CompanyAccessMember, role: CompanyMemberRole) => void;
  onMemberStatusToggle?: (member: CompanyAccessMember) => void;
  onRemoveMember?: (member: CompanyAccessMember) => void;
};

export function AccessUsersView({
  members,
  groupById,
  inheritedPermissionKeysByMemberId,
  inheritedPermissionKeys,
  disabled,
  onToggleGrant,
  onUpdateUserGrants,
  projects,
  agents,
  memberSearchQuery,
  onMemberSearchQueryChange,
  searchResults,
  searchLoading,
  searchError,
  selectedUserId,
  onSelectUser,
  addUserPending,
  onAddSelectedUser,
  memberLifecyclePending = false,
  onMemberRoleChange,
  onMemberStatusToggle,
  onRemoveMember,
}: AccessUsersViewProps) {
  const lifecycleDisabled = disabled || memberLifecyclePending;
  return (
    <div className="space-y-4 tabular-nums" data-testid="access-users-view">
      <div className="space-y-2.5 rounded-lg border border-border bg-muted/60 p-3">
        <div className="flex flex-wrap items-end gap-2">
          <label className="min-w-0 flex-1 text-sm">
            <span className="mb-1.5 block text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">Add user</span>
            <Input
              className="h-8 min-w-0 rounded-md border-input bg-card text-foreground placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-ring/25"
              type="search"
              value={memberSearchQuery}
              placeholder="Search active users by name or email"
              onChange={(event) => onMemberSearchQueryChange(event.target.value)}
            />
          </label>
          <Button size="sm" className="h-8 bg-primary text-xs text-primary-foreground hover:bg-primary/90" onClick={onAddSelectedUser} disabled={disabled || addUserPending || !selectedUserId}>
            <UserPlus className="size-3.5" />
            {addUserPending ? "Adding..." : "Add"}
          </Button>
        </div>
        {memberSearchQuery.trim().length === 0 ? null : searchLoading ? (
          <div className="text-xs text-muted-foreground">Searching users...</div>
        ) : searchError ? (
          <div className="text-xs text-[var(--pw-token-danger-text)]">{getErrorMessage(searchError, "User search failed.")}</div>
        ) : searchResults.length === 0 ? (
          <div className="text-xs text-muted-foreground">No matching users available.</div>
        ) : (
          <div className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">
            {searchResults.map((user) => {
              const isSelected = selectedUserId === user.id;
              return (
                <button
                  key={user.id}
                  type="button"
                  className={`flex w-full items-center justify-between gap-3 px-3 py-2 text-left text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring ${isSelected ? "bg-[var(--pw-token-accent-soft)]" : "hover:bg-accent/60"}`}
                  aria-pressed={isSelected}
                  onClick={() => onSelectUser(user.id)}
                >
                  <span className="min-w-0">
                    <span className="block truncate font-medium text-foreground">{user.name || user.email || shortId(user.id)}</span>
                    <span className="block truncate text-xs text-muted-foreground">{user.email ?? shortId(user.id)}</span>
                  </span>
                  {isSelected && <span className="shrink-0 rounded-full border border-[var(--pw-token-accent)]/35 bg-[var(--pw-token-accent-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--pw-token-accent-text)]">Selected</span>}
                </button>
              );
            })}
          </div>
        )}
      </div>

      {members.length === 0 ? (
        <div className="rounded-lg border border-dashed border-border bg-muted/40 px-3 py-4 text-xs text-muted-foreground text-pretty">
          No human users have access to this company yet.
        </div>
      ) : (
        <div className="divide-y divide-border">
          {members.map((member) => {
            const isActive = member.status === "active";
            const role = memberRole(member.membershipRole);
            const canManageLifecycle = !!(onMemberRoleChange || onMemberStatusToggle || onRemoveMember);
            return (
              <div key={member.id} className="grid gap-3 py-3 first:pt-1 last:pb-0 md:grid-cols-[minmax(190px,260px)_minmax(0,1fr)]">
                <div className="min-w-0">
                  <div className="truncate text-sm font-semibold text-foreground">{memberDisplayName(member)}</div>
                  <div className="mt-0.5 truncate text-xs text-muted-foreground">{member.user?.email ?? shortId(member.principalId)}</div>
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    <span className="rounded-full border border-[var(--pw-token-accent)]/30 bg-[var(--pw-token-accent-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--pw-token-accent-text)]">{role}</span>
                    <span className={`rounded-full border px-2 py-0.5 text-[11px] font-medium ${isActive ? "border-[var(--pw-token-success)]/35 bg-[var(--pw-token-success-soft)] text-[var(--pw-token-success-text)]" : "border-[var(--pw-token-warning)]/35 bg-[var(--pw-token-warning-soft)] text-[var(--pw-token-warning-text)]"}`}>{member.status}</span>
                    {member.groupMemberships.length === 0 ? (
                      <span className="rounded-full border border-border bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">no groups</span>
                    ) : (
                      member.groupMemberships.map((membership) => (
                        <span key={membership.groupId} className="rounded-full border border-border bg-secondary px-2 py-0.5 text-[11px] font-medium text-secondary-foreground">
                          {groupById.get(membership.groupId)?.name ?? shortId(membership.groupId)}
                        </span>
                      ))
                    )}
                  </div>
                  {canManageLifecycle && (
                    <div className="mt-3 space-y-2 rounded-lg border border-border bg-muted/50 p-2.5">
                      <label className="block text-[10.5px] font-semibold uppercase tracking-wider text-muted-foreground">
                        Role
                        <select
                          aria-label={`Role for ${memberDisplayName(member)}`}
                          className={`${selectClass} mt-1`}
                          value={role}
                          disabled={lifecycleDisabled || !onMemberRoleChange}
                          onChange={(event) => onMemberRoleChange?.(member, event.target.value as CompanyMemberRole)}
                        >
                          {MEMBER_ROLES.map((option) => <option key={option} value={option}>{option}</option>)}
                        </select>
                      </label>
                      <div className="flex flex-wrap gap-1.5">
                        <Button type="button" size="sm" variant="outline" className="h-7 border-border bg-card px-2 text-[11px] text-foreground hover:bg-accent" disabled={lifecycleDisabled || !onMemberStatusToggle} onClick={() => onMemberStatusToggle?.(member)}>
                          {isActive ? "Suspend" : "Reactivate"}
                        </Button>
                        <Button type="button" size="sm" variant="outline" className="h-7 border-[var(--pw-token-danger)]/35 bg-card px-2 text-[11px] text-[var(--pw-token-danger-text)] hover:bg-[var(--pw-token-danger-soft)]" disabled={lifecycleDisabled || !onRemoveMember} onClick={() => onRemoveMember?.(member)}>
                          Remove
                        </Button>
                      </div>
                    </div>
                  )}
                </div>
                <PermissionChecklist
                  grants={member.grants}
                  inheritedKeys={inheritedPermissionKeysByMemberId?.get(member.id) ?? inheritedPermissionKeys}
                  disabled={disabled}
                  onToggle={(permissionKey, checked) => onToggleGrant(member, permissionKey, checked)}
                  onChangeGrants={onUpdateUserGrants ? (next) => onUpdateUserGrants(member, next) : undefined}
                  projects={projects}
                  agents={agents}
                />
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
