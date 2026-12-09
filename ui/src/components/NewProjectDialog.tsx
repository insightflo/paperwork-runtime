import { useId, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useDialog } from "../context/DialogContext";
import { useCompany } from "../context/CompanyContext";
import { projectsApi } from "../api/projects";
import { assetsApi } from "../api/assets";
import { queryKeys } from "../lib/queryKeys";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Maximize2, Minimize2, Calendar, HelpCircle } from "lucide-react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { PROJECT_COLORS } from "@paperwork/shared";
import { cn } from "../lib/utils";
import { useFormDraft } from "../hooks/useFormDraft";
import { MarkdownEditor, type MarkdownEditorRef } from "./MarkdownEditor";
import { StatusBadge } from "./StatusBadge";
import { ChoosePathButton } from "./PathInstructionsModal";

const projectStatuses = [
  { value: "backlog", label: "Backlog" },
  { value: "planned", label: "Planned" },
  { value: "in_progress", label: "In Progress" },
  { value: "completed", label: "Completed" },
  { value: "cancelled", label: "Cancelled" },
];

interface ProjectDraft {
  name: string;
  description: string;
  status: string;
  targetDate: string;
  workspaceLocalPath: string;
  workspaceRepoUrl: string;
}

const isAbsolutePath = (v: string) => v.startsWith("/") || /^[A-Za-z]:[\\/]/.test(v);
const isGitHubRepoUrl = (v: string) => {
  try {
    const u = new URL(v);
    const h = u.hostname.toLowerCase();
    return (h === "github.com" || h === "www.github.com") && u.pathname.split("/").filter(Boolean).length >= 2;
  } catch { return false; }
};
const derivePathName = (v: string) => v.trim().replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean).at(-1) ?? "Local folder";
const deriveRepoName = (v: string) => {
  try { return new URL(v).pathname.split("/").filter(Boolean).at(-1)?.replace(/\.git$/i, "") || "GitHub repo"; }
  catch { return "GitHub repo"; }
};
const formatDraftTime = (ts: number | null) =>
  ts ? new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : null;

const focusRing = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const chipClass = `inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-2 py-1 text-xs text-muted-foreground transition-colors hover:border-foreground/30 hover:bg-accent hover:text-accent-foreground ${focusRing}`;
const fieldClass = "w-full rounded-md border border-input bg-background px-2 py-1 text-xs text-foreground outline-none transition-colors placeholder:text-muted-foreground/70 focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 aria-invalid:border-destructive";

