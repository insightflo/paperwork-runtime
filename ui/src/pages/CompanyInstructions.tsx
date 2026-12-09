import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BookOpen, FileText, Plus, RefreshCw, Save, Trash } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { companyInstructionsApi } from "../api/companyInstructions";
import { EmptyState } from "../components/EmptyState";
import { PageSkeleton } from "../components/PageSkeleton";
import { PlanTemplatesPanel } from "../components/PlanTemplatesPanel";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { useCompany } from "../context/CompanyContext";
import { useToast } from "../context/ToastContext";
import { queryKeys } from "../lib/queryKeys";
import { cn } from "../lib/utils";

const DEFAULT_FILE_PATH = "company-common.md";
// Combo 1 tactile cockpit primitives: light-legible cards over obsidian dark surfaces.
const cockpitSectionHeader = "text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-muted-foreground";
const cockpitPanel = "tactile-card";
const CONTROL =
  "h-7 rounded-lg border border-slate-200/90 bg-white px-2 text-xs text-slate-900 outline-none placeholder:text-slate-400 focus:border-cyan-500 focus:ring-2 focus:ring-cyan-500/20 dark:border-border dark:bg-background dark:text-foreground dark:placeholder:text-muted-foreground dark:focus:border-cyan-400 dark:focus:ring-cyan-400/25";
const PRIMARY_CTA = "h-7 rounded-lg bg-cyan-700 px-2.5 text-xs font-semibold text-white hover:bg-cyan-800 dark:bg-cyan-500 dark:text-slate-950 dark:hover:bg-cyan-400";
const GHOST_CTA = "h-7 rounded-lg border border-slate-200/90 bg-white px-2.5 text-xs text-slate-700 hover:border-cyan-500/40 hover:bg-slate-50 dark:border-border dark:bg-background dark:text-foreground dark:hover:border-cyan-400/40 dark:hover:bg-muted";
const MONO_SNIPPET = "whitespace-pre-wrap font-mono";
const planTemplatesCockpitOverrides =
  "[&>div]:gap-3 " +
  "[&>div>aside]:overflow-hidden [&>div>aside]:rounded-xl [&>div>aside]:border [&>div>aside]:border-slate-200/90 [&>div>aside]:bg-white [&>div>aside]:shadow-[inset_0_1px_0_rgba(255,255,255,0.9)] dark:[&>div>aside]:border-border dark:[&>div>aside]:bg-card " +
  "[&>div>main]:rounded-xl [&>div>main]:border [&>div>main]:border-slate-200/90 [&>div>main]:bg-white [&>div>main]:p-4 dark:[&>div>main]:border-border dark:[&>div>main]:bg-card " +
  "[&_h2]:text-[11px] [&_h2]:font-semibold [&_h2]:uppercase [&_h2]:tracking-wider [&_h2]:text-slate-500 dark:[&_h2]:text-muted-foreground " +
  "[&_.border-b.border-border]:border-slate-200/90 dark:[&_.border-b.border-border]:border-border [&_.rounded-md.border.border-border]:border-slate-200/90 dark:[&_.rounded-md.border.border-border]:border-border [&_.rounded-md.border.border-border]:bg-slate-50/95 dark:[&_.rounded-md.border.border-border]:bg-background " +
  "[&_textarea]:whitespace-pre-wrap [&_textarea]:border-slate-200/90 [&_textarea]:bg-white [&_textarea]:font-mono [&_textarea]:text-slate-900 dark:[&_textarea]:border-border dark:[&_textarea]:bg-background dark:[&_textarea]:text-foreground";

function normalizeDraftPath(value: string) {
  return value.trim().replace(/^\/+/, "");
}

