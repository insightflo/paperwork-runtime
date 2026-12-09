import { FileText, Paperclip, X } from "lucide-react";
import { Button } from "@/components/ui/button";

export type StagedIssueFile = {
  id: string;
  file: File;
  kind: "document" | "attachment";
  documentKey?: string;
  title?: string | null;
};

export interface ReusableExecutionWorkspaceOption {
  id: string;
  name: string;
  status: string;
  mode?: string | null;
  branchName?: string | null;
  cwd?: string | null;
}

export const STAGED_FILE_ACCEPT =
  "image/*,application/pdf,text/plain,text/markdown,application/json,text/csv,text/html,.md,.markdown";

export const EXECUTION_WORKSPACE_MODES = [
  { value: "shared_workspace", label: "Context default" },
  { value: "isolated_workspace", label: "New isolated execution context" },
  { value: "reuse_existing", label: "Reuse existing execution context" },
] as const;

export function defaultProjectWorkspaceIdForProject(
  project: {
    workspaces?: Array<{ id: string; isPrimary: boolean }>;
    executionWorkspacePolicy?: { defaultProjectWorkspaceId?: string | null } | null;
  } | null | undefined,
) {
  if (!project) return "";
  return (
    project.executionWorkspacePolicy?.defaultProjectWorkspaceId ??
    project.workspaces?.find((ws) => ws.isPrimary)?.id ??
    project.workspaces?.[0]?.id ??
    ""
  );
}

export function defaultExecutionWorkspaceModeForProject(
  project: { executionWorkspacePolicy?: { enabled?: boolean; defaultMode?: string | null } | null } | null | undefined,
) {
  const mode = project?.executionWorkspacePolicy?.enabled ? project.executionWorkspacePolicy.defaultMode : null;
  if (mode === "isolated_workspace" || mode === "operator_branch" || mode === "adapter_default") {
    return mode === "adapter_default" ? "agent_default" : mode;
  }
  return "shared_workspace";
}

export function issueExecutionWorkspaceModeForExistingWorkspace(mode: string | null | undefined) {
  if (mode === "isolated_workspace" || mode === "operator_branch" || mode === "shared_workspace") return mode;
  if (mode === "adapter_managed" || mode === "cloud_sandbox") return "agent_default";
  return "shared_workspace";
}

function isTextDocumentFile(file: File) {
  const name = file.name.toLowerCase();
  return (
    name.endsWith(".md") || name.endsWith(".markdown") || name.endsWith(".txt") ||
    file.type === "text/markdown" || file.type === "text/plain"
  );
}

function slugifyDocumentKey(input: string) {
  return input.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "document";
}

function titleizeFilename(input: string) {
  return input.split(/[-_ ]+/g).filter(Boolean).map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join(" ");
}

function createUniqueDocumentKey(baseKey: string, stagedFiles: StagedIssueFile[]) {
  const existing = new Set(
    stagedFiles.filter((f) => f.kind === "document").map((f) => f.documentKey).filter((k): k is string => Boolean(k)),
  );
  if (!existing.has(baseKey)) return baseKey;
  let suffix = 2;
  while (existing.has(`${baseKey}-${suffix}`)) suffix += 1;
  return `${baseKey}-${suffix}`;
}

export function stageIncomingIssueFiles(current: StagedIssueFile[], files: File[]): StagedIssueFile[] {
  if (files.length === 0) return current;
  const next = [...current];
  for (const file of files) {
    if (isTextDocumentFile(file)) {
      const baseName = file.name.replace(/\.[^.]+$/, "");
      const documentKey = createUniqueDocumentKey(slugifyDocumentKey(baseName), next);
      next.push({
        id: `${file.name}:${file.size}:${file.lastModified}:${documentKey}`,
        file,
        kind: "document",
        documentKey,
        title: titleizeFilename(baseName),
      });
    } else {
      next.push({ id: `${file.name}:${file.size}:${file.lastModified}`, file, kind: "attachment" });
    }
  }
  return next;
}

function formatFileSize(file: File) {
  if (file.size < 1024) return `${file.size} B`;
  if (file.size < 1024 * 1024) return `${(file.size / 1024).toFixed(1)} KB`;
  return `${(file.size / (1024 * 1024)).toFixed(1)} MB`;
}

const SELECT_CLASS =
  "w-full rounded-md border border-border bg-card px-2 py-1.5 text-xs text-foreground outline-none transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const REMOVE_BTN_CLASS =
  "shrink-0 text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

export interface NewIssueWorkspaceSectionProps {
  executionWorkspaceMode: string;
  selectedExecutionWorkspaceId: string;
  reusableWorkspaces: ReusableExecutionWorkspaceOption[];
  invalidExistingWorkspace?: boolean;
  onModeChange: (mode: string) => void;
  onSelectedWorkspaceChange: (workspaceId: string) => void;
}

