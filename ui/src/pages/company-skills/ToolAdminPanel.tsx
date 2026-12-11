import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  CreateToolDefinitionRequest,
  ToolDefinition,
  UpdateToolDefinitionRequest,
} from "@paperwork/shared";
import { Wrench } from "lucide-react";
import { toolDefinitionsApi } from "../../api/tools";
import { EmptyState } from "../../components/EmptyState";
import { PageSkeleton } from "../../components/PageSkeleton";
import { useToast } from "../../context/ToastContext";
import { useCompany } from "../../context/CompanyContext";
import { queryKeys } from "../../lib/queryKeys";
import {
  buildToolPayload,
  emptyToolForm,
  formFromTool,
  isSourceManagedTool,
  resolveToolSelection,
  type ToolFormState,
} from "./toolAdminModel";
import { ToolDefinitionEditor } from "./ToolDefinitionEditor";
import { ToolDefinitionList } from "./ToolDefinitionList";

// Lazy: the MCP gateway panel and its import dialog ship in their own chunk, never in the main bundle.
const McpGatewayPanel = lazy(() => import("./McpGatewayPanel"));

function ToolDefinitionsView({ companyId }: { companyId: string }) {
  const queryClient = useQueryClient();
  const { pushToast } = useToast();
  const { canAdmin } = useCompany();
  const [filter, setFilter] = useState("");
  const [selectedToolId, setSelectedToolId] = useState<string | null>(null);
  const [isCreating, setIsCreating] = useState(false);
  const [form, setForm] = useState<ToolFormState>(emptyToolForm);
  const [formError, setFormError] = useState<string | null>(null);

  const toolsQuery = useQuery({
    queryKey: queryKeys.toolDefinitions.list(companyId),
    queryFn: () => toolDefinitionsApi.list(companyId),
  });

  const tools = toolsQuery.data ?? [];
  const selectedTool = tools.find((tool) => tool.id === selectedToolId) ?? null;
  const filteredTools = useMemo(() => {
    const normalized = filter.trim().toLowerCase();
    if (!normalized) return tools;
    return tools.filter((tool) =>
      `${tool.name} ${tool.description} ${tool.adapterType}`.toLowerCase().includes(normalized),
    );
  }, [filter, tools]);

  useEffect(() => {
    const nextToolId = resolveToolSelection({
      isCreating,
      selectedToolId,
      toolIds: tools.map((tool) => tool.id),
    });
    if (nextToolId !== selectedToolId) setSelectedToolId(nextToolId);
  }, [isCreating, selectedToolId, tools]);

  useEffect(() => {
    setForm(selectedTool ? formFromTool(selectedTool) : emptyToolForm);
    setFormError(null);
  }, [selectedTool]);

  async function refreshTools() {
    await queryClient.invalidateQueries({ queryKey: queryKeys.toolDefinitions.list(companyId) });
  }

  const createTool = useMutation({
    mutationFn: (payload: CreateToolDefinitionRequest) => toolDefinitionsApi.create(companyId, payload),
    onSuccess: async (tool) => {
      await refreshTools();
      setIsCreating(false);
      setSelectedToolId(tool.id);
      pushToast({ tone: "success", title: "Tool created", body: tool.name });
    },
    onError: (error) => {
      pushToast({ tone: "error", title: "Tool creation failed", body: error instanceof Error ? error.message : "Failed to create tool." });
    },
  });

  const updateTool = useMutation({
    mutationFn: ({ toolId, payload }: { toolId: string; payload: UpdateToolDefinitionRequest }) =>
      toolDefinitionsApi.update(companyId, toolId, payload),
    onSuccess: async (tool) => {
      await refreshTools();
      setSelectedToolId(tool.id);
      pushToast({ tone: "success", title: "Tool saved", body: tool.name });
    },
    onError: (error) => {
      pushToast({ tone: "error", title: "Tool save failed", body: error instanceof Error ? error.message : "Failed to save tool." });
    },
  });

  const deleteTool = useMutation({
    mutationFn: (toolId: string) => toolDefinitionsApi.remove(companyId, toolId),
    onSuccess: async () => {
      await refreshTools();
      setSelectedToolId(null);
      pushToast({ tone: "success", title: "Tool deleted" });
    },
    onError: (error) => {
      pushToast({ tone: "error", title: "Tool delete failed", body: error instanceof Error ? error.message : "Failed to delete tool." });
    },
  });

  function startCreate() {
    if (!canAdmin) return;
    setSelectedToolId(null);
    setIsCreating(true);
    setForm(emptyToolForm);
    setFormError(null);
  }

  function selectTool(toolId: string) {
    setIsCreating(false);
    setSelectedToolId(toolId);
  }

  function saveForm() {
    if (!canAdmin) return;
    if (selectedTool && isSourceManagedTool(selectedTool.adapterConfig)) return;
    try {
      const payload = buildToolPayload(form);
      setFormError(null);
      if (selectedTool) {
        updateTool.mutate({ toolId: selectedTool.id, payload });
        return;
      }
      createTool.mutate(payload);
    } catch (error) {
      setFormError(error instanceof Error ? error.message : "Invalid tool definition.");
    }
  }

  function toggleSelectedTool() {
    if (!canAdmin) return;
    if (!selectedTool || isSourceManagedTool(selectedTool.adapterConfig)) return;
    updateTool.mutate({ toolId: selectedTool.id, payload: { enabled: !selectedTool.enabled } });
  }

  function deleteSelectedTool() {
    if (!canAdmin) return;
    if (!selectedTool || isSourceManagedTool(selectedTool.adapterConfig)) return;
    if (window.confirm(`Delete ${selectedTool.name}?`)) {
      deleteTool.mutate(selectedTool.id);
    }
  }

  return (
    <div className="grid min-h-[calc(100vh-12rem)] gap-0 xl:grid-cols-[19rem_minmax(0,1fr)]">
      <ToolDefinitionList
        tools={tools}
        filteredTools={filteredTools}
        selectedToolId={selectedTool?.id ?? null}
        filter={filter}
        isLoading={toolsQuery.isLoading}
        error={toolsQuery.error}
        onFilterChange={setFilter}
        onSelect={selectTool}
        onCreate={startCreate}
      />

      <div className="min-w-0 pl-6">
        {!canAdmin ? (
          <div
            className="mb-3 inline-flex items-center rounded-md border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-800 dark:border-[#f59e0b]/35 dark:bg-[#f59e0b]/12 dark:text-[#fde68a]"
            title="Admin or owner role required to create, edit, enable, test, or delete tool definitions"
          >
            Read-only — admin required to manage tools
          </div>
        ) : null}
        {toolsQuery.isLoading ? (
          <PageSkeleton variant="detail" />
        ) : tools.length === 0 && !selectedTool && !isCreating ? (
          <EmptyState icon={Wrench} message="Create the first company tool definition." />
        ) : (
          <ToolDefinitionEditor
            companyId={companyId}
            selectedTool={selectedTool}
            form={form}
            setForm={setForm}
            formError={formError}
            isSaving={createTool.isPending || updateTool.isPending}
            isDeleting={deleteTool.isPending}
            onSave={saveForm}
            onToggleEnabled={toggleSelectedTool}
            onDelete={deleteSelectedTool}
          />
        )}
      </div>
    </div>
  );
}

type AdminView = "tools" | "gateway";
const ADMIN_VIEWS: Array<{ id: AdminView; label: string }> = [
  { id: "tools", label: "도구 정의" },
  { id: "gateway", label: "MCP 게이트웨이" },
];

export function ToolAdminPanel({ companyId }: { companyId: string }) {
  const [view, setView] = useState<AdminView>("tools");
  return (
    <div>
      <div role="tablist" aria-label="도구 관리 보기" className="flex gap-4 border-b border-border px-4">
        {ADMIN_VIEWS.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={view === item.id}
            className={`-mb-px border-b-2 px-1 py-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring ${
              view === item.id ? "border-primary font-medium text-foreground" : "border-transparent text-muted-foreground hover:text-foreground"
            }`}
            onClick={() => setView(item.id)}
          >
            {item.label}
          </button>
        ))}
      </div>
      {view === "gateway" ? (
        <Suspense fallback={<PageSkeleton variant="detail" />}>
          <McpGatewayPanel companyId={companyId} />
        </Suspense>
      ) : (
        <ToolDefinitionsView companyId={companyId} />
      )}
    </div>
  );
}