export function CompanyInstructions() {
  const { selectedCompanyId, selectedCompany, canWrite = true, currentRole } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const { pushToast } = useToast();
  const queryClient = useQueryClient();
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [newPath, setNewPath] = useState(DEFAULT_FILE_PATH);
  const [draft, setDraft] = useState("");
  const [dirty, setDirty] = useState(false);
  const [activeTab, setActiveTab] = useState("files");

  useEffect(() => {
    setBreadcrumbs([{ label: "Instructions" }]);
  }, [setBreadcrumbs]);

  const bundleQuery = useQuery({
    queryKey: selectedCompanyId ? queryKeys.companyInstructions.bundle(selectedCompanyId) : ["company-instructions", "none"],
    queryFn: () => companyInstructionsApi.bundle(selectedCompanyId!),
    enabled: Boolean(selectedCompanyId),
  });

  const files = bundleQuery.data?.files ?? [];
  const activePath = selectedPath ?? files[0]?.path ?? null;

  useEffect(() => {
    if (!selectedPath && files[0]?.path) setSelectedPath(files[0].path);
  }, [files, selectedPath]);

  const fileQuery = useQuery({
    queryKey: selectedCompanyId && activePath ? queryKeys.companyInstructions.file(selectedCompanyId, activePath) : ["company-instructions", "file", "none"],
    queryFn: () => companyInstructionsApi.file(selectedCompanyId!, activePath!),
    enabled: Boolean(selectedCompanyId && activePath),
  });

  useEffect(() => {
    if (fileQuery.data && !dirty) setDraft(fileQuery.data.content);
  }, [dirty, fileQuery.data]);

  const selectedFile = fileQuery.data;
  const rootPath = bundleQuery.data?.rootPath ?? "";

  const invalidateBundle = () => queryClient.invalidateQueries({ queryKey: queryKeys.companyInstructions.bundle(selectedCompanyId!) });
  const errorBody = (error: unknown, fallback: string) => (error instanceof Error ? error.message : fallback);

  const saveFile = useMutation({
    mutationFn: async () => {
      if (!selectedCompanyId || !activePath) throw new Error("Select a company instruction file first.");
      return companyInstructionsApi.updateFile(selectedCompanyId, activePath, draft);
    },
    onSuccess: async (file) => {
      setDirty(false);
      await Promise.all([
        invalidateBundle(),
        queryClient.invalidateQueries({ queryKey: queryKeys.companyInstructions.file(selectedCompanyId!, file.path) }),
      ]);
      pushToast({ tone: "success", title: "Instruction saved", body: file.path });
    },
    onError: (error) => {
      pushToast({ tone: "error", title: "Save failed", body: errorBody(error, "Failed to save company instruction.") });
    },
  });

  const createFile = useMutation({
    mutationFn: async () => {
      if (!selectedCompanyId) throw new Error("Select a company first.");
      const path = normalizeDraftPath(newPath);
      if (!path) throw new Error("Enter a file path.");
      return companyInstructionsApi.updateFile(selectedCompanyId, path, `# ${path.replace(/\.md$/i, "").replaceAll("-", " ")}\n\n`);
    },
    onSuccess: async (file) => {
      setSelectedPath(file.path);
      setDraft(file.content);
      setDirty(false);
      await invalidateBundle();
      pushToast({ tone: "success", title: "Instruction file created", body: file.path });
    },
    onError: (error) => {
      pushToast({ tone: "error", title: "Create failed", body: errorBody(error, "Failed to create company instruction.") });
    },
  });

  const deleteFile = useMutation({
    mutationFn: async () => {
      if (!selectedCompanyId || !activePath) throw new Error("Select a company instruction file first.");
      return companyInstructionsApi.deleteFile(selectedCompanyId, activePath);
    },
    onSuccess: async () => {
      setSelectedPath(null);
      setDraft("");
      setDirty(false);
      await invalidateBundle();
      pushToast({ tone: "success", title: "Instruction file deleted" });
    },
    onError: (error) => {
      pushToast({ tone: "error", title: "Delete failed", body: errorBody(error, "Failed to delete company instruction.") });
    },
  });

  function saveActiveFile() {
    if (!canWrite) return;
    saveFile.mutate();
  }

  const statusText = useMemo(() => {
    if (saveFile.isPending) return "Saving...";
    if (dirty) return "Unsaved changes";
    if (selectedFile) return `${selectedFile.size.toLocaleString()} bytes`;
    return "No file selected";
  }, [dirty, saveFile.isPending, selectedFile]);

  if (!selectedCompanyId) {
    return <EmptyState icon={BookOpen} message="Select a company to manage instructions." />;
  }

  const totalBytes = files.reduce((sum, file) => sum + file.size, 0);

  return (
    <div className="space-y-2">
      {/* Tight 40px toolbar: section tabs · file status · delete/save actions (files tab only) */}
      <div className="cockpit-toolbar tactile-card min-h-10 h-auto flex-wrap gap-y-1.5 py-1.5 rounded-xl px-2 sm:h-10 sm:flex-nowrap sm:py-0">
        <Tabs value={activeTab} onValueChange={setActiveTab}>
          <TabsList variant="line" className="h-8 text-slate-500 dark:text-muted-foreground [&_[data-state=active]]:text-slate-950 dark:[&_[data-state=active]]:text-foreground [&_[data-state=active]]:after:bg-cyan-600 dark:[&_[data-state=active]]:after:bg-cyan-400">
            <TabsTrigger value="files">Instruction files</TabsTrigger>
            <TabsTrigger value="plan-templates">Plan templates</TabsTrigger>
          </TabsList>
        </Tabs>
        {activeTab === "files" && (
          <div className="flex min-w-0 shrink-0 items-center gap-2">
            {!canWrite && (
              <span
                className="inline-flex items-center rounded-md border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-800 dark:border-amber-400/35 dark:bg-amber-400/12 dark:text-amber-300"
                title="Member, admin, or owner role required to save, create, or delete instruction files"
              >
                Read-only{currentRole ? ` (${currentRole})` : ""}
              </span>
            )}
            <span className={cn("hidden truncate text-[11px] uppercase tracking-[0.16em] sm:block", dirty ? "text-amber-700 dark:text-amber-300" : "text-slate-500 dark:text-muted-foreground")}>{statusText}</span>
            <Button variant="outline" size="sm" onClick={() => { if (!canWrite) return; deleteFile.mutate(); }} disabled={!activePath || deleteFile.isPending || !canWrite}
              title={!canWrite ? "Member, admin, or owner role required to delete instruction files" : undefined}
              className={cn(GHOST_CTA, "text-rose-600 dark:text-rose-300 hover:bg-rose-500/10 dark:hover:bg-rose-400/10")}>
              <Trash className="h-3.5 w-3.5" /> Delete
            </Button>
            <Button size="sm" onClick={saveActiveFile} disabled={!activePath || saveFile.isPending || !dirty || !canWrite} title={!canWrite ? "Member, admin, or owner role required to save instruction files" : undefined} className={PRIMARY_CTA}>
              {saveFile.isPending ? <RefreshCw className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />} Save
            </Button>
          </div>
        )}
      </div>

      {activeTab === "plan-templates" ? (
        <div className={planTemplatesCockpitOverrides}>
          <PlanTemplatesPanel companyId={selectedCompanyId} />
        </div>
      ) : (
        <div className="space-y-2">
          {/* 1-row cockpit strip: file roster · total size · save state · bundle root */}
          <div className="cockpit-strip grid h-auto w-full grid-cols-2 gap-0 rounded-xl shadow-[inset_0_1px_0_rgba(255,255,255,0.9),0_1px_2px_rgba(15,23,42,0.04)] dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.06),0_4px_20px_-8px_rgba(0,0,0,0.65)] sm:flex sm:h-10" role="group" aria-label="Instruction files summary">
            <div className="cockpit-cell min-w-0 flex-1 justify-center"><span className="truncate uppercase tracking-wide">Files</span><b className="ml-1">{bundleQuery.data ? files.length : "—"}</b></div>
            <div className="cockpit-cell min-w-0 flex-1 justify-center"><span className="truncate uppercase tracking-wide">Total size</span><b className="ml-1 min-w-0 truncate font-mono">{bundleQuery.data ? `${totalBytes.toLocaleString()} B` : "—"}</b></div>
            <div className="cockpit-cell min-w-0 flex-1 justify-center">
              <span aria-hidden className={cn("h-1.5 w-1.5 shrink-0 rounded-full", saveFile.isPending ? "bg-cyan-600 dark:bg-cyan-400" : dirty ? "bg-amber-500 dark:bg-amber-400" : "bg-emerald-500 dark:bg-emerald-400")} />
              <span className="truncate uppercase tracking-wide">Draft</span>
              <b className={cn("ml-1 min-w-0 truncate", dirty && "text-amber-700 dark:text-amber-300")}>{saveFile.isPending ? "Saving" : dirty ? "Unsaved" : "Saved"}</b>
            </div>
            <div className="cockpit-cell min-w-0 flex-1 justify-center"><span className="truncate uppercase tracking-wide">Company</span><b className="ml-1 truncate">{selectedCompany?.name ?? "—"}</b></div>
            <div className="cockpit-cell col-span-2 min-w-0 flex-[2] justify-center sm:col-span-1" title={rootPath}><span className="truncate uppercase tracking-wide">Root</span><b className="ml-1 truncate font-mono">{rootPath || "—"}</b></div>
          </div>

          <div className="grid min-h-[calc(100vh-15rem)] gap-3 xl:grid-cols-[20rem_minmax(0,1fr)]">
            <aside className={cn("flex min-w-0 flex-col overflow-hidden", cockpitPanel)}>
              <div className="border-b border-slate-200/90 bg-slate-50/95 dark:border-border dark:bg-background px-3 py-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <h1 className={cockpitSectionHeader}>Instructions</h1>
                    <p className="text-xs text-slate-500 dark:text-muted-foreground"><b className="font-mono font-semibold text-slate-950 dark:text-foreground">{files.length}</b> company files</p>
                  </div>
                  <Button variant="ghost" size="icon-sm" onClick={() => bundleQuery.refetch()} disabled={bundleQuery.isFetching}
                    title="Refresh company instructions" className="size-7 text-slate-500 dark:text-muted-foreground hover:text-slate-900 dark:hover:text-foreground">
                    <RefreshCw className={cn("h-3.5 w-3.5", bundleQuery.isFetching && "animate-spin")} />
                  </Button>
                </div>
                <p className={cn("mt-1.5 truncate text-[11px] text-slate-500 dark:text-muted-foreground", MONO_SNIPPET)} title={rootPath}>
                  {rootPath || selectedCompany?.name}
                </p>
                <div className="mt-2 flex items-center gap-1.5">
                  <Input
                    value={newPath}
                    onChange={(event) => setNewPath(event.target.value)}
                    placeholder="common/research.md"
                    aria-label="New instruction file path"
                    disabled={!canWrite}
                    className={cn(CONTROL, "h-7 flex-1 font-mono")}
                  />
                  <Button variant="ghost" size="icon-sm" onClick={() => { if (!canWrite) return; createFile.mutate(); }} disabled={createFile.isPending || !canWrite}
                    title={!canWrite ? "Member, admin, or owner role required to create instruction files" : "Create instruction file"} className="size-7 text-slate-500 dark:text-muted-foreground hover:text-slate-900 dark:hover:text-foreground">
                    {createFile.isPending ? <RefreshCw className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}
                  </Button>
                </div>
              </div>

              {bundleQuery.isLoading ? (
                <PageSkeleton variant="list" />
              ) : bundleQuery.error ? (
                <div className="px-3 py-6 text-xs text-destructive">{bundleQuery.error.message}</div>
              ) : files.length === 0 ? (
                <div className="px-3 py-6 text-xs text-slate-500 dark:text-muted-foreground">No company instructions yet.</div>
              ) : (
                <div className="divide-y divide-slate-200/90 dark:divide-border">
                  {files.map((file) => (
                    <button
                      key={file.path}
                      type="button"
                      aria-pressed={file.path === activePath}
                      onClick={() => {
                        setSelectedPath(file.path);
                        setDirty(false);
                      }}
                      className={cn(
                        "flex h-8 w-full cursor-pointer items-center gap-2 px-3 text-left text-xs outline-none transition-colors focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-cyan-500 dark:focus-visible:ring-cyan-400",
                        file.path === activePath
                          ? "bg-cyan-500/10 text-slate-950 shadow-[inset_2px_0_0_var(--pw-cobalt)] dark:bg-cyan-400/12 dark:text-foreground dark:shadow-[inset_2px_0_0_var(--pw-cobalt)]"
                          : "text-slate-500 dark:text-muted-foreground hover:bg-slate-50 dark:hover:bg-muted hover:text-slate-900 dark:hover:text-foreground",
                      )}
                    >
                      <FileText className="h-3.5 w-3.5 shrink-0" />
                      <span className={cn("min-w-0 flex-1 truncate font-mono", MONO_SNIPPET)} title={file.path}>{file.path}</span>
                      <span className="shrink-0 text-[10px] text-slate-400 dark:text-muted-foreground">{file.size.toLocaleString()} B</span>
                    </button>
                  ))}
                </div>
              )}
            </aside>

            <main className={cn("flex min-w-0 flex-col", cockpitPanel)}>
              <div className="flex min-w-0 items-center gap-2 border-b border-slate-200/90 bg-slate-50/95 dark:border-border dark:bg-background px-3 py-1.5">
                <h2 className={cn("min-w-0 flex-1 truncate font-mono text-xs font-semibold text-slate-950 dark:text-foreground", MONO_SNIPPET)} title={activePath ?? undefined}>
                  {activePath ?? "Company instructions"}
                </h2>
                <span className={cn("hidden truncate text-[11px] uppercase tracking-[0.16em] md:block", dirty ? "text-amber-700 dark:text-amber-300" : "text-slate-500 dark:text-muted-foreground")}>{statusText}</span>
              </div>

              {fileQuery.isLoading && activePath ? (
                <PageSkeleton variant="detail" />
              ) : fileQuery.error ? (
                <div className={cn("px-3 py-6 font-mono text-xs text-destructive", MONO_SNIPPET)}>
                  {fileQuery.error.message}
                </div>
              ) : activePath ? (
                <Textarea
                  value={draft}
                  onChange={(event) => {
                    if (!canWrite) return;
                    setDraft(event.target.value);
                    setDirty(true);
                  }}
                  readOnly={!canWrite}
                  spellCheck={false}
                  aria-label={`Instruction file ${activePath}`}
                  className={cn("min-h-[calc(100vh-14rem)] flex-1 resize-none rounded-none border-0 bg-white dark:bg-background text-xs leading-5 text-slate-950 dark:text-foreground shadow-none focus-visible:ring-0 focus-visible:ring-inset focus-visible:ring-cyan-500 dark:focus-visible:ring-cyan-400", MONO_SNIPPET)}
                />
              ) : (
                <div className="px-3 py-10 text-xs text-slate-500 dark:text-muted-foreground">
                  Create or select a company instruction file.
                </div>
              )}
            </main>
          </div>
        </div>
      )}
    </div>
  );
}