export function NewProjectDialog() {
  const validationId = useId();
  const { newProjectOpen, closeNewProject } = useDialog();
  const { selectedCompanyId, selectedCompany } = useCompany();
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [status, setStatus] = useState("planned");
  const [targetDate, setTargetDate] = useState("");
  const [expanded, setExpanded] = useState(false);
  const [workspaceLocalPath, setWorkspaceLocalPath] = useState("");
  const [workspaceRepoUrl, setWorkspaceRepoUrl] = useState("");
  const [validationError, setValidationError] = useState<string | null>(null);
  const [invalidField, setInvalidField] = useState<"name" | "localPath" | "repoUrl" | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [statusOpen, setStatusOpen] = useState(false);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const descriptionEditorRef = useRef<MarkdownEditorRef>(null);

  const draftValue: ProjectDraft = { name, description, status, targetDate, workspaceLocalPath, workspaceRepoUrl };
  const isDraftEmpty = (d: ProjectDraft) =>
    !d.name.trim() && !d.description.trim() && d.status === "planned" && !d.targetDate && !d.workspaceLocalPath.trim() && !d.workspaceRepoUrl.trim();

  const { hasRestoredDraft, restoredAt, discardDraft, clearDraft } = useFormDraft<ProjectDraft>({
    storageKey: selectedCompanyId ? `paperwork:draft:new-project:${selectedCompanyId}` : null,
    enabled: newProjectOpen,
    value: draftValue,
    isEmpty: isDraftEmpty,
    onRestore: (d) => {
      setName(d.name ?? ""); setDescription(d.description ?? ""); setStatus(d.status || "planned");
      setTargetDate(d.targetDate ?? ""); setWorkspaceLocalPath(d.workspaceLocalPath ?? ""); setWorkspaceRepoUrl(d.workspaceRepoUrl ?? "");
    },
  });

  const isDirty = hasRestoredDraft || !isDraftEmpty(draftValue);
  const createProject = useMutation({
    mutationFn: (data: Record<string, unknown>) => projectsApi.create(selectedCompanyId!, data),
  });
  const uploadDescriptionImage = useMutation({
    mutationFn: async (file: File) => {
      if (!selectedCompanyId) throw new Error("No company selected");
      return assetsApi.uploadImage(selectedCompanyId, file, "projects/drafts");
    },
  });

  function reset() {
    setName(""); setDescription(""); setStatus("planned"); setTargetDate(""); setExpanded(false);
    setWorkspaceLocalPath(""); setWorkspaceRepoUrl(""); setValidationError(null); setInvalidField(null); setConfirmDiscard(false);
  }
  function requestClose() {
    if (isDirty) { setConfirmDiscard(true); return; }
    reset(); closeNewProject();
  }
  async function handleSubmit() {
    if (!selectedCompanyId || createProject.isPending) return;
    if (!name.trim()) {
      setValidationError("Work context name is required."); setInvalidField("name"); nameInputRef.current?.focus(); return;
    }
    const localPath = workspaceLocalPath.trim();
    const repoUrl = workspaceRepoUrl.trim();
    if (localPath && !isAbsolutePath(localPath)) {
      setValidationError("Local folder must be a full absolute path."); setInvalidField("localPath"); return;
    }
    if (repoUrl && !isGitHubRepoUrl(repoUrl)) {
      setValidationError("Repo must use a valid GitHub repo URL."); setInvalidField("repoUrl"); return;
    }
    setValidationError(null); setInvalidField(null);
    try {
      const created = await createProject.mutateAsync({
        name: name.trim(),
        description: description.trim() || undefined,
        status,
        color: PROJECT_COLORS[Math.floor(Math.random() * PROJECT_COLORS.length)],
        ...(targetDate ? { targetDate } : {}),
      });
      if (localPath || repoUrl) {
        await projectsApi.createWorkspace(created.id, {
          name: localPath ? derivePathName(localPath) : deriveRepoName(repoUrl),
          ...(localPath ? { cwd: localPath } : {}),
          ...(repoUrl ? { repoUrl } : {}),
        });
      }
      queryClient.invalidateQueries({ queryKey: queryKeys.projects.list(selectedCompanyId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.projects.detail(created.id) });
      clearDraft(); reset(); closeNewProject();
    } catch { /* surfaced through createProject.isError */ }
  }

  function handleKeyDown(e: React.KeyboardEvent) {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void handleSubmit(); return; }
    if (e.key === "Escape" && isDirty && !statusOpen) { e.preventDefault(); e.stopPropagation(); setConfirmDiscard(true); }
  }

  const restoredTime = formatDraftTime(restoredAt);

  return (
    <Dialog open={newProjectOpen} onOpenChange={(open) => { if (!open) requestClose(); }}>
      <DialogContent
        showCloseButton={false} aria-describedby={undefined}
        className={cn("tactile-card rounded-[12px] border border-border bg-card text-card-foreground shadow-lg p-0 gap-0", expanded ? "sm:max-w-2xl" : "sm:max-w-lg")}
        onKeyDown={handleKeyDown}
        onEscapeKeyDown={(e) => { if (isDirty && !statusOpen) { e.preventDefault(); setConfirmDiscard(true); } }}
      >
        <div className="flex items-center justify-between px-4 py-2.5 border-b border-border bg-muted/40">
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            {selectedCompany && (
              <span className="rounded-md border border-border bg-muted px-1.5 py-0.5 text-xs font-semibold text-muted-foreground tabular-nums">
                {selectedCompany.name.slice(0, 3).toUpperCase()}
              </span>
            )}
            <span className="text-muted-foreground/60">&rsaquo;</span>
            <span className="font-mono text-[11px] font-semibold uppercase tracking-[0.16em] text-muted-foreground">New work context</span>
          </div>
          <div className="flex items-center gap-1">
            <Button type="button" aria-label={expanded ? "Collapse work context dialog" : "Expand work context dialog"} variant="ghost" size="icon-xs" className="text-muted-foreground hover:text-foreground" onClick={() => setExpanded(!expanded)}>
              {expanded ? <Minimize2 className="h-3.5 w-3.5" aria-hidden="true" /> : <Maximize2 className="h-3.5 w-3.5" aria-hidden="true" />}
            </Button>
            <Button type="button" aria-label="Close work context dialog" variant="ghost" size="icon-xs" className="text-muted-foreground hover:text-foreground" onClick={requestClose}>
              <span className="text-lg leading-none" aria-hidden="true">&times;</span>
            </Button>
          </div>
        </div>

        {hasRestoredDraft && !confirmDiscard && (
          <div role="status" className="flex items-center justify-between gap-2 border-b border-border bg-muted/60 px-4 py-1.5 text-xs text-muted-foreground">
            <span className="tabular-nums">Restored unsaved draft{restoredTime ? ` (${restoredTime})` : ""}.</span>
            <button type="button" aria-label="Discard restored draft" className={cn("rounded px-1.5 py-0.5 font-medium text-primary hover:bg-accent", focusRing)} onClick={() => { discardDraft(); reset(); }}>Discard</button>
          </div>
        )}

        {confirmDiscard && (
          <div role="status" aria-live="polite" className="flex items-center justify-between gap-2 border-b border-destructive/30 bg-destructive/10 px-4 py-2 text-xs text-foreground">
            <span>Discard unsaved work context draft?</span>
            <div className="flex items-center gap-1.5">
              <button type="button" aria-label="Keep editing" className={cn("rounded-md border border-border bg-background px-2 py-0.5 font-medium text-foreground hover:bg-accent", focusRing)} onClick={() => setConfirmDiscard(false)}>Keep editing</button>
              <button type="button" aria-label="Discard and close" className={cn("rounded-md bg-destructive px-2 py-0.5 font-medium text-destructive-foreground hover:bg-destructive/90", focusRing)} onClick={() => { discardDraft(); reset(); closeNewProject(); }}>Discard &amp; close</button>
            </div>
          </div>
        )}

        <div className="px-4 pt-4 pb-2 shrink-0">
          <input
            ref={nameInputRef} aria-label="Work context name" aria-required="true"
            aria-invalid={invalidField === "name" ? "true" : undefined}
            aria-describedby={invalidField === "name" ? validationId : undefined}
            className="w-full rounded-sm text-lg font-semibold bg-transparent text-foreground caret-primary outline-none placeholder:text-muted-foreground/70 focus-visible:ring-2 focus-visible:ring-ring"
            placeholder="Work context name" value={name} autoFocus
            onChange={(e) => { setName(e.target.value); if (invalidField === "name") { setValidationError(null); setInvalidField(null); } }}
            onKeyDown={(e) => { if (!e.nativeEvent.isComposing && e.key === "Tab" && !e.shiftKey) { e.preventDefault(); descriptionEditorRef.current?.focus(); } }}
          />
        </div>

        <div className="px-4 pb-2">
          <MarkdownEditor
            ref={descriptionEditorRef} value={description} onChange={setDescription} placeholder="Add description..." bordered={false}
            contentClassName={cn("text-sm text-foreground/80", expanded ? "min-h-[220px]" : "min-h-[120px]")}
            imageUploadHandler={async (file) => (await uploadDescriptionImage.mutateAsync(file)).contentPath}
          />
        </div>

        <div className="px-4 pt-3 pb-3 space-y-3 border-t border-border bg-muted/25">
          <div>
            <div className="mb-1 flex items-center gap-1.5">
              <label htmlFor="new-project-repo-url" className="block text-xs text-muted-foreground">Repo URL</label>
              <span className="text-xs font-medium text-[var(--pw-amber)]">optional</span>
              <Tooltip delayDuration={300}>
                <TooltipTrigger asChild>
                  <button type="button" aria-label="GitHub repo help" className={cn("inline-flex h-3.5 w-3.5 items-center justify-center rounded-sm text-muted-foreground/70 cursor-help", focusRing)}><HelpCircle className="h-3 w-3" aria-hidden="true" /></button>
                </TooltipTrigger>
                <TooltipContent side="top" className="max-w-[240px] text-xs">
                  Link a GitHub repository so agents can clone, read, and push code for this work context.
                </TooltipContent>
              </Tooltip>
            </div>
            <input
              id="new-project-repo-url" className={fieldClass} value={workspaceRepoUrl} aria-label="GitHub repo"
              aria-invalid={invalidField === "repoUrl" ? "true" : undefined}
              aria-describedby={invalidField === "repoUrl" ? validationId : undefined}
              onChange={(e) => { setWorkspaceRepoUrl(e.target.value); if (invalidField === "repoUrl") { setValidationError(null); setInvalidField(null); } }}
              placeholder="https://github.com/org/repo"
            />
          </div>

          <div>
            <div className="mb-1 flex items-center gap-1.5">
              <label htmlFor="new-project-local-folder" className="block text-xs text-muted-foreground">Local folder</label>
              <span className="text-xs font-medium text-[var(--pw-amber)]">optional</span>
              <Tooltip delayDuration={300}>
                <TooltipTrigger asChild>
                  <button type="button" aria-label="Local folder help" className={cn("inline-flex h-3.5 w-3.5 items-center justify-center rounded-sm text-muted-foreground/70 cursor-help", focusRing)}><HelpCircle className="h-3 w-3" aria-hidden="true" /></button>
                </TooltipTrigger>
                <TooltipContent side="top" className="max-w-[240px] text-xs">
                  Set an absolute path on this machine where local agents will read and write files for this work context.
                </TooltipContent>
              </Tooltip>
            </div>
            <div className="flex items-center gap-2">
              <input
                id="new-project-local-folder" className={cn(fieldClass, "font-mono tabular-nums")} value={workspaceLocalPath} aria-label="Local folder"
                aria-invalid={invalidField === "localPath" ? "true" : undefined}
                aria-describedby={invalidField === "localPath" ? validationId : undefined}
                onChange={(e) => { setWorkspaceLocalPath(e.target.value); if (invalidField === "localPath") { setValidationError(null); setInvalidField(null); } }}
                placeholder="/absolute/path/to/execution-context"
              />
              <ChoosePathButton />
            </div>
          </div>

          {validationError && <p id={validationId} role="alert" className="text-xs text-destructive">{validationError}</p>}
        </div>

        <div className="flex items-center gap-1.5 px-4 py-2 border-t border-border bg-muted/40 flex-wrap">
          <Popover open={statusOpen} onOpenChange={setStatusOpen}>
            <PopoverTrigger asChild>
              <button type="button" aria-label={`Status: ${projectStatuses.find((o) => o.value === status)?.label ?? status}`} className={chipClass}><StatusBadge status={status} /></button>
            </PopoverTrigger>
            <PopoverContent className="tactile-card rounded-[12px] border border-border bg-popover text-popover-foreground shadow-md w-40 p-1" align="start">
              {projectStatuses.map((s) => (
                <button
                  type="button" aria-label={`Status: ${s.label}`} key={s.value}
                  className={cn("flex items-center gap-2 w-full px-2 py-1.5 text-xs rounded-md hover:bg-accent hover:text-accent-foreground", focusRing, s.value === status && "bg-accent text-accent-foreground font-medium")}
                  onClick={() => { setStatus(s.value); setStatusOpen(false); }}
                >
                  {s.label}
                </button>
              ))}
            </PopoverContent>
          </Popover>

          <div className="inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-2 py-1 text-xs text-muted-foreground">
            <Calendar className="h-3 w-3 text-[var(--pw-amber)]" aria-hidden="true" />
            <input aria-label="Target date" type="date" className="w-24 bg-transparent text-xs text-foreground outline-none tabular-nums focus-visible:ring-2 focus-visible:ring-ring rounded-sm" value={targetDate} onChange={(e) => setTargetDate(e.target.value)} placeholder="Target date" />
          </div>
        </div>

        <div className="flex items-center justify-between gap-2 px-4 py-2.5 border-t border-border bg-muted/40">
          {createProject.isError ? <p role="alert" className="text-xs text-destructive">Failed to create work context.</p> : <span />}
          <div className="flex items-center gap-2">
            <kbd className="hidden sm:inline-flex items-center rounded border border-border bg-background px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground tabular-nums">⌘↵</kbd>
            <Button type="button" aria-label="Create work context" size="sm" className="tabular-nums" disabled={createProject.isPending} onClick={() => void handleSubmit()}>
              {createProject.isPending ? "Creating…" : "Create work context"}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
