import { useEffect, useMemo, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Copy, KeyRound, Link2, Mail, MonitorSmartphone, ShieldCheck, Users, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { authApi, authErrorMessage } from "../../api/auth";
import { AccessGroupScopeContext } from "./AccessGroupDetail";
import { AccessGroupsView } from "./AccessGroupsView";
import { AccessUsersView } from "./AccessUsersView";
import { MyPermissionsCard } from "./MyPermissionsCard";
import { getErrorMessage, shortId } from "./utils";
import { useAccessSettingsController, type AccessSettingsTab, type CompanyInvite, type CreatedHumanInvite, type HumanInviteRole } from "./useAccessSettingsController";

const tabTriggerClass =
  "flex-none gap-1.5 px-2.5 text-xs font-semibold text-muted-foreground hover:text-foreground data-[state=active]:text-foreground data-[state=active]:after:bg-[var(--pw-token-accent)]";
const panelClass = "rounded-lg border border-border bg-background p-3";
const rowClass = "rounded-lg border border-border bg-card px-3 py-2.5";
const inputClass =
  "h-9 w-full rounded-md border border-input bg-card px-2.5 text-sm text-foreground outline-none transition-colors placeholder:text-muted-foreground focus:border-ring focus:ring-2 focus:ring-ring/25";
const dangerBtnClass =
  "h-7 border-destructive/35 bg-card px-2 text-[11px] text-destructive hover:bg-destructive/10";
const alertClass =
  "mt-3 rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-2 text-xs text-destructive";
const AUTH_SESSIONS_KEY = ["auth", "sessions"] as const;
const AUTH_SESSION_KEY = ["auth", "session"] as const;
const HUMAN_INVITE_ROLES: HumanInviteRole[] = ["member", "viewer", "admin"];

function formatDateTime(value: string | null) {
  if (!value) return "unknown";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function inviteIsActive(invite: CompanyInvite) {
  if (invite.revokedAt || invite.acceptedAt) return false;
  if (!invite.expiresAt) return true;
  const expiry = new Date(invite.expiresAt).getTime();
  return Number.isNaN(expiry) || expiry > Date.now();
}

function InvitesPanel({
  invites, loading, error, retry, revoking, onRevoke, creating, createdInvite, onCreateHumanInvite, onDismissCreatedInvite,
}: {
  invites: CompanyInvite[]; loading: boolean; error: unknown; retry: () => void; revoking: boolean;
  onRevoke: (inviteId: string) => void; creating: boolean; createdInvite: CreatedHumanInvite | null;
  onCreateHumanInvite: (role: HumanInviteRole) => void; onDismissCreatedInvite: () => void;
}) {
  const [inviteRole, setInviteRole] = useState<HumanInviteRole>("member");
  const [copied, setCopied] = useState(false);
  const activeInvites = invites.filter(inviteIsActive);

  useEffect(() => { setCopied(false); }, [createdInvite?.id]);

  async function copyInviteUrl() {
    if (!createdInvite) return;
    try {
      await navigator.clipboard.writeText(createdInvite.url);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  }

  return (
    <div className="space-y-3 tabular-nums">
      <div className={panelClass} data-testid="create-human-invite-bar">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="min-w-0">
            <h3 className="flex items-center gap-1.5 text-sm font-semibold text-foreground text-balance">
              <Link2 className="size-3.5 text-[var(--pw-token-accent)]" aria-hidden="true" />
              새 팀원 초대 생성
            </h3>
            <p className="mt-0.5 text-xs text-muted-foreground text-pretty">
              부여할 기본 역할을 선택해 1회용 팀원 초대 링크를 생성합니다.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="초대 역할"
              className="h-8 rounded-md border border-input bg-card px-2.5 text-xs font-medium text-foreground outline-none transition-colors focus:border-ring focus:ring-2 focus:ring-ring/25 disabled:cursor-not-allowed disabled:opacity-55"
              value={inviteRole}
              disabled={creating}
              onChange={(event) => setInviteRole(event.target.value as HumanInviteRole)}
            >
              {HUMAN_INVITE_ROLES.map((role) => <option key={role} value={role}>{role}</option>)}
            </select>
            <Button type="button" size="sm" className="h-8 bg-primary px-3 text-xs text-primary-foreground hover:bg-primary/90" disabled={creating} onClick={() => onCreateHumanInvite(inviteRole)}>
              <Link2 className="size-3.5" aria-hidden="true" />{creating ? "생성 중..." : "초대 링크 생성"}
            </Button>
          </div>
        </div>
        {createdInvite && (
          <div data-testid="created-human-invite-banner" className="mt-3 rounded-lg border border-[var(--pw-token-accent)]/35 bg-[var(--pw-token-accent-soft)] px-3 py-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5 text-xs font-semibold text-[var(--pw-token-accent-text)]">
                <span>1회용 초대 링크 (지금 복사하세요)</span>
                <span className="rounded-full border border-[var(--pw-token-accent)]/30 bg-card px-1.5 py-0.5 text-[10px] font-medium">{createdInvite.membershipRole}</span>
              </div>
              <button type="button" aria-label="초대 링크 배너 닫기" className="rounded p-0.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground" onClick={onDismissCreatedInvite}>
                <X className="size-3.5" aria-hidden="true" />
              </button>
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <code className="min-w-0 flex-1 truncate rounded-md border border-border bg-card px-2.5 py-1.5 font-mono text-xs text-foreground select-all">{createdInvite.url}</code>
              <Button type="button" size="sm" variant="outline" className="h-8 shrink-0 border-[var(--pw-token-accent)]/35 bg-card px-2.5 text-xs text-[var(--pw-token-accent-text)] hover:bg-muted" onClick={() => void copyInviteUrl()}>
                {copied ? <Check className="size-3.5" aria-hidden="true" /> : <Copy className="size-3.5" aria-hidden="true" />}{copied ? "Copied" : "Copy"}
              </Button>
            </div>
          </div>
        )}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="flex items-center gap-1.5 text-sm font-semibold text-foreground text-balance">
            <Mail className="size-3.5 text-[var(--pw-token-accent)]" aria-hidden="true" />Active invites
          </h3>
          <p className="mt-0.5 text-xs text-muted-foreground">Open company invitations and their expiry times.</p>
        </div>
        <span className="rounded-full border border-[var(--pw-token-accent)]/25 bg-[var(--pw-token-accent-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--pw-token-accent-text)]">
          {activeInvites.length} active
        </span>
      </div>
      {loading ? <div className={`${panelClass} text-xs text-muted-foreground`}>Loading invites...</div> : error ? (
        <div className={`${panelClass} flex flex-wrap items-center justify-between gap-2 border-destructive/30 text-xs`}>
          <span className="text-destructive">Invites failed to load: {getErrorMessage(error, "Request failed.")}</span>
          <Button type="button" size="sm" variant="outline" className="h-7 text-xs" onClick={retry}>Retry</Button>
        </div>
      ) : activeInvites.length === 0 ? (
        <div className={`${panelClass} border-dashed text-xs text-muted-foreground`}>No active invites for this company.</div>
      ) : (
        <div className="space-y-2">
          {activeInvites.map((invite) => (
            <div key={invite.id} className={rowClass}>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5 text-sm font-medium text-foreground">
                    <span>{invite.inviteType === "bootstrap_ceo" ? "Bootstrap CEO invite" : "Company invite"}</span>
                    <span className="rounded-full border border-border bg-muted/60 px-1.5 py-0.5 text-[10.5px] font-medium text-muted-foreground">{invite.allowedJoinTypes}</span>
                  </div>
                  <div className="mt-1 text-xs text-muted-foreground">Expires {formatDateTime(invite.expiresAt)} <span className="font-mono text-[10.5px]">#{shortId(invite.id)}</span></div>
                  {invite.inviteMessage && <div className="mt-1 truncate text-xs text-muted-foreground">{invite.inviteMessage}</div>}
                </div>
                <Button type="button" size="sm" variant="outline" className={dangerBtnClass} disabled={revoking} onClick={() => onRevoke(invite.id)}>Revoke</Button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function SecurityPanel() {
  const queryClient = useQueryClient();
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [revokeOthersAfterChange, setRevokeOthersAfterChange] = useState(true);
  const [formError, setFormError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const sessionsQuery = useQuery({ queryKey: AUTH_SESSIONS_KEY, queryFn: () => authApi.listSessions(), retry: false });
  const currentSessionQuery = useQuery({ queryKey: AUTH_SESSION_KEY, queryFn: () => authApi.getSession(), retry: false });
  const invalidateSessions = () => void queryClient.invalidateQueries({ queryKey: AUTH_SESSIONS_KEY });
  const revokeSessionMutation = useMutation({ mutationFn: (sessionId: string) => authApi.revokeSession(sessionId), onSuccess: invalidateSessions });
  const revokeOthersMutation = useMutation({ mutationFn: () => authApi.revokeOtherSessions(), onSuccess: invalidateSessions });
  const changePasswordMutation = useMutation({
    mutationFn: authApi.changePassword,
    onSuccess: () => {
      setCurrentPassword(""); setNewPassword(""); setConfirmPassword(""); setFormError(null);
      setNotice("Password updated. Other devices were signed out when requested.");
      invalidateSessions();
    },
  });
  const sessions = useMemo(() => (sessionsQuery.data ?? []).map((session) => ({
    ...session,
    current: session.current || session.id === currentSessionQuery.data?.session.id,
  })), [sessionsQuery.data, currentSessionQuery.data?.session.id]);
  const otherSessionCount = sessions.filter((session) => !session.current).length;
  const sessionActionError = revokeSessionMutation.error ?? revokeOthersMutation.error;
  const passwordError = formError ?? (changePasswordMutation.error ? authErrorMessage(changePasswordMutation.error, "Unable to change password.") : null);
  const submitPasswordChange = (event: FormEvent) => {
    event.preventDefault();
    setNotice(null);
    if (!currentPassword || !newPassword || !confirmPassword) return setFormError("Please fill in all password fields.");
    if (newPassword.length < 10) return setFormError("New password must be at least 10 characters.");
    if (newPassword !== confirmPassword) return setFormError("Passwords do not match.");
    setFormError(null);
    changePasswordMutation.mutate({ currentPassword, newPassword, revokeOtherSessions: revokeOthersAfterChange });
  };

  return (
    <div className="space-y-4 tabular-nums">
      <section className={panelClass}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="flex items-center gap-1.5 text-sm font-semibold text-foreground text-balance">
              <MonitorSmartphone className="size-3.5 text-[var(--pw-token-accent)]" aria-hidden="true" />Active sessions
            </h3>
            <p className="mt-0.5 text-xs text-muted-foreground">Review signed-in devices and revoke access you do not recognize.</p>
          </div>
          <Button type="button" size="sm" variant="outline" className="h-7 border-border bg-card text-[11px] text-foreground" disabled={revokeOthersMutation.isPending || otherSessionCount === 0} onClick={() => revokeOthersMutation.mutate()}>Sign out other devices</Button>
        </div>
        {sessionActionError && <p role="alert" className={alertClass}>{authErrorMessage(sessionActionError, "Session action failed.")}</p>}
        <div className="mt-3 space-y-2">
          {sessionsQuery.isLoading ? <div className="text-xs text-muted-foreground">Loading sessions...</div> : sessionsQuery.error ? (
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="text-destructive">Sessions failed to load: {authErrorMessage(sessionsQuery.error, "Request failed.")}</span>
              <Button type="button" size="sm" variant="outline" className="h-7 text-xs" onClick={() => void sessionsQuery.refetch()}>Retry</Button>
            </div>
          ) : sessions.length === 0 ? <div className="text-xs text-muted-foreground">No active sessions were returned.</div> : sessions.map((session) => (
            <div key={session.id} className={rowClass}>
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5 text-xs font-semibold text-foreground">
                    <span>{session.current ? "This device" : "Signed-in device"}</span>
                    {session.current && <span className="rounded-full border border-[var(--pw-token-success)]/30 bg-[var(--pw-token-success-soft)] px-1.5 py-0.5 text-[10px] font-semibold uppercase text-[var(--pw-token-success-text)]">Current</span>}
                  </div>
                  <div className="mt-1 text-[11px] text-muted-foreground">IP {session.ipAddress ?? "unknown"} · Expires {formatDateTime(session.expiresAt)}</div>
                  <div className="mt-0.5 truncate text-[11px] text-muted-foreground" title={session.userAgent ?? undefined}>{session.userAgent ?? "User-Agent unknown"}</div>
                </div>
                {!session.current && <Button type="button" size="sm" variant="outline" className={dangerBtnClass} disabled={revokeSessionMutation.isPending} onClick={() => revokeSessionMutation.mutate(session.id)}>Revoke</Button>}
              </div>
            </div>
          ))}
        </div>
      </section>
      <form className={panelClass} onSubmit={submitPasswordChange}>
        <h3 className="flex items-center gap-1.5 text-sm font-semibold text-foreground text-balance">
          <KeyRound className="size-3.5 text-[var(--pw-token-accent)]" aria-hidden="true" />Change password
        </h3>
        <p className="mt-0.5 text-xs text-muted-foreground">Use at least 10 characters. Optionally sign out other devices after the change.</p>
        <div className="mt-3 grid gap-3 md:grid-cols-3">
          <label className="text-[10.5px] font-semibold uppercase text-muted-foreground">Current<input className={`${inputClass} mt-1`} type="password" value={currentPassword} onChange={(event) => setCurrentPassword(event.target.value)} autoComplete="current-password" /></label>
          <label className="text-[10.5px] font-semibold uppercase text-muted-foreground">New<input className={`${inputClass} mt-1`} type="password" value={newPassword} onChange={(event) => setNewPassword(event.target.value)} autoComplete="new-password" minLength={10} /></label>
          <label className="text-[10.5px] font-semibold uppercase text-muted-foreground">Confirm<input className={`${inputClass} mt-1`} type="password" value={confirmPassword} onChange={(event) => setConfirmPassword(event.target.value)} autoComplete="new-password" minLength={10} /></label>
        </div>
        <label className="mt-3 flex items-center gap-2 text-xs text-muted-foreground"><input type="checkbox" className="size-3.5 rounded border-input accent-primary" checked={revokeOthersAfterChange} onChange={(event) => setRevokeOthersAfterChange(event.target.checked)} />Sign out other devices after changing password</label>
        {passwordError && <p role="alert" className={alertClass}>{passwordError}</p>}
        {notice && <p role="status" className="mt-3 rounded-md border border-[var(--pw-token-success)]/30 bg-[var(--pw-token-success-soft)] px-2.5 py-2 text-xs text-[var(--pw-token-success-text)]">{notice}</p>}
        <Button type="submit" className="mt-3 h-8 bg-primary text-xs text-primary-foreground hover:bg-primary/90" disabled={changePasswordMutation.isPending}>{changePasswordMutation.isPending ? "Updating..." : "Update password"}</Button>
      </form>
    </div>
  );
}

export function AccessSettingsSection({ selectedCompanyId }: { selectedCompanyId: string | null }) {
  const access = useAccessSettingsController(selectedCompanyId);
  const adminStatusBanner = access.accessLoading ? (
    <div className="rounded-lg border border-border bg-background px-3 py-2.5 text-xs text-muted-foreground">Loading access settings...</div>
  ) : access.accessError ? (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2.5 text-xs">
      <span className="text-destructive">Access settings failed to load: {getErrorMessage(access.accessError, "Request failed.")}</span>
      <Button type="button" size="sm" variant="outline" className="h-7 border-destructive/35 bg-card text-xs text-destructive hover:bg-destructive/10" onClick={access.retryAccess}>Retry</Button>
    </div>
  ) : null;

  return (
    <div className="space-y-2 tabular-nums">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase text-muted-foreground">
          <ShieldCheck className="size-3.5 text-[var(--pw-token-accent)]" aria-hidden="true" />Access
        </div>
        {access.canManageMembers && (
          <div className="flex items-center gap-1.5 text-[11px] tabular-nums">
            <span className="inline-flex items-center gap-1 rounded-full border border-[var(--pw-token-accent)]/25 bg-[var(--pw-token-accent-soft)] px-2 py-0.5 font-medium text-[var(--pw-token-accent-text)]">{access.userMembers.length} users</span>
            <span className="inline-flex items-center gap-1 rounded-full border border-border bg-muted/60 px-2 py-0.5 font-medium text-muted-foreground">{access.permissionGroups.length} groups</span>
          </div>
        )}
      </div>
      <div className="tactile-card rounded-xl px-4 py-4" data-testid="access-settings">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="text-sm font-semibold text-foreground">{access.canManageMembers ? "User and group permissions" : "내 계정 보안 및 권한"}</div>
            <div className="mt-0.5 text-xs text-muted-foreground">
              {access.canManageMembers
                ? "Manage direct user grants, invitations, sessions, and inherited group grants."
                : "현재 워크스페이스 권한과 로그인 세션, 비밀번호 보안을 관리합니다."}
            </div>
          </div>
          {access.canManageMembers && (
            <div className="flex items-center gap-2 text-xs text-muted-foreground tabular-nums">
              <span className="font-medium text-foreground">{access.userMembers.length} users</span>
              <span className="size-1 rounded-full bg-border" aria-hidden="true" />
              <span className="font-medium text-foreground">{access.permissionGroups.length} groups</span>
            </div>
          )}
        </div>
        <Tabs value={access.activeTab} onValueChange={(v) => access.setActiveTab(v as AccessSettingsTab)} className="mt-4">
          <TabsList variant="line" className="w-full justify-start border-b border-border pb-1">
            {access.canManageMembers && (
              <>
                <TabsTrigger value="users" className={tabTriggerClass}><Users className="size-3.5" aria-hidden="true" />Users</TabsTrigger>
                <TabsTrigger value="groups" className={tabTriggerClass}><ShieldCheck className="size-3.5" aria-hidden="true" />Groups</TabsTrigger>
                <TabsTrigger value="invites" className={tabTriggerClass}><Mail className="size-3.5" aria-hidden="true" />Invites</TabsTrigger>
              </>
            )}
            <TabsTrigger value="security" className={tabTriggerClass}><KeyRound className="size-3.5" aria-hidden="true" />내 계정 보안</TabsTrigger>
          </TabsList>
          {access.canManageMembers && (
            <>
              <TabsContent value="users" className="mt-4">
                {adminStatusBanner ?? (
                  <AccessUsersView
                    members={access.userMembers} groupById={access.groupById} inheritedPermissionKeysByMemberId={access.inheritedPermissionKeysByMemberId}
                    disabled={access.updateMemberPermissionsPending || access.addMemberPending} projects={access.projects} agents={access.agents}
                    onToggleGrant={access.toggleUserGrant} onUpdateUserGrants={access.updateUserGrants} memberSearchQuery={access.memberSearchQuery} onMemberSearchQueryChange={access.setMemberSearchQuery}
                    searchResults={access.memberSearchResults} searchLoading={access.memberSearchLoading} searchError={access.memberSearchError} selectedUserId={access.selectedUserId}
                    onSelectUser={access.setSelectedUserId} addUserPending={access.addMemberPending} onAddSelectedUser={access.addSelectedMember} memberLifecyclePending={access.memberLifecyclePending}
                    onMemberRoleChange={access.setMemberRole} onMemberStatusToggle={access.toggleMemberStatus} onRemoveMember={access.removeMember}
                  />
                )}
              </TabsContent>
              <TabsContent value="groups" className="mt-4">
                {adminStatusBanner ?? (
                  <AccessGroupScopeContext.Provider value={{ onUpdateGroupGrants: access.updateGroupGrants, projects: access.projects, agents: access.agents }}>
                    <AccessGroupsView
                      permissionGroups={access.permissionGroups} userMembers={access.userMembers} selectedGroupId={access.selectedGroupId} selectedGroup={access.selectedGroup}
                      selectedGroupDetail={access.selectedGroupDetail} selectedGroupDetailLoading={access.selectedGroupDetailQuery.isLoading} selectedGroupDetailError={access.selectedGroupDetailQuery.error}
                      newGroupName={access.newGroupName} newGroupDescription={access.newGroupDescription} editingGroupName={access.editingGroupName} editingGroupDescription={access.editingGroupDescription}
                      creating={access.createGroupPending} disabled={access.groupMutationPending} onSelectGroup={access.setSelectedGroupId} onNewGroupNameChange={access.setNewGroupName}
                      onNewGroupDescriptionChange={access.setNewGroupDescription} onEditingGroupNameChange={access.setEditingGroupName} onEditingGroupDescriptionChange={access.setEditingGroupDescription}
                      onCreateGroup={access.createGroup} onSaveGroup={access.saveSelectedGroup} onToggleStatus={access.toggleGroupStatus} onDeleteGroup={access.deleteSelectedGroup} onToggleMember={access.toggleGroupMember} onToggleGrant={access.toggleGroupGrant}
                    />
                  </AccessGroupScopeContext.Provider>
                )}
              </TabsContent>
              <TabsContent value="invites" className="mt-4">
                <InvitesPanel
                  invites={access.companyInvites} loading={access.invitesLoading} error={access.invitesError} retry={access.retryInvites}
                  revoking={access.revokeInvitePending} onRevoke={access.revokeInvite} creating={access.createHumanInvitePending}
                  createdInvite={access.createdHumanInvite} onCreateHumanInvite={access.createHumanInvite} onDismissCreatedInvite={access.dismissCreatedHumanInvite}
                />
              </TabsContent>
            </>
          )}
          <TabsContent value="security" className="mt-4 space-y-4">
            <MyPermissionsCard companyId={selectedCompanyId} />
            <SecurityPanel />
          </TabsContent>
        </Tabs>
      </div>
    </div>
  );
}
