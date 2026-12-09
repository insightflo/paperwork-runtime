import { useState, useEffect, useRef, useCallback, useMemo, type ChangeEvent, type DragEvent } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  Maximize2, Minimize2, MoreHorizontal, ChevronRight, ChevronDown, CircleDot,
  Minus, ArrowUp, ArrowDown, AlertTriangle, Tag, Calendar, Paperclip, Loader2, RotateCcw,
} from "lucide-react";
import { useDialog } from "../context/DialogContext";
import { useCompany } from "../context/CompanyContext";
import { useToast } from "../context/ToastContext";
import { executionWorkspacesApi } from "../api/execution-workspaces";
import { issuesApi } from "../api/issues";
import { instanceSettingsApi } from "../api/instanceSettings";
import { projectsApi } from "../api/projects";
import { agentsApi } from "../api/agents";
import { authApi } from "../api/auth";
import { assetsApi } from "../api/assets";
import { queryKeys } from "../lib/queryKeys";
import { useProjectOrder } from "../hooks/useProjectOrder";
import { getRecentAssigneeIds, sortAgentsByRecency, trackRecentAssignee } from "../lib/recent-assignees";
import { assigneeValueFromSelection, currentUserAssigneeOption, parseAssigneeValue } from "../lib/assignees";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "../lib/utils";
import { extractProviderIdWithFallback } from "../lib/model-utils";
import { issueStatusText, issueStatusTextDefault, priorityColor, priorityColorDefault } from "../lib/status-colors";
import { MarkdownEditor, type MarkdownEditorRef, type MentionOption } from "./MarkdownEditor";
import { AgentIcon } from "./AgentIconPicker";
import { InlineEntitySelector, type InlineEntityOption } from "./InlineEntitySelector";
import { useAdapterModelEfforts } from "../hooks/useAdapterModelEfforts";
import { buildCommandCodeEffortOptions, shouldResetCommandCodeEffort } from "../lib/commandcode-efforts";
import {
  formatDraftTimestamp, hasDraftContent, loadIssueDraft, useNewIssueDraft, type IssueDraft,
} from "./new-issue/useNewIssueDraft";
import {
  defaultExecutionWorkspaceModeForProject, defaultProjectWorkspaceIdForProject,
  issueExecutionWorkspaceModeForExistingWorkspace, NewIssueStagedFiles, NewIssueWorkspaceSection,
  STAGED_FILE_ACCEPT, stageIncomingIssueFiles, type StagedIssueFile,
} from "./new-issue/NewIssueWorkspaceSection";
import { FormValidationSummary, type FormValidationError } from "./new-issue/FormValidationSummary";

const EMPTY_FORM: IssueDraft = {
  title: "", description: "", status: "todo", priority: "", assigneeValue: "", projectId: "",
  projectWorkspaceId: "", assigneeModelOverride: "", assigneeThinkingEffort: "", assigneeChrome: false,
  executionWorkspaceMode: "shared_workspace", selectedExecutionWorkspaceId: "",
};

const ISSUE_OVERRIDE_ADAPTER_TYPES = new Set([
  "claude_local", "codex_local", "opencode_local", "commandcode_local", "pi_local", "devin_local",
]);

const EFFORT_OPTIONS = {
  claude_local: [{ value: "", label: "Default" }, { value: "low", label: "Low" }, { value: "medium", label: "Medium" }, { value: "high", label: "High" }],
  codex_local: [{ value: "", label: "Default" }, { value: "minimal", label: "Minimal" }, { value: "low", label: "Low" }, { value: "medium", label: "Medium" }, { value: "high", label: "High" }],
  opencode_local: [{ value: "", label: "Default" }, { value: "minimal", label: "Minimal" }, { value: "low", label: "Low" }, { value: "medium", label: "Medium" }, { value: "high", label: "High" }, { value: "max", label: "Max" }],
  pi_local: [{ value: "", label: "Default" }, { value: "minimal", label: "Minimal" }, { value: "low", label: "Low" }, { value: "medium", label: "Medium" }, { value: "high", label: "High" }, { value: "max", label: "Max" }],
} as const;

const STATUSES = [
  { value: "backlog", label: "Backlog", color: issueStatusText.backlog ?? issueStatusTextDefault },
  { value: "todo", label: "Todo", color: issueStatusText.todo ?? issueStatusTextDefault },
  { value: "in_progress", label: "In Progress", color: issueStatusText.in_progress ?? issueStatusTextDefault },
  { value: "in_review", label: "In Review", color: issueStatusText.in_review ?? issueStatusTextDefault },
  { value: "done", label: "Done", color: issueStatusText.done ?? issueStatusTextDefault },
];

const PRIORITIES = [
  { value: "critical", label: "Critical", icon: AlertTriangle, color: priorityColor.critical ?? priorityColorDefault },
  { value: "high", label: "High", icon: ArrowUp, color: priorityColor.high ?? priorityColorDefault },
  { value: "medium", label: "Medium", icon: Minus, color: priorityColor.medium ?? priorityColorDefault },
  { value: "low", label: "Low", icon: ArrowDown, color: priorityColor.low ?? priorityColorDefault },
];

const POPOVER_CARD = "tactile-card rounded-[12px] border-border bg-popover text-popover-foreground shadow-md p-1";
const POPOVER_ITEM = "flex items-center gap-2 w-full px-2 py-1.5 text-xs rounded-md hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const CHIP_CLASS = "inline-flex items-center gap-1.5 rounded-md border border-border bg-card px-2 py-1 text-xs text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const SELECTOR_CLASS = "border-border bg-card text-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

function brandBadgeTextClass(brandColor: string): string {
  const cleaned = brandColor.replace(/[^0-9a-fA-F]/g, "");
  if (cleaned.length < 6) return "text-primary-foreground";
  const luminance = (0.299 * parseInt(cleaned.slice(0, 2), 16) + 0.587 * parseInt(cleaned.slice(2, 4), 16) + 0.114 * parseInt(cleaned.slice(4, 6), 16)) / 255;
  return luminance > 0.5 ? "text-[var(--pw-ink)] dark:text-[var(--pw-canvas)]" : "text-[var(--pw-card)] dark:text-[var(--pw-ink)]";
}

