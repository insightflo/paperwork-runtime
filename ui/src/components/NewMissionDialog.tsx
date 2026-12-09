import { useEffect, useId, useRef, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { missionsApi, type CreateMissionInput, type MissionStatus } from "../api/missions";
import { agentsApi } from "../api/agents";
import { projectsApi } from "../api/projects";
import { useDialog } from "../context/DialogContext";
import { useCompany } from "../context/CompanyContext";
import { queryKeys } from "../lib/queryKeys";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Folder, Maximize2, Minimize2, User } from "lucide-react";
import { cn } from "../lib/utils";
import { useFormDraft } from "../hooks/useFormDraft";
import { MarkdownEditor, type MarkdownEditorRef } from "./MarkdownEditor";
import { StatusBadge } from "./StatusBadge";

const statusOptions: { value: MissionStatus; label: string }[] = [
  { value: "planning", label: "Planning" },
  { value: "active", label: "Active" },
  { value: "paused", label: "Paused" },
];

interface MissionDraft {
  title: string;
  description: string;
  status: MissionStatus;
  ownerAgentId: string;
  projectId: string;
}

const formatDraftTime = (ts: number | null) =>
  ts ? new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : null;

const focusRing = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const chipClass = `inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-2 py-1 text-xs text-muted-foreground transition-colors hover:border-foreground/30 hover:bg-accent hover:text-accent-foreground ${focusRing}`;
const popoverClass = "tactile-card rounded-[12px] border border-border bg-popover text-popover-foreground shadow-md p-1";

