import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Copy, FilePlus2, RefreshCw, Save, Trash } from "lucide-react";
import type { MissionPlanTemplate } from "@paperwork/shared";
import { missionPlanTemplatesApi } from "../api/companyInstructions";
import { useToast } from "../context/ToastContext";
import { queryKeys } from "../lib/queryKeys";
import { cn } from "../lib/utils";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import { Input } from "./ui/input";
import { Textarea } from "./ui/textarea";

type Draft = Pick<MissionPlanTemplate, "name" | "selectionDescription" | "instructions" | "enabled">;

const EMPTY_DRAFT: Draft = { name: "", selectionDescription: "", instructions: "", enabled: true };
const PANEL =
  "tactile-card rounded-[12px] border border-[var(--pw-token-border)] bg-[var(--pw-token-bg-surface)] text-[var(--pw-token-text-primary)] shadow-xs";
const INSET =
  "rounded-[10px] border border-[var(--pw-token-border)] bg-[var(--pw-token-surface-25d-bg)]";
const CONTROL =
  "rounded-lg border-[var(--pw-token-border)] bg-[var(--pw-token-bg-surface-raised)] text-xs text-[var(--pw-token-text-primary)] placeholder:text-[var(--pw-token-text-muted)] focus-visible:border-[var(--pw-token-accent)] focus-visible:ring-[var(--pw-token-accent-soft)]";
const OUTLINE_BUTTON =
  "border-[var(--pw-token-border)] bg-[var(--pw-token-bg-surface-raised)] text-[var(--pw-token-text-secondary)] hover:border-[var(--pw-token-nav-active-border)] hover:bg-[var(--pw-token-nav-hover-bg)] hover:text-[var(--pw-token-text-primary)]";
const PRIMARY_BUTTON =
  "border border-[var(--pw-token-nav-active-border)] bg-primary text-primary-foreground hover:bg-primary/90";
const MUTED = "text-[var(--pw-token-text-muted)]";
const LABEL = "text-[10px] font-semibold uppercase tracking-[0.12em] text-[var(--pw-token-text-muted)]";