function buildAssigneeAdapterOverrides(adapterType: string | null | undefined, form: IssueDraft): Record<string, unknown> | null {
  if (!adapterType || !ISSUE_OVERRIDE_ADAPTER_TYPES.has(adapterType)) return null;
  const adapterConfig: Record<string, unknown> = {};
  if (form.assigneeModelOverride) adapterConfig.model = form.assigneeModelOverride;
  if (form.assigneeThinkingEffort) {
    if (adapterType === "codex_local") adapterConfig.modelReasoningEffort = form.assigneeThinkingEffort;
    else if (adapterType === "opencode_local") adapterConfig.variant = form.assigneeThinkingEffort;
    else if (adapterType === "claude_local" || adapterType === "commandcode_local") adapterConfig.effort = form.assigneeThinkingEffort;
    else if (adapterType === "pi_local") adapterConfig.thinking = form.assigneeThinkingEffort;
  }
  if (adapterType === "claude_local" && form.assigneeChrome) adapterConfig.chrome = true;
  return Object.keys(adapterConfig).length > 0 ? { adapterConfig } : null;
}

export function NewIssueDialog() {
  const { newIssueOpen, newIssueDefaults, closeNewIssue } = useDialog();
  const { companies, selectedCompanyId, selectedCompany } = useCompany();
  const queryClient = useQueryClient();
  const { pushToast } = useToast();

  const [form, setForm] = useState<IssueDraft>(EMPTY_FORM);
  const [assigneeOptionsOpen, setAssigneeOptionsOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [dialogCompanyId, setDialogCompanyId] = useState<string | null>(null);
  const [stagedFiles, setStagedFiles] = useState<StagedIssueFile[]>([]);
  const [isFileDragOver, setIsFileDragOver] = useState(false);
  const [validationErrors, setValidationErrors] = useState<FormValidationError[]>([]);
  const [statusOpen, setStatusOpen] = useState(false);
  const [priorityOpen, setPriorityOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [companyOpen, setCompanyOpen] = useState(false);
  const executionWorkspaceDefaultProjectId = useRef<string | null>(null);
  const wasOpenRef = useRef(false);
  const hasUserEditedRef = useRef(false);
  const titleInputRef = useRef<HTMLTextAreaElement | null>(null);
  const companyTriggerRef = useRef<HTMLButtonElement | null>(null);
  const descriptionEditorRef = useRef<MarkdownEditorRef>(null);
  const stageFileInputRef = useRef<HTMLInputElement | null>(null);
  const assigneeSelectorRef = useRef<HTMLButtonElement | null>(null);
  const projectSelectorRef = useRef<HTMLButtonElement | null>(null);

  const effectiveCompanyId = dialogCompanyId ?? selectedCompanyId;
  const dialogCompany = companies.find((c) => c.id === effectiveCompanyId) ?? selectedCompany;
  const executionWorkspaceMode = form.executionWorkspaceMode ?? "shared_workspace";
  const selectedExecutionWorkspaceId = form.selectedExecutionWorkspaceId ?? "";

  const updateForm = useCallback((patch: Partial<IssueDraft>) => {
    hasUserEditedRef.current = true;
    setForm((prev) => ({ ...prev, ...patch }));
  }, []);

  const {
    restoredAt, hasSavedDraft, scheduleSave, cancelPendingSave, clearDraft,
    syncSavedState, markRestored, dismissRestoredBanner,
  } = useNewIssueDraft({ companyId: effectiveCompanyId });

  const { data: agents } = useQuery({ queryKey: queryKeys.agents.list(effectiveCompanyId!), queryFn: () => agentsApi.list(effectiveCompanyId!), enabled: !!effectiveCompanyId && newIssueOpen });
  const { data: projects } = useQuery({ queryKey: queryKeys.projects.list(effectiveCompanyId!), queryFn: () => projectsApi.list(effectiveCompanyId!), enabled: !!effectiveCompanyId && newIssueOpen });
  const { data: reusableExecutionWorkspaces } = useQuery({
    queryKey: queryKeys.executionWorkspaces.list(effectiveCompanyId!, { projectId: form.projectId, projectWorkspaceId: form.projectWorkspaceId || undefined, reuseEligible: true }),
    queryFn: () => executionWorkspacesApi.list(effectiveCompanyId!, { projectId: form.projectId, projectWorkspaceId: form.projectWorkspaceId || undefined, reuseEligible: true }),
    enabled: Boolean(effectiveCompanyId) && newIssueOpen && Boolean(form.projectId),
  });
  const { data: session } = useQuery({ queryKey: queryKeys.auth.session, queryFn: () => authApi.getSession() });
  const { data: experimentalSettings } = useQuery({ queryKey: queryKeys.instance.experimentalSettings, queryFn: () => instanceSettingsApi.getExperimental(), enabled: newIssueOpen });

  const currentUserId = session?.user?.id ?? session?.session?.userId ?? null;
  const activeProjects = useMemo(() => (projects ?? []).filter((p) => !p.archivedAt), [projects]);
  const { orderedProjects } = useProjectOrder({ projects: activeProjects, companyId: effectiveCompanyId, userId: currentUserId });

  const selectedAssignee = useMemo(() => parseAssigneeValue(form.assigneeValue), [form.assigneeValue]);
  const assigneeAdapterType = (agents ?? []).find((a) => a.id === selectedAssignee.assigneeAgentId)?.adapterType ?? null;
  const supportsAssigneeOverrides = Boolean(assigneeAdapterType && ISSUE_OVERRIDE_ADAPTER_TYPES.has(assigneeAdapterType));

  const mentionOptions = useMemo<MentionOption[]>(() => [
    ...[...(agents ?? [])].filter((a) => a.status !== "terminated").sort((a, b) => a.name.localeCompare(b.name))
      .map((a) => ({ id: `agent:${a.id}`, name: a.name, kind: "agent" as const })),
    ...orderedProjects.map((p) => ({ id: `project:${p.id}`, name: p.name, kind: "project" as const, projectId: p.id, projectColor: p.color })),
  ], [agents, orderedProjects]);

  const { data: assigneeAdapterModels } = useQuery({
    queryKey: effectiveCompanyId && assigneeAdapterType
      ? queryKeys.agents.adapterModels(effectiveCompanyId, assigneeAdapterType)
      : ["agents", "none", "adapter-models", assigneeAdapterType ?? "none"],
    queryFn: () => agentsApi.adapterModels(effectiveCompanyId!, assigneeAdapterType!),
    enabled: Boolean(effectiveCompanyId) && newIssueOpen && supportsAssigneeOverrides,
  });
  const { data: assigneeCommandCodeEfforts, isSuccess: assigneeCommandCodeEffortsLoaded } = useAdapterModelEfforts(
    effectiveCompanyId, assigneeAdapterType, form.assigneeModelOverride,
  );

  const resetFormFields = useCallback(() => {
    setForm(EMPTY_FORM); setAssigneeOptionsOpen(false); setStagedFiles([]);
    setIsFileDragOver(false); setValidationErrors([]);
    hasUserEditedRef.current = false; executionWorkspaceDefaultProjectId.current = null;
  }, []);
  const reset = useCallback(() => {
    resetFormFields(); setExpanded(false); setDialogCompanyId(null); setCompanyOpen(false);
  }, [resetFormFields]);

  const createIssue = useMutation({
    mutationFn: async ({ companyId, stagedFiles: pendingStagedFiles, ...data }: { companyId: string; stagedFiles: StagedIssueFile[] } & Record<string, unknown>) => {
      const issue = await issuesApi.create(companyId, data);
      const failures: string[] = [];
      for (const stagedFile of pendingStagedFiles) {
        try {
          if (stagedFile.kind === "document") {
            await issuesApi.upsertDocument(issue.id, stagedFile.documentKey ?? "document", {
              title: stagedFile.documentKey === "plan" ? null : stagedFile.title ?? null,
              format: "markdown", body: await stagedFile.file.text(), baseRevisionId: null,
            });
          } else {
            await issuesApi.uploadAttachment(companyId, issue.id, stagedFile.file);
          }
        } catch { failures.push(stagedFile.file.name); }
      }
      return { issue, companyId, failures };
    },
    onSuccess: ({ issue, companyId, failures }) => {
      for (const queryKey of [
        queryKeys.issues.list(companyId), queryKeys.issues.listTouchedByMe(companyId),
        queryKeys.issues.listUnreadTouchedByMe(companyId), queryKeys.sidebarBadges(companyId),
      ]) queryClient.invalidateQueries({ queryKey });
      if (failures.length > 0) {
        const prefix = (companies.find((c) => c.id === companyId)?.issuePrefix ?? "").trim();
        const issueRef = issue.identifier ?? issue.id;
        pushToast({
          title: `Created ${issueRef} with upload warnings`,
          body: `${failures.length} staged ${failures.length === 1 ? "file" : "files"} could not be added.`,
          tone: "warn",
          action: prefix ? { label: `Open ${issueRef}`, href: `/${prefix}/issues/${issueRef}` } : undefined,
        });
      }
      clearDraft(companyId); reset(); closeNewIssue();
    },
  });

  const uploadDescriptionImage = useMutation({
    mutationFn: async (file: File) => {
      if (!effectiveCompanyId) throw new Error("No company selected");
      return assetsApi.uploadImage(effectiveCompanyId, file, "issues/drafts");
    },
  });
  const clearFieldError = useCallback((errorId: string) => {
    setValidationErrors((prev) => (prev.some((e) => e.id === errorId) ? prev.filter((e) => e.id !== errorId) : prev));
  }, []);

  // Hydrate draft or defaults once each time the dialog opens
  useEffect(() => {
    if (!newIssueOpen) { wasOpenRef.current = false; return; }
    if (wasOpenRef.current) return;
    wasOpenRef.current = true;
    hasUserEditedRef.current = false;
    setValidationErrors([]);
    setDialogCompanyId(selectedCompanyId);

    const draft = loadIssueDraft(selectedCompanyId);
    const restore = !newIssueDefaults.title && Boolean(draft && hasDraftContent(draft));
    const targetProjectId = restore ? (newIssueDefaults.projectId ?? draft!.projectId) : (newIssueDefaults.projectId ?? "");
    const targetProject = orderedProjects.find((p) => p.id === targetProjectId);
    executionWorkspaceDefaultProjectId.current = targetProjectId || null;

    setForm({
      ...EMPTY_FORM,
      title: restore ? (draft!.title ?? "") : (newIssueDefaults.title ?? ""),
      description: restore ? (draft!.description ?? "") : (newIssueDefaults.description ?? ""),
      status: restore ? (draft!.status || "todo") : (newIssueDefaults.status ?? "todo"),
      priority: restore ? (draft!.priority ?? "") : (newIssueDefaults.priority ?? ""),
      assigneeValue: !restore || newIssueDefaults.assigneeAgentId || newIssueDefaults.assigneeUserId
        ? assigneeValueFromSelection(newIssueDefaults)
        : (draft!.assigneeValue ?? draft!.assigneeId ?? ""),
      projectId: targetProjectId,
      projectWorkspaceId: (restore ? draft!.projectWorkspaceId : undefined) ?? defaultProjectWorkspaceIdForProject(targetProject),
      assigneeModelOverride: restore ? (draft!.assigneeModelOverride ?? "") : "",
      assigneeThinkingEffort: restore ? (draft!.assigneeThinkingEffort ?? "") : "",
      assigneeChrome: restore ? (draft!.assigneeChrome ?? false) : false,
      executionWorkspaceMode: restore
        ? (draft!.executionWorkspaceMode ?? (draft!.useIsolatedExecutionWorkspace ? "isolated_workspace" : defaultExecutionWorkspaceModeForProject(targetProject)))
        : defaultExecutionWorkspaceModeForProject(targetProject),
      selectedExecutionWorkspaceId: restore ? (draft!.selectedExecutionWorkspaceId ?? "") : "",
    });
    if (restore && draft) markRestored(draft.savedAt);
    else { dismissRestoredBanner(); syncSavedState(selectedCompanyId); }
  }, [newIssueOpen, newIssueDefaults, orderedProjects, selectedCompanyId, dismissRestoredBanner, markRestored, syncSavedState]);

  // Auto-save company-scoped draft whenever title, description, or staged metadata is non-empty
  useEffect(() => {
    if (!newIssueOpen || !wasOpenRef.current) return;
    const currentDraft: IssueDraft = { ...form, stagedFileNames: stagedFiles.map((f) => f.file.name) };
    const hasTextOrFiles = Boolean(form.title.trim() || form.description.trim() || stagedFiles.length > 0);
    if (hasDraftContent(currentDraft) && (hasUserEditedRef.current || hasTextOrFiles)) {
      scheduleSave(currentDraft, effectiveCompanyId);
    } else if (hasUserEditedRef.current && !hasDraftContent(currentDraft)) {
      clearDraft(effectiveCompanyId);
    }
  }, [form, stagedFiles, newIssueOpen, effectiveCompanyId, scheduleSave, clearDraft]);

  useEffect(() => {
    if (!supportsAssigneeOverrides) {
      setAssigneeOptionsOpen(false);
      setForm((prev) => (prev.assigneeModelOverride || prev.assigneeThinkingEffort || prev.assigneeChrome
        ? { ...prev, assigneeModelOverride: "", assigneeThinkingEffort: "", assigneeChrome: false }
        : prev));
      return;
    }
    if (assigneeAdapterType === "commandcode_local") {
      if (form.assigneeModelOverride && shouldResetCommandCodeEffort(form.assigneeThinkingEffort, assigneeCommandCodeEfforts, assigneeCommandCodeEffortsLoaded)) {
        setForm((prev) => ({ ...prev, assigneeThinkingEffort: "" }));
      }
      return;
    }
    const valid = assigneeAdapterType === "codex_local" ? EFFORT_OPTIONS.codex_local
      : assigneeAdapterType === "opencode_local" ? EFFORT_OPTIONS.opencode_local : EFFORT_OPTIONS.claude_local;
    if (!valid.some((o) => o.value === form.assigneeThinkingEffort)) {
      setForm((prev) => ({ ...prev, assigneeThinkingEffort: "" }));
    }
  }, [supportsAssigneeOverrides, assigneeAdapterType, form.assigneeThinkingEffort, form.assigneeModelOverride, assigneeCommandCodeEfforts, assigneeCommandCodeEffortsLoaded]);

  const deduplicatedReusableWorkspaces = useMemo(() => {
    const seen = new Map<string, NonNullable<typeof reusableExecutionWorkspaces>[number]>();
    for (const ws of reusableExecutionWorkspaces ?? []) {
      const key = ws.cwd ?? ws.id;
      const existing = seen.get(key);
      if (!existing || new Date(ws.lastUsedAt) > new Date(existing.lastUsedAt)) seen.set(key, ws);
    }
    return Array.from(seen.values());
  }, [reusableExecutionWorkspaces]);

  const currentStatus = STATUSES.find((s) => s.value === form.status) ?? STATUSES[1]!;
  const currentPriority = PRIORITIES.find((p) => p.value === form.priority);
  const currentAssignee = selectedAssignee.assigneeAgentId ? (agents ?? []).find((a) => a.id === selectedAssignee.assigneeAgentId) : null;
  const currentProject = orderedProjects.find((p) => p.id === form.projectId);
  const currentProjectSupportsExecutionWorkspace = Boolean(
    experimentalSettings?.enableIsolatedWorkspaces === true && currentProject?.executionWorkspacePolicy?.enabled,
  );

  const handleProjectChange = useCallback((nextProjectId: string) => {
    const nextProject = orderedProjects.find((p) => p.id === nextProjectId);
    executionWorkspaceDefaultProjectId.current = nextProjectId || null;
    updateForm({
      projectId: nextProjectId,
      projectWorkspaceId: defaultProjectWorkspaceIdForProject(nextProject),
      executionWorkspaceMode: defaultExecutionWorkspaceModeForProject(nextProject),
      selectedExecutionWorkspaceId: "",
    });
    clearFieldError("execution-workspace");
  }, [orderedProjects, updateForm, clearFieldError]);

  useEffect(() => {
    if (!newIssueOpen || !form.projectId || executionWorkspaceDefaultProjectId.current === form.projectId) return;
    const project = orderedProjects.find((entry) => entry.id === form.projectId);
    if (!project) return;
    executionWorkspaceDefaultProjectId.current = form.projectId;
    setForm((prev) => ({
      ...prev,
      projectWorkspaceId: defaultProjectWorkspaceIdForProject(project),
      executionWorkspaceMode: defaultExecutionWorkspaceModeForProject(project),
      selectedExecutionWorkspaceId: "",
    }));
  }, [newIssueOpen, orderedProjects, form.projectId]);

  function handleCompanyChange(companyId: string) {
    if (companyId === effectiveCompanyId) return;
    cancelPendingSave();
    setDialogCompanyId(companyId);
    setForm((prev) => ({
      ...prev, assigneeValue: "", projectId: "", projectWorkspaceId: "", assigneeModelOverride: "",
      assigneeThinkingEffort: "", assigneeChrome: false, executionWorkspaceMode: "shared_workspace", selectedExecutionWorkspaceId: "",
    }));
    clearFieldError("company");
    syncSavedState(companyId);
  }

  function validateForm(): FormValidationError[] {
    const errors: FormValidationError[] = [];
    if (!form.title.trim()) errors.push({ id: "title", fieldId: "new-issue-title", label: "Work item title", message: "Enter a title before creating a work item.", onFocus: () => titleInputRef.current?.focus() });
    if (!effectiveCompanyId) errors.push({ id: "company", fieldId: "new-issue-company", label: "Company", message: "Select a company before creating a work item.", onFocus: () => companyTriggerRef.current?.focus() });
    if (currentProjectSupportsExecutionWorkspace && executionWorkspaceMode === "reuse_existing" && !selectedExecutionWorkspaceId) {
      errors.push({ id: "execution-workspace", fieldId: "new-issue-existing-workspace", label: "Existing execution context", message: "Choose an existing execution context to reuse." });
    }
    return errors;
  }

  function handleSubmit() {
    if (createIssue.isPending) return;
    const errors = validateForm();
    if (errors.length > 0) { setValidationErrors(errors); return; }
    setValidationErrors([]);
    const assigneeAdapterOverrides = buildAssigneeAdapterOverrides(assigneeAdapterType, form);
    const selectedReusableWorkspace = deduplicatedReusableWorkspaces.find((ws) => ws.id === selectedExecutionWorkspaceId);
    const requestedExecutionWorkspaceMode = executionWorkspaceMode === "reuse_existing"
      ? issueExecutionWorkspaceModeForExistingWorkspace(selectedReusableWorkspace?.mode) : executionWorkspaceMode;
    createIssue.mutate({
      companyId: effectiveCompanyId!, stagedFiles, title: form.title.trim(),
      description: form.description.trim() || undefined, status: form.status, priority: form.priority || "medium",
      ...(selectedAssignee.assigneeAgentId ? { assigneeAgentId: selectedAssignee.assigneeAgentId } : {}),
      ...(selectedAssignee.assigneeUserId ? { assigneeUserId: selectedAssignee.assigneeUserId } : {}),
      ...(form.projectId ? { projectId: form.projectId } : {}),
      ...(newIssueDefaults.missionId ? { missionId: newIssueDefaults.missionId } : {}),
      ...(newIssueDefaults.parentId ? { parentId: newIssueDefaults.parentId } : {}),
      ...(form.projectWorkspaceId ? { projectWorkspaceId: form.projectWorkspaceId } : {}),
      ...(assigneeAdapterOverrides ? { assigneeAdapterOverrides } : {}),
      ...(currentProjectSupportsExecutionWorkspace ? { executionWorkspacePreference: executionWorkspaceMode, executionWorkspaceSettings: { mode: requestedExecutionWorkspaceMode } } : {}),
      ...(executionWorkspaceMode === "reuse_existing" && selectedExecutionWorkspaceId ? { executionWorkspaceId: selectedExecutionWorkspaceId } : {}),
    });
  }

  function handleKeyDown(e: React.KeyboardEvent) {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      handleSubmit();
    }
  }

  function stageFiles(files: File[]) {
    if (files.length === 0) return;
    hasUserEditedRef.current = true;
    setStagedFiles((current) => stageIncomingIssueFiles(current, files));
  }
  function handleStageFilesPicked(evt: ChangeEvent<HTMLInputElement>) {
    stageFiles(Array.from(evt.target.files ?? []));
    if (stageFileInputRef.current) stageFileInputRef.current.value = "";
  }
  function handleFileDrag(evt: DragEvent<HTMLDivElement>, copyEffect: boolean) {
    if (!evt.dataTransfer.types.includes("Files")) return;
    evt.preventDefault();
    if (copyEffect) evt.dataTransfer.dropEffect = "copy";
    setIsFileDragOver(true);
  }

  const recentAssigneeIds = useMemo(() => getRecentAssigneeIds(), [newIssueOpen]);
  const assigneeOptions = useMemo<InlineEntityOption[]>(() => [
    ...currentUserAssigneeOption(currentUserId),
    ...sortAgentsByRecency((agents ?? []).filter((a) => a.status !== "terminated"), recentAssigneeIds).map((a) => ({
      id: assigneeValueFromSelection({ assigneeAgentId: a.id }), label: a.name, searchText: `${a.name} ${a.role} ${a.title ?? ""}`,
    })),
  ], [agents, currentUserId, recentAssigneeIds]);
  const projectOptions = useMemo<InlineEntityOption[]>(
    () => orderedProjects.map((p) => ({ id: p.id, label: p.name, searchText: p.description ?? "" })),
    [orderedProjects],
  );
  const modelOverrideOptions = useMemo<InlineEntityOption[]>(() => (
    [...(assigneeAdapterModels ?? [])]
      .sort((a, b) => extractProviderIdWithFallback(a.id).localeCompare(extractProviderIdWithFallback(b.id)) || a.id.localeCompare(b.id))
      .map((m) => ({ id: m.id, label: m.label, searchText: `${m.id} ${extractProviderIdWithFallback(m.id)}` }))
  ), [assigneeAdapterModels]);

  const assigneeOptionsTitle =
    ({ claude_local: "Claude options", codex_local: "Codex options", opencode_local: "OpenCode options", commandcode_local: "Command Code options" } as Record<string, string>)[assigneeAdapterType ?? ""] ?? "Agent options";
  const thinkingEffortOptions =
    assigneeAdapterType === "commandcode_local"
      ? buildCommandCodeEffortOptions(assigneeCommandCodeEfforts ?? []).map((o) => ({ value: o.id, label: o.label }))
      : assigneeAdapterType === "codex_local" ? EFFORT_OPTIONS.codex_local
        : assigneeAdapterType === "opencode_local" ? EFFORT_OPTIONS.opencode_local : EFFORT_OPTIONS.claude_local;

  const canDiscardDraft = form.title.trim().length > 0 || form.description.trim().length > 0 || stagedFiles.length > 0 || hasSavedDraft;
  const createIssueErrorMessage = createIssue.error instanceof Error ? createIssue.error.message : "Failed to create work item. Try again.";
  const hasTitleError = validationErrors.some((e) => e.id === "title");
  const hasCompanyError = validationErrors.some((e) => e.id === "company");
  const hasWorkspaceError = validationErrors.some((e) => e.id === "execution-workspace");

  return (
    <Dialog open={newIssueOpen} onOpenChange={(open) => { if (!open && !createIssue.isPending) closeNewIssue(); }}>
      <DialogContent
        showCloseButton={false}
        aria-describedby={undefined}
        className={cn(
          "tactile-card rounded-[12px] border-border bg-card text-foreground shadow-lg [&_[data-slot=popover-content]]:rounded-[12px] [&_[data-slot=popover-content]]:border-border [&_[data-slot=popover-content]]:bg-popover [&_[data-slot=popover-content]]:text-popover-foreground [&_[data-slot=popover-content]]:shadow-md p-0 gap-0 flex flex-col max-h-[calc(100dvh-2rem)]",
          expanded ? "sm:max-w-2xl h-[calc(100dvh-2rem)]" : "sm:max-w-lg",
        )}
        onKeyDown={handleKeyDown}
        onEscapeKeyDown={(event) => { if (createIssue.isPending) event.preventDefault(); }}
        onPointerDownOutside={(event) => {
          if (createIssue.isPending) { event.preventDefault(); return; }
          if ((event.detail.originalEvent.target as HTMLElement | null)?.closest("[data-radix-popper-content-wrapper]")) event.preventDefault();
        }}
      >
        {/* Header bar */}
        <div className="flex items-center justify-between px-4 py-2.5 border-b border-border bg-muted/40 shrink-0">
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Popover open={companyOpen} onOpenChange={setCompanyOpen}>
              <PopoverTrigger asChild>
                <button
                  id="new-issue-company" ref={companyTriggerRef} type="button"
                  aria-label={`Choose company: ${dialogCompany?.name ?? "No company selected"}`}
                  aria-invalid={hasCompanyError ? "true" : undefined}
                  className={cn(
                    "px-1.5 py-0.5 rounded text-xs font-semibold cursor-pointer hover:opacity-80 transition-opacity focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    dialogCompany?.brandColor ? brandBadgeTextClass(dialogCompany.brandColor) : "border border-border bg-muted text-muted-foreground",
                  )}
                  style={dialogCompany?.brandColor ? { backgroundColor: dialogCompany.brandColor } : undefined}
                >
                  {(dialogCompany?.name ?? "").slice(0, 3).toUpperCase()}
                </button>
              </PopoverTrigger>
              <PopoverContent className={cn(POPOVER_CARD, "w-48")} align="start">
                {companies.filter((c) => c.status !== "archived").map((c) => (
                  <button type="button" aria-label={`Select ${c.name}`} key={c.id} className={cn(POPOVER_ITEM, c.id === effectiveCompanyId && "bg-[var(--pw-token-accent-soft)] text-foreground")} onClick={() => { handleCompanyChange(c.id); setCompanyOpen(false); }}>
                    <span className={cn("px-1 py-0.5 rounded text-[10px] font-semibold leading-none", c.brandColor ? brandBadgeTextClass(c.brandColor) : "border border-border bg-muted text-muted-foreground")} style={c.brandColor ? { backgroundColor: c.brandColor } : undefined}>
                      {c.name.slice(0, 3).toUpperCase()}
                    </span>
                    <span className="truncate">{c.name}</span>
                  </button>
                ))}
              </PopoverContent>
            </Popover>
            <span className="text-muted-foreground/60" aria-hidden="true">&rsaquo;</span>
            <span className="font-mono text-[11px] font-semibold uppercase text-muted-foreground">New work item</span>
          </div>
          <div className="flex items-center gap-1">
            <Button type="button" aria-label={expanded ? "Collapse work item dialog" : "Expand work item dialog"} variant="ghost" size="icon-xs" className="text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={() => setExpanded(!expanded)} disabled={createIssue.isPending}>
              {expanded ? <Minimize2 className="h-3.5 w-3.5" aria-hidden="true" /> : <Maximize2 className="h-3.5 w-3.5" aria-hidden="true" />}
            </Button>
            <Button type="button" aria-label="Close work item dialog" variant="ghost" size="icon-xs" className="text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={() => closeNewIssue()} disabled={createIssue.isPending}>
              <span className="text-lg leading-none" aria-hidden="true">&times;</span>
            </Button>
          </div>
        </div>

        {/* Draft restored notice */}
        {restoredAt !== null && (
          <div role="status" aria-live="polite" className="flex items-center justify-between gap-2 border-b border-border bg-muted/60 px-4 py-1.5 text-xs text-muted-foreground shrink-0">
            <span className="inline-flex items-center gap-1.5 min-w-0">
              <RotateCcw className="h-3 w-3 shrink-0 text-primary" aria-hidden="true" />
              <span className="font-medium text-foreground">Draft restored</span>
              <span className="tabular-nums text-muted-foreground">· {formatDraftTimestamp(restoredAt)}</span>
            </span>
            <button type="button" aria-label="Discard restored draft" className="rounded px-1.5 py-0.5 text-xs font-medium text-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={() => { clearDraft(effectiveCompanyId); resetFormFields(); }} disabled={createIssue.isPending}>
              Discard
            </button>
          </div>
        )}

        <FormValidationSummary errors={validationErrors} className="mx-4 mt-3 shrink-0" />

        {/* Title */}
        <div className="px-4 pt-4 pb-2 shrink-0">
          <textarea
            id="new-issue-title" ref={titleInputRef} aria-label="Work item title" aria-required="true"
            aria-invalid={hasTitleError ? "true" : undefined}
            aria-describedby={hasTitleError ? "new-issue-validation-summary" : undefined}
            className="w-full text-lg font-semibold bg-transparent text-foreground caret-primary outline-none resize-none overflow-hidden placeholder:text-muted-foreground/60 rounded-sm focus-visible:ring-2 focus-visible:ring-ring"
            placeholder="Work item title" rows={1} value={form.title} readOnly={createIssue.isPending} autoFocus
            onChange={(e) => {
              updateForm({ title: e.target.value });
              if (e.target.value.trim()) clearFieldError("title");
              e.target.style.height = "auto";
              e.target.style.height = `${e.target.scrollHeight}px`;
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.metaKey && !e.ctrlKey && !e.nativeEvent.isComposing) { e.preventDefault(); descriptionEditorRef.current?.focus(); }
              if (e.key === "Tab" && !e.shiftKey) {
                e.preventDefault();
                if (form.assigneeValue) { if (form.projectId) descriptionEditorRef.current?.focus(); else projectSelectorRef.current?.focus(); }
                else assigneeSelectorRef.current?.focus();
              }
            }}
          />
        </div>

        {/* Assignee & project row */}
        <div className="px-4 pb-2 shrink-0">
          <div className="overflow-x-auto overscroll-x-contain">
            <div className="inline-flex items-center gap-2 text-sm text-muted-foreground flex-wrap sm:flex-nowrap sm:min-w-max">
              <span>For</span>
              <InlineEntitySelector
                ref={assigneeSelectorRef} value={form.assigneeValue} options={assigneeOptions} placeholder="Assignee"
                disablePortal className={SELECTOR_CLASS} noneLabel="No assignee" searchPlaceholder="Search assignees..." emptyMessage="No assignees found."
                onChange={(value) => { const next = parseAssigneeValue(value); if (next.assigneeAgentId) trackRecentAssignee(next.assigneeAgentId); updateForm({ assigneeValue: value }); }}
                onConfirm={() => { if (form.projectId) descriptionEditorRef.current?.focus(); else projectSelectorRef.current?.focus(); }}
                renderTriggerValue={(option) => option ? (currentAssignee ? (<><AgentIcon icon={currentAssignee.icon} className="h-3.5 w-3.5 shrink-0 text-muted-foreground" /><span className="truncate">{option.label}</span></>) : <span className="truncate">{option.label}</span>) : <span className="text-muted-foreground">Assignee</span>}
                renderOption={(option) => {
                  if (!option.id) return <span className="truncate">{option.label}</span>;
                  const agentId = parseAssigneeValue(option.id).assigneeAgentId;
                  const assignee = agentId ? (agents ?? []).find((a) => a.id === agentId) : null;
                  return (<>{assignee ? <AgentIcon icon={assignee.icon} className="h-3.5 w-3.5 shrink-0 text-muted-foreground" /> : null}<span className="truncate">{option.label}</span></>);
                }}
              />
              <span>in</span>
              <InlineEntitySelector
                ref={projectSelectorRef} value={form.projectId} options={projectOptions} placeholder="Work context"
                disablePortal className={SELECTOR_CLASS} noneLabel="No work context" searchPlaceholder="Search work contexts..." emptyMessage="No work contexts found."
                onChange={handleProjectChange} onConfirm={() => descriptionEditorRef.current?.focus()}
                renderTriggerValue={(option) => option && currentProject ? (<><span className="h-3.5 w-3.5 shrink-0 rounded-sm" style={{ backgroundColor: currentProject.color ?? "var(--primary)" }} /><span className="truncate">{option.label}</span></>) : <span className="text-muted-foreground">Work context</span>}
                renderOption={(option) => {
                  if (!option.id) return <span className="truncate">{option.label}</span>;
                  const project = orderedProjects.find((item) => item.id === option.id);
                  return (<><span className="h-3.5 w-3.5 shrink-0 rounded-sm" style={{ backgroundColor: project?.color ?? "var(--primary)" }} /><span className="truncate">{option.label}</span></>);
                }}
              />
            </div>
          </div>
        </div>

        {currentProject && currentProjectSupportsExecutionWorkspace && (
          <NewIssueWorkspaceSection
            executionWorkspaceMode={executionWorkspaceMode}
            selectedExecutionWorkspaceId={selectedExecutionWorkspaceId}
            reusableWorkspaces={deduplicatedReusableWorkspaces}
            invalidExistingWorkspace={hasWorkspaceError}
            onModeChange={(mode) => {
              updateForm({ executionWorkspaceMode: mode, ...(mode !== "reuse_existing" ? { selectedExecutionWorkspaceId: "" } : {}) });
              if (mode !== "reuse_existing") clearFieldError("execution-workspace");
            }}
            onSelectedWorkspaceChange={(workspaceId) => {
              updateForm({ selectedExecutionWorkspaceId: workspaceId });
              if (workspaceId) clearFieldError("execution-workspace");
            }}
          />
        )}

        {supportsAssigneeOverrides && (
          <div className="px-4 pb-2 shrink-0">
            <button type="button" aria-label={assigneeOptionsTitle} aria-expanded={assigneeOptionsOpen} className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground transition-colors rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={() => setAssigneeOptionsOpen((open) => !open)}>
              {assigneeOptionsOpen ? <ChevronDown className="h-3 w-3" aria-hidden="true" /> : <ChevronRight className="h-3 w-3" aria-hidden="true" />}
              {assigneeOptionsTitle}
            </button>
            {assigneeOptionsOpen && (
              <div className="mt-2 rounded-[12px] border border-border bg-muted/40 p-3 space-y-3">
                <div className="space-y-1.5">
                  <div className="text-xs text-muted-foreground">Model</div>
                  <InlineEntitySelector value={form.assigneeModelOverride} options={modelOverrideOptions} placeholder="Default model" disablePortal className={SELECTOR_CLASS} noneLabel="Default model" searchPlaceholder="Search models..." emptyMessage="No models found." onChange={(v) => updateForm({ assigneeModelOverride: v })} />
                </div>
                <div className="space-y-1.5">
                  <div className="text-xs text-muted-foreground">Thinking effort</div>
                  <div className="flex items-center gap-1.5 flex-wrap">
                    {thinkingEffortOptions.map((option) => (
                      <button type="button" aria-label={`Thinking effort: ${option.label}`} key={option.value || "default"} className={cn("px-2 py-1 rounded-md text-xs border border-border hover:bg-accent transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring", form.assigneeThinkingEffort === option.value && "bg-[var(--pw-token-accent-soft)] text-foreground border-primary/40")} onClick={() => updateForm({ assigneeThinkingEffort: option.value })}>
                        {option.label}
                      </button>
                    ))}
                  </div>
                </div>
                {assigneeAdapterType === "claude_local" && (
                  <div className="flex items-center justify-between rounded-md border border-border px-2 py-1.5">
                    <div className="text-xs text-muted-foreground">Enable Chrome (--chrome)</div>
                    <button type="button" aria-label="Enable Chrome (--chrome)" aria-pressed={form.assigneeChrome} className={cn("inline-flex h-5 w-9 items-center rounded-full p-0.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring", form.assigneeChrome ? "justify-end bg-primary" : "justify-start bg-muted")} onClick={() => updateForm({ assigneeChrome: !form.assigneeChrome })}>
                      <span className="inline-block h-3.5 w-3.5 rounded-full bg-card" />
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* Description & staged files */}
        <div
          className={cn("px-4 pb-2 overflow-y-auto min-h-0 border-t border-border/60 pt-3", expanded ? "flex-1" : "")}
          onDragEnter={(e) => handleFileDrag(e, false)}
          onDragOver={(e) => handleFileDrag(e, true)}
          onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setIsFileDragOver(false); }}
          onDrop={(e) => { if (!e.dataTransfer.files.length) return; e.preventDefault(); setIsFileDragOver(false); stageFiles(Array.from(e.dataTransfer.files)); }}
        >
          <div className={cn("rounded-md transition-colors", isFileDragOver && "bg-accent/40")}>
            <MarkdownEditor
              ref={descriptionEditorRef} value={form.description}
              onChange={(next) => updateForm({ description: next })}
              placeholder="Add description..." bordered={false} mentions={mentionOptions}
              contentClassName={cn("text-sm text-foreground pb-12", expanded ? "min-h-[220px]" : "min-h-[120px]")}
              imageUploadHandler={async (file) => (await uploadDescriptionImage.mutateAsync(file)).contentPath}
            />
          </div>
          <NewIssueStagedFiles stagedFiles={stagedFiles} disabled={createIssue.isPending} onRemove={(id) => { hasUserEditedRef.current = true; setStagedFiles((curr) => curr.filter((f) => f.id !== id)); }} />
        </div>

        {/* Property chips bar */}
        <div className="flex items-center gap-1.5 px-4 py-2 border-t border-border bg-muted/30 flex-wrap shrink-0">
          <Popover open={statusOpen} onOpenChange={setStatusOpen}>
            <PopoverTrigger asChild>
              <button type="button" aria-label={`Status: ${currentStatus.label}`} className={CHIP_CLASS}>
                <CircleDot className={cn("h-3 w-3", currentStatus.color)} aria-hidden="true" />{currentStatus.label}
              </button>
            </PopoverTrigger>
            <PopoverContent className={cn(POPOVER_CARD, "w-36")} align="start">
              {STATUSES.map((s) => (
                <button type="button" aria-label={`Status: ${s.label}`} key={s.value} className={cn(POPOVER_ITEM, s.value === form.status && "bg-[var(--pw-token-accent-soft)] text-foreground")} onClick={() => { updateForm({ status: s.value }); setStatusOpen(false); }}>
                  <CircleDot className={cn("h-3 w-3", s.color)} aria-hidden="true" />{s.label}
                </button>
              ))}
            </PopoverContent>
          </Popover>

          <Popover open={priorityOpen} onOpenChange={setPriorityOpen}>
            <PopoverTrigger asChild>
              <button type="button" aria-label={`Priority: ${currentPriority?.label ?? "None"}`} className={CHIP_CLASS}>
                {currentPriority ? (<><currentPriority.icon className={cn("h-3 w-3", currentPriority.color)} aria-hidden="true" />{currentPriority.label}</>) : (<><Minus className="h-3 w-3 text-muted-foreground" aria-hidden="true" />Priority</>)}
              </button>
            </PopoverTrigger>
            <PopoverContent className={cn(POPOVER_CARD, "w-36")} align="start">
              {PRIORITIES.map((p) => (
                <button type="button" aria-label={`Priority: ${p.label}`} key={p.value} className={cn(POPOVER_ITEM, p.value === form.priority && "bg-[var(--pw-token-accent-soft)] text-foreground")} onClick={() => { updateForm({ priority: p.value }); setPriorityOpen(false); }}>
                  <p.icon className={cn("h-3 w-3", p.color)} aria-hidden="true" />{p.label}
                </button>
              ))}
            </PopoverContent>
          </Popover>

          <button type="button" aria-label="Labels" className={CHIP_CLASS}><Tag className="h-3 w-3" aria-hidden="true" />Labels</button>
          <input aria-label="Upload files" ref={stageFileInputRef} type="file" accept={STAGED_FILE_ACCEPT} className="hidden" onChange={handleStageFilesPicked} multiple />
          <button type="button" aria-label="Upload files" className={CHIP_CLASS} onClick={() => stageFileInputRef.current?.click()} disabled={createIssue.isPending}><Paperclip className="h-3 w-3" aria-hidden="true" />Upload</button>

          <Popover open={moreOpen} onOpenChange={setMoreOpen}>
            <PopoverTrigger asChild>
              <button type="button" aria-label="More work item options" className="inline-flex items-center justify-center rounded-md border border-border bg-card p-1 text-xs text-muted-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                <MoreHorizontal className="h-3 w-3" aria-hidden="true" />
              </button>
            </PopoverTrigger>
            <PopoverContent className={cn(POPOVER_CARD, "w-44")} align="start">
              <button type="button" aria-label="Start date" className={cn(POPOVER_ITEM, "text-muted-foreground")}><Calendar className="h-3 w-3" aria-hidden="true" />Start date</button>
              <button type="button" aria-label="Due date" className={cn(POPOVER_ITEM, "text-muted-foreground")}><Calendar className="h-3 w-3" aria-hidden="true" />Due date</button>
            </PopoverContent>
          </Popover>
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between px-4 py-2.5 border-t border-border bg-muted/30 shrink-0">
          <Button type="button" aria-label="Discard Draft" variant="ghost" size="sm" className="text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={() => { clearDraft(effectiveCompanyId); reset(); closeNewIssue(); }} disabled={createIssue.isPending || !canDiscardDraft}>
            Discard Draft
          </Button>
          <div className="flex items-center gap-3">
            <div className="min-h-5 text-right">
              {createIssue.isPending ? (
                <span className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                  <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />Creating work item...
                </span>
              ) : createIssue.isError ? (
                <span role="alert" className="text-xs text-destructive">{createIssueErrorMessage}</span>
              ) : null}
            </div>
            <Button type="button" aria-label="Create Work Item" size="sm" className="min-w-[8.5rem] bg-primary text-primary-foreground hover:bg-primary/90 tabular-nums focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" disabled={createIssue.isPending} onClick={handleSubmit} aria-busy={createIssue.isPending}>
              <span className="inline-flex items-center justify-center gap-1.5">
                {createIssue.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : null}
                <span>{createIssue.isPending ? "Creating..." : "Create Work Item"}</span>
                {!createIssue.isPending && (
                  <kbd className="ml-0.5 inline-flex items-center rounded border border-primary-foreground/25 bg-primary-foreground/10 px-1 py-0.5 font-mono text-[10px] leading-none text-primary-foreground/85">⌘↵</kbd>
                )}
              </span>
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