export function NewIssueWorkspaceSection({
  executionWorkspaceMode,
  selectedExecutionWorkspaceId,
  reusableWorkspaces,
  invalidExistingWorkspace = false,
  onModeChange,
  onSelectedWorkspaceChange,
}: NewIssueWorkspaceSectionProps) {
  const selectedWorkspace = reusableWorkspaces.find((ws) => ws.id === selectedExecutionWorkspaceId);

  return (
    <div className="px-4 py-3 shrink-0 space-y-1.5 border-t border-border/60">
      <div className="text-xs font-medium text-foreground">Execution context</div>
      <div className="text-[11px] text-muted-foreground">
        Control whether this work item runs in the shared execution context, a new isolated execution context, or an existing one.
      </div>
      <select
        id="new-issue-execution-mode"
        aria-label="Execution context"
        className={SELECT_CLASS}
        value={executionWorkspaceMode}
        onChange={(e) => onModeChange(e.target.value)}
      >
        {EXECUTION_WORKSPACE_MODES.map((option) => (
          <option key={option.value} value={option.value}>{option.label}</option>
        ))}
      </select>
      {executionWorkspaceMode === "reuse_existing" && (
        <select
          id="new-issue-existing-workspace"
          aria-label="Existing execution context"
          aria-invalid={invalidExistingWorkspace ? "true" : undefined}
          className={SELECT_CLASS}
          value={selectedExecutionWorkspaceId}
          onChange={(e) => onSelectedWorkspaceChange(e.target.value)}
        >
          <option value="">Choose an existing execution context</option>
          {reusableWorkspaces.map((ws) => (
            <option key={ws.id} value={ws.id}>
              {ws.name} · {ws.status} · {ws.branchName ?? ws.cwd ?? ws.id.slice(0, 8)}
            </option>
          ))}
        </select>
      )}
      {executionWorkspaceMode === "reuse_existing" && selectedWorkspace && (
        <div className="text-[11px] text-muted-foreground">
          Reusing {selectedWorkspace.name} from {selectedWorkspace.branchName ?? selectedWorkspace.cwd ?? "existing execution context"}.
        </div>
      )}
    </div>
  );
}

export function NewIssueStagedFiles({
  stagedFiles,
  disabled = false,
  onRemove,
}: {
  stagedFiles: StagedIssueFile[];
  disabled?: boolean;
  onRemove: (id: string) => void;
}) {
  if (stagedFiles.length === 0) return null;
  const stagedDocuments = stagedFiles.filter((file) => file.kind === "document");
  const stagedAttachments = stagedFiles.filter((file) => file.kind === "attachment");

  return (
    <div className="mt-4 space-y-3 rounded-[12px] border border-border bg-muted/40 p-3">
      {stagedDocuments.length > 0 && (
        <div className="space-y-2">
          <div className="text-xs font-medium text-muted-foreground">Documents</div>
          {stagedDocuments.map((file) => (
            <div key={file.id} className="flex items-start justify-between gap-3 rounded-md border border-border bg-card px-3 py-2">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="rounded-full border border-border px-2 py-0.5 font-mono text-[10px] uppercase text-muted-foreground">{file.documentKey}</span>
                  <span className="truncate text-sm text-foreground">{file.file.name}</span>
                </div>
                <div className="mt-1 flex items-center gap-2 text-[11px] text-muted-foreground tabular-nums">
                  <FileText className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>{file.title || file.file.name}</span>
                  <span>·</span>
                  <span>{formatFileSize(file.file)}</span>
                </div>
              </div>
              <Button type="button" aria-label={`Remove document: ${file.file.name}`} variant="ghost" size="icon-xs" className={REMOVE_BTN_CLASS} onClick={() => onRemove(file.id)} disabled={disabled} title="Remove document">
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </Button>
            </div>
          ))}
        </div>
      )}
      {stagedAttachments.length > 0 && (
        <div className="space-y-2">
          <div className="text-xs font-medium text-muted-foreground">Attachments</div>
          {stagedAttachments.map((file) => (
            <div key={file.id} className="flex items-start justify-between gap-3 rounded-md border border-border bg-card px-3 py-2">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <Paperclip className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <span className="truncate text-sm text-foreground">{file.file.name}</span>
                </div>
                <div className="mt-1 text-[11px] text-muted-foreground tabular-nums">
                  {file.file.type || "application/octet-stream"} · {formatFileSize(file.file)}
                </div>
              </div>
              <Button type="button" aria-label={`Remove attachment: ${file.file.name}`} variant="ghost" size="icon-xs" className={REMOVE_BTN_CLASS} onClick={() => onRemove(file.id)} disabled={disabled} title="Remove attachment">
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </Button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