export function PlanTemplatesPanel({ companyId }: { companyId: string }) {
  const queryClient = useQueryClient();
  const { pushToast } = useToast();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);

  const listQuery = useQuery({
    queryKey: queryKeys.missionPlanTemplates.list(companyId),
    queryFn: () => missionPlanTemplatesApi.list(companyId),
  });
  const templates = listQuery.data?.templates ?? [];
  const selected = templates.find((template) => template.id === selectedId) ?? null;

  useEffect(() => {
    if (!creating && !selectedId && templates[0]) setSelectedId(templates[0].id);
  }, [creating, selectedId, templates]);

  useEffect(() => {
    if (selected && !creating) {
      setDraft({
        name: selected.name,
        selectionDescription: selected.selectionDescription,
        instructions: selected.instructions,
        enabled: selected.enabled,
      });
    }
  }, [creating, selected]);

  const refresh = async () => {
    await queryClient.invalidateQueries({ queryKey: queryKeys.missionPlanTemplates.list(companyId) });
  };

  const saveMutation = useMutation({
    mutationFn: () => creating
      ? missionPlanTemplatesApi.create(companyId, {
          name: draft.name,
          selectionDescription: draft.selectionDescription,
          instructions: draft.instructions,
        })
      : missionPlanTemplatesApi.update(companyId, selected!.id, selected?.origin === "system_default"
          ? { enabled: draft.enabled }
          : draft),
    onSuccess: async (template) => {
      setCreating(false);
      setSelectedId(template.id);
      await refresh();
      pushToast({ tone: "success", title: creating ? "Plan template created" : "Plan template saved", body: template.name });
    },
    onError: (error) => pushToast({ tone: "error", title: "Save failed", body: error instanceof Error ? error.message : "Unable to save plan template." }),
  });

  const duplicateMutation = useMutation({
    mutationFn: () => missionPlanTemplatesApi.duplicate(companyId, selected!.id),
    onSuccess: async (template) => {
      setSelectedId(template.id);
      await refresh();
      pushToast({ tone: "success", title: "Plan template duplicated", body: template.name });
    },
    onError: (error) => pushToast({ tone: "error", title: "Duplicate failed", body: error instanceof Error ? error.message : "Unable to duplicate plan template." }),
  });

  const deleteMutation = useMutation({
    mutationFn: () => missionPlanTemplatesApi.remove(companyId, selected!.id),
    onSuccess: async () => {
      setSelectedId(null);
      await refresh();
      pushToast({ tone: "success", title: "Plan template deleted" });
    },
    onError: (error) => pushToast({ tone: "error", title: "Delete failed", body: error instanceof Error ? error.message : "Unable to delete plan template." }),
  });

  const readOnly = selected?.origin === "system_default" && !creating;
  const canSave = Boolean(draft.name.trim() && draft.selectionDescription.trim() && draft.instructions.trim() && (creating || selected));

  return (
    <div className="grid min-h-[calc(100dvh-15rem)] gap-3 tabular-nums text-[var(--pw-token-text-primary)] xl:grid-cols-[19rem_minmax(0,1fr)]">
      <aside className={cn(PANEL, "flex min-w-0 flex-col overflow-hidden")}>
        <div className="flex items-center justify-between border-b border-[var(--pw-token-border)] px-3 py-2.5">
          <div className="min-w-0">
            <h2 className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[var(--pw-token-text-muted)]">Plan templates</h2>
            <p className={cn("mt-0.5 text-xs tabular-nums", MUTED)}><b className="font-mono font-semibold text-[var(--pw-token-text-primary)]">{templates.length}</b> templates</p>
          </div>
          <Button variant="ghost" size="icon-sm" onClick={() => listQuery.refetch()} title="Refresh plan templates" aria-label="Refresh plan templates" className="size-7 text-[var(--pw-token-text-muted)] hover:bg-[var(--pw-token-nav-hover-bg)] hover:text-[var(--pw-token-text-primary)]">
            <RefreshCw className={cn("size-3.5", listQuery.isFetching && "animate-spin")} />
          </Button>
        </div>
        <div className="border-b border-[var(--pw-token-border)] p-2.5">
          <Button
            variant="outline"
            size="sm"
            className={cn(OUTLINE_BUTTON, "h-8 w-full")}
            onClick={() => { setCreating(true); setSelectedId(null); setDraft(EMPTY_DRAFT); }}
          >
            <FilePlus2 className="mr-2 size-4 text-[var(--pw-token-accent-text)]" />New custom template
          </Button>
        </div>
        {listQuery.isLoading ? <div className={cn("p-4 text-sm", MUTED)}>Loading templates…</div>
          : listQuery.error ? <div className="p-4 text-sm text-[var(--pw-token-danger-text)]">{listQuery.error.message}</div> : (
          <div className="py-1.5">
            {templates.map((template) => (
              <button
                key={template.id}
                type="button"
                onClick={() => { setCreating(false); setSelectedId(template.id); }}
                className={cn(
                  "flex w-full items-start gap-2 border-l-2 border-transparent px-4 py-3 text-left transition-[background-color,border-color] duration-150 hover:bg-[var(--pw-token-nav-hover-bg)]",
                  template.id === selectedId && !creating
                    ? "border-[var(--pw-token-accent)] bg-[var(--pw-token-nav-active-bg)]"
                    : "",
                )}
              >
                <span className={cn("mt-1.5 size-2 shrink-0 rounded-full", template.enabled ? "bg-[var(--pw-token-success)]" : "bg-[var(--pw-token-text-muted)]/50")} />
                <span className="min-w-0">
                  <span className="block truncate text-sm font-medium text-[var(--pw-token-text-primary)]">{template.name}</span>
                  <span className={cn("mt-0.5 block line-clamp-2 text-xs", MUTED)}>{template.selectionDescription}</span>
                </span>
              </button>
            ))}
          </div>
        )}
      </aside>

      <main className={cn(PANEL, "min-w-0 space-y-5 p-4")}>
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--pw-token-border)] pb-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-balance text-sm font-semibold text-[var(--pw-token-text-primary)]">{creating ? "New plan template" : selected?.name ?? "Select a plan template"}</h2>
              {selected && (
                <Badge variant="outline" className="border-[var(--pw-token-nav-active-border)] bg-[var(--pw-token-accent-soft)] text-[10px] font-semibold uppercase tracking-[0.1em] text-[var(--pw-token-accent-text)]">
                  {selected.origin === "system_default" ? "Default" : "Custom"}
                </Badge>
              )}
            </div>
            <p className={cn("mt-1 text-xs text-pretty", MUTED)}>Agents see the name and selection guidance, then fetch the full template when it applies.</p>
          </div>
          <div className="flex items-center gap-2">
            {selected && !creating && (
              <Button variant="outline" size="sm" onClick={() => duplicateMutation.mutate()} disabled={duplicateMutation.isPending} className={cn(OUTLINE_BUTTON, "h-8")}>
                <Copy className="mr-2 size-4 text-[var(--pw-token-accent-text)]" />Duplicate
              </Button>
            )}
            {selected?.origin === "custom" && !creating && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  if (window.confirm(`Delete custom plan template “${selected.name}”?`)) deleteMutation.mutate();
                }}
                disabled={deleteMutation.isPending}
                className="h-8 border-[var(--pw-token-danger)]/35 bg-[var(--pw-token-bg-surface-raised)] text-[var(--pw-token-danger-text)] hover:border-[var(--pw-token-danger)]/60 hover:bg-[var(--pw-token-danger-soft)]"
              >
                <Trash className="mr-2 size-4" />Delete
              </Button>
            )}
            {(creating || selected) && (
              <Button size="sm" onClick={() => saveMutation.mutate()} disabled={!canSave || saveMutation.isPending} className={cn(PRIMARY_BUTTON, "h-8")}>
                <Save className="mr-2 size-4" />Save
              </Button>
            )}
          </div>
        </div>

        {(creating || selected) ? (
          <div className="max-w-4xl space-y-4">
            <div className={cn(INSET, "flex w-fit items-center gap-2 px-3 py-2")}>
              <Checkbox
                id="plan-template-enabled"
                checked={draft.enabled}
                disabled={creating}
                onCheckedChange={(checked) => setDraft((value) => ({ ...value, enabled: checked === true }))}
                className="border-[var(--pw-token-border-strong)] data-[state=checked]:border-[var(--pw-token-success)] data-[state=checked]:bg-[var(--pw-token-success)] data-[state=checked]:text-[var(--pw-token-surface-25d-bg)]"
              />
              <label htmlFor="plan-template-enabled" className="text-sm text-[var(--pw-token-text-secondary)]">Available to planning agents</label>
            </div>
            <label className="block space-y-2">
              <span className={LABEL}>Name</span>
              <Input value={draft.name} disabled={readOnly} maxLength={120} className={CONTROL} onChange={(event) => setDraft((value) => ({ ...value, name: event.target.value }))} />
            </label>
            <label className="block space-y-2">
              <span className={LABEL}>When agents should select it</span>
              <Textarea value={draft.selectionDescription} disabled={readOnly} maxLength={500} className={cn(CONTROL, "min-h-24")} onChange={(event) => setDraft((value) => ({ ...value, selectionDescription: event.target.value }))} />
            </label>
            <label className="block space-y-2">
              <span className={LABEL}>Template instructions</span>
              <Textarea value={draft.instructions} disabled={readOnly} maxLength={16000} spellCheck={false} className={cn(CONTROL, "min-h-72 font-mono text-xs leading-5")} onChange={(event) => setDraft((value) => ({ ...value, instructions: event.target.value }))} />
            </label>
            {readOnly && <p className={cn(INSET, "px-3 py-2 text-xs", MUTED)}>Default template text is maintained by the runtime. You can disable it or duplicate it into an editable custom template.</p>}
          </div>
        ) : <div className={cn(INSET, "p-8 text-sm", MUTED)}>Select a template or create a custom one.</div>}
      </main>
    </div>
  );
}