export function NewMissionDialog() {
  const titleId = useId();
  const errorId = useId();
  const { newMissionOpen, closeNewMission, newMissionDefaults } = useDialog();
  const { selectedCompanyId, selectedCompany } = useCompany();
  const queryClient = useQueryClient();
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [status, setStatus] = useState<MissionStatus>("planning");
  const [ownerAgentId, setOwnerAgentId] = useState("");
  const [expanded, setExpanded] = useState(false);
  const [statusOpen, setStatusOpen] = useState(false);
  const [ownerOpen, setOwnerOpen] = useState(false);
  const [projectId, setProjectId] = useState("");
  const [projectOpen, setProjectOpen] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const descriptionEditorRef = useRef<MarkdownEditorRef>(null);

  const { data: agents } = useQuery({
    queryKey: queryKeys.agents.list(selectedCompanyId!),
    queryFn: () => agentsApi.list(selectedCompanyId!),
    enabled: !!selectedCompanyId && newMissionOpen,
  });
  const { data: projects } = useQuery({
    queryKey: queryKeys.projects.list(selectedCompanyId!),
    queryFn: () => projectsApi.list(selectedCompanyId!),
    enabled: !!selectedCompanyId && newMissionOpen,
  });

  const hasDefaults = Boolean(
    newMissionDefaults?.title || newMissionDefaults?.description || newMissionDefaults?.sourceMissionId || newMissionDefaults?.sourceWorkflowRunId,
  );
  const baseTitle = newMissionDefaults?.title ?? "";
  const baseDescription = newMissionDefaults?.description ?? "";
  const draftValue: MissionDraft = { title, description, status, ownerAgentId, projectId };
  const isDraftEmpty = (d: MissionDraft) =>
    hasDefaults
      ? d.title === baseTitle && d.description === baseDescription && d.status === "planning" && !d.projectId
      : !d.title.trim() && !d.description.trim() && d.status === "planning" && !d.projectId;

  const { hasRestoredDraft, restoredAt, discardDraft, clearDraft } = useFormDraft<MissionDraft>({
    storageKey: selectedCompanyId ? `paperwork:draft:new-mission:${selectedCompanyId}` : null,
    enabled: newMissionOpen,
    value: draftValue,
    skipRestore: hasDefaults,
    isEmpty: isDraftEmpty,
    onRestore: (d) => {
      setTitle(d.title ?? ""); setDescription(d.description ?? ""); setStatus(d.status || "planning");
      if (d.ownerAgentId) setOwnerAgentId(d.ownerAgentId);
      setProjectId(d.projectId ?? "");
    },
  });

  const isDirty = hasRestoredDraft || !isDraftEmpty(draftValue);

  useEffect(() => {
    if (!newMissionOpen || ownerAgentId || !agents || agents.length === 0) return;
    setOwnerAgentId(agents[0]!.id);
  }, [agents, newMissionOpen, ownerAgentId]);

  useEffect(() => {
    if (!newMissionOpen || !newMissionDefaults) return;
    if (newMissionDefaults.title) setTitle(newMissionDefaults.title);
    if (newMissionDefaults.description) setDescription(newMissionDefaults.description);
    if (newMissionDefaults.ownerAgentId) setOwnerAgentId(newMissionDefaults.ownerAgentId);
  }, [newMissionOpen, newMissionDefaults]);

  const createMission = useMutation({
    mutationFn: (data: CreateMissionInput) => missionsApi.create(selectedCompanyId!, data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.missions.list(selectedCompanyId!) });
      clearDraft(); reset(); closeNewMission();
    },
  });

  function reset() {
    setTitle(""); setDescription(""); setStatus("planning"); setOwnerAgentId("");
    setProjectId(""); setExpanded(false); setValidationError(null); setConfirmDiscard(false);
  }
  function requestClose() {
    if (isDirty) { setConfirmDiscard(true); return; }
    reset(); closeNewMission();
  }
  function handleSubmit() {
    if (!selectedCompanyId || createMission.isPending) return;
    if (!title.trim()) { setValidationError("Mission title is required."); titleInputRef.current?.focus(); return; }
    if ((agents ?? []).length === 0) { setValidationError("At least one main executor agent is required."); return; }
    setValidationError(null);
    createMission.mutate({
      title: title.trim(), description: description.trim() || undefined, status,
      ownerAgentId: ownerAgentId || (agents?.[0]?.id ?? ""), projectId: projectId || undefined,
      sourceMissionId: newMissionDefaults?.sourceMissionId, sourceWorkflowRunId: newMissionDefaults?.sourceWorkflowRunId,
    });
  }
  function handleKeyDown(e: React.KeyboardEvent) {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); handleSubmit(); return; }
    if (e.key === "Escape" && isDirty && !statusOpen && !ownerOpen && !projectOpen) {
      e.preventDefault(); e.stopPropagation(); setConfirmDiscard(true);
    }
  }

  const selectedOwner = agents?.find((a) => a.id === ownerAgentId);
  const selectedProject = projects?.find((p) => p.id === projectId);
  const errorMessage = validationError ?? (createMission.isError ? "Failed to create mission." : null);
  const restoredTime = formatDraftTime(restoredAt);

  return (
    <Dialog open={newMissionOpen} onOpenChange={(open) => { if (!open) requestClose(); }}>
      <DialogContent
        showCloseButton={false} aria-modal="true" aria-labelledby={titleId} aria-describedby={undefined}
        className={cn(
          "tactile-card rounded-[12px] border border-border bg-card text-card-foreground shadow-lg p-0 gap-0 flex flex-col max-h-[calc(100dvh-2rem)] overflow-hidden",
          expanded ? "sm:max-w-2xl h-[calc(100dvh-2rem)]" : "sm:max-w-lg",
        )}
        onKeyDown={handleKeyDown}
        onEscapeKeyDown={(e) => { if (isDirty && !statusOpen && !ownerOpen && !projectOpen) { e.preventDefault(); setConfirmDiscard(true); } }}
      >
        <div className="flex items-center justify-between px-4 py-2.5 border-b border-border bg-muted/40 shrink-0">
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            {selectedCompany && (
              <span className="rounded-md border border-border bg-muted px-1.5 py-0.5 text-xs font-semibold text-muted-foreground tabular-nums">
                {selectedCompany.name.slice(0, 3).toUpperCase()}
              </span>
            )}
            <span className="text-muted-foreground/60">&rsaquo;</span>
            <span id={titleId} className="font-mono text-[11px] font-semibold uppercase tracking-[0.16em] text-muted-foreground">New Mission</span>
          </div>
          <div className="flex items-center gap-1">
            <Button type="button" aria-label={expanded ? "Collapse dialog" : "Expand dialog"} variant="ghost" size="icon-xs" className="text-muted-foreground hover:text-foreground" onClick={() => setExpanded(!expanded)}>
              {expanded ? <Minimize2 className="h-3.5 w-3.5" aria-hidden="true" /> : <Maximize2 className="h-3.5 w-3.5" aria-hidden="true" />}
            </Button>
            <Button type="button" aria-label="Close dialog" variant="ghost" size="icon-xs" className="text-muted-foreground hover:text-foreground" onClick={requestClose}>
              <span className="text-lg leading-none" aria-hidden="true">&times;</span>
            </Button>
          </div>
        </div>

        {hasRestoredDraft && !confirmDiscard && (
          <div role="status" className="flex items-center justify-between gap-2 border-b border-border bg-muted/60 px-4 py-1.5 text-xs text-muted-foreground shrink-0">
            <span className="tabular-nums">Restored unsaved draft{restoredTime ? ` (${restoredTime})` : ""}.</span>
            <button type="button" aria-label="Discard restored draft" className={cn("rounded px-1.5 py-0.5 font-medium text-primary hover:bg-accent", focusRing)} onClick={() => { discardDraft(); reset(); }}>Discard</button>
          </div>
        )}

        {confirmDiscard && (
          <div role="status" aria-live="polite" className="flex items-center justify-between gap-2 border-b border-destructive/30 bg-destructive/10 px-4 py-2 text-xs text-foreground shrink-0">
            <span>Discard unsaved mission draft?</span>
            <div className="flex items-center gap-1.5">
              <button type="button" aria-label="Keep editing" className={cn("rounded-md border border-border bg-background px-2 py-0.5 font-medium text-foreground hover:bg-accent", focusRing)} onClick={() => setConfirmDiscard(false)}>Keep editing</button>
              <button type="button" aria-label="Discard and close" className={cn("rounded-md bg-destructive px-2 py-0.5 font-medium text-destructive-foreground hover:bg-destructive/90", focusRing)} onClick={() => { discardDraft(); reset(); closeNewMission(); }}>Discard &amp; close</button>
            </div>
          </div>
        )}

        <div className="px-4 pt-4 pb-2 shrink-0">
          <input
            ref={titleInputRef}
            className="w-full rounded-sm text-lg font-semibold bg-transparent text-foreground caret-primary outline-none placeholder:text-muted-foreground/70 focus-visible:ring-2 focus-visible:ring-ring"
            aria-label="Mission title" aria-required="true" aria-invalid={validationError ? "true" : undefined} aria-describedby={validationError ? errorId : undefined}
            placeholder="Mission title" value={title} autoFocus
            onChange={(e) => { setTitle(e.target.value); if (validationError) setValidationError(null); }}
            onKeyDown={(e) => { if (!e.nativeEvent.isComposing && e.key === "Tab" && !e.shiftKey) { e.preventDefault(); descriptionEditorRef.current?.focus(); } }}
          />
        </div>

        <div className={cn("px-4 pb-2 min-h-0", expanded ? "flex-1" : "shrink-0")}>
          <MarkdownEditor
            ref={descriptionEditorRef} value={description} onChange={setDescription} placeholder="Add description..." bordered={false}
            className="min-w-0 max-w-full overflow-hidden"
            contentClassName={cn(
              "text-sm text-foreground/80 max-w-full overflow-x-hidden overflow-y-auto overscroll-contain whitespace-pre-wrap break-words [overflow-wrap:anywhere]",
              expanded ? "min-h-[220px] max-h-[calc(100dvh-15rem)]" : "min-h-[120px] max-h-[42dvh]",
            )}
          />
        </div>

        <div className="flex items-center gap-1.5 px-4 py-2 border-t border-border bg-muted/40 flex-wrap shrink-0">
          <Popover open={statusOpen} onOpenChange={setStatusOpen}>
            <PopoverTrigger asChild>
              <button type="button" aria-label={`Status: ${status}`} className={chipClass}><StatusBadge status={status} /></button>
            </PopoverTrigger>
            <PopoverContent className={cn(popoverClass, "w-40")} align="start">
              {statusOptions.map((s) => (
                <button key={s.value} type="button" className={cn("flex items-center gap-2 w-full px-2 py-1.5 text-xs rounded-md hover:bg-accent hover:text-accent-foreground capitalize", focusRing, s.value === status && "bg-accent text-accent-foreground font-medium")} onClick={() => { setStatus(s.value); setStatusOpen(false); }}>
                  {s.label}
                </button>
              ))}
            </PopoverContent>
          </Popover>

          <Popover open={ownerOpen} onOpenChange={setOwnerOpen}>
            <PopoverTrigger asChild>
              <button type="button" aria-label="Main executor" className={chipClass}>
                <User className="h-3 w-3 text-primary" aria-hidden="true" />
                {selectedOwner ? selectedOwner.name : "Main executor"}
              </button>
            </PopoverTrigger>
            <PopoverContent className={cn(popoverClass, "w-48")} align="start">
              {(agents ?? []).map((a) => (
                <button key={a.id} type="button" className={cn("flex items-center gap-2 w-full px-2 py-1.5 text-xs rounded-md hover:bg-accent hover:text-accent-foreground truncate", focusRing, a.id === ownerAgentId && "bg-accent text-accent-foreground font-medium")} onClick={() => { setOwnerAgentId(a.id); setOwnerOpen(false); }}>
                  {a.name}
                </button>
              ))}
            </PopoverContent>
          </Popover>

          <Popover open={projectOpen} onOpenChange={setProjectOpen}>
            <PopoverTrigger asChild>
              <button type="button" aria-label="Project" className={chipClass}>
                <Folder className="h-3 w-3 text-primary" aria-hidden="true" />
                {selectedProject ? selectedProject.name : "Project"}
              </button>
            </PopoverTrigger>
            <PopoverContent className={cn(popoverClass, "w-48")} align="start">
              {(projects ?? []).length === 0 ? (
                <div className="px-2 py-1.5 text-xs text-muted-foreground">No projects</div>
              ) : (
                (projects ?? []).map((p) => (
                  <button key={p.id} type="button" className={cn("flex items-center gap-2 w-full px-2 py-1.5 text-xs rounded-md hover:bg-accent hover:text-accent-foreground truncate", focusRing, p.id === projectId && "bg-accent text-accent-foreground font-medium")} onClick={() => { setProjectId(p.id); setProjectOpen(false); }}>
                    <span className="shrink-0 h-3 w-3 rounded-sm" style={{ backgroundColor: p.color ?? "var(--primary)" }} />
                    {p.name}
                  </button>
                ))
              )}
            </PopoverContent>
          </Popover>
        </div>

        <div className="flex items-center justify-between gap-2 px-4 py-2.5 border-t border-border bg-muted/40 shrink-0">
          {errorMessage ? <p id={errorId} role="alert" className="text-xs text-destructive">{errorMessage}</p> : <span />}
          <div className="flex items-center gap-2">
            <kbd className="hidden sm:inline-flex items-center rounded border border-border bg-background px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground tabular-nums">⌘↵</kbd>
            <Button type="button" size="sm" className="tabular-nums" disabled={createMission.isPending || (agents ?? []).length === 0} onClick={handleSubmit}>
              {createMission.isPending ? "Creating…" : "Create mission"}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
