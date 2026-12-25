import { useCallback, useEffect, useRef, useState } from "react";
import { apiBaseUrl, coreApiJson } from "./workflow-core-api.js";
export { apiBaseUrl, coreApiJson } from "./workflow-core-api.js";
import { useCompany } from "../../context/CompanyContext.js";
import { getSelectableWorkflowTools, getWorkflowToolSystemState, type WorkflowToolSystemState } from "./tool-availability.js";
import type { LabelOption, OverviewData, WorkflowRunDetailData, WorkflowToolGrant, WorkflowToolOption } from "./workflow-page-types.js";

export function normalizeLabel(input: Record<string, unknown>): LabelOption {
  return {
    id: String(input.id ?? ""),
    name: String(input.name ?? input.id ?? ""),
    color: typeof input.color === "string" && input.color.trim() ? input.color : "#6366f1",
  };
}

export function useHostContext(): { companyId?: string } {
  const { selectedCompanyId } = useCompany();
  return { companyId: selectedCompanyId ?? "" };
}

export function usePluginData<T>(key: string, params: Record<string, unknown>): {
  data: T | null;
  loading: boolean;
  error: Error | null;
  /** [S7-1 R2] 갱신은 불러온 데이터를 돌려준다 — 호출자(표의 이력 복원 동작)가 그 답의 행으로
   *   초안을 채운다. 회사가 바뀌는 등 폐기된 답은 undefined 로 끝나며 호출자는 아무 것도 하지 않는다. */
  refresh: () => Promise<T | null | undefined>;
} {
  const paramsKey = JSON.stringify(params);
  // [S7-1 R1] 요청 신원(key+params) — 데이터와 오류가 어느 요청에 속하는지 기억한다. 회사나
  //   런이 바뀌면 옛 데이터를 한 렌더도 돌려주지 않고(아래 파생값), 옛 요청의 늦은 답은 상태를
  //   바꾸지 못한다(래프 가드). 같은 회사/런의 실패한 갱신은 데이터를 유지한다(U2).
  const requestKey = `${key}\u0000${paramsKey}`;
  const [loaded, setLoaded] = useState<{ requestKey: string; data: T | null; error: Error | null } | null>(null);
  const [loading, setLoading] = useState(true);
  const latestRequestKeyRef = useRef(requestKey);
  latestRequestKeyRef.current = requestKey;
  // [S7-1b D] 요청 번호 — 각 refresh 호출은 첫 await 전에 동기적으로 번호를 받는다. 같은 신원으로
  //   돌아온 왕복(회사 A→B→A)에서는 신원 가드만으로 옛 요청과 새 요청이 구분되지 않으므로, 마지막으로
  //   적용된(답 또는 오류) 요청보다 오래된 번호의 결과는 상태를 바꾸지 않는다.
  const requestSeqRef = useRef(0);
  const lastAppliedSeqRef = useRef(0);

  const refresh = useCallback(async (): Promise<T | null | undefined> => {
    // 이 클로저의 요청 신원 — 렌더 시점의 paramsKey 와 함께 고정된다.
    const refreshKey = `${key}\u0000${paramsKey}`;
    // [S7-1b D] 이미 떠난 신원의 갱신(예: 회사 전환 뒤에 끝난 저장이 부르는 옛 표의 갱신)은 시작하지
    //   않는다 — 번호를 받고 loading 을 켜면 끝낼 요청이 없어, 지금 회사의 오류가 로딩에 가려진다.
    if (latestRequestKeyRef.current !== refreshKey) return undefined;
    // [S7-1b D] 첫 await 전에 동기적으로 번호를 매긴다.
    const sequence = ++requestSeqRef.current;
    const parsedParams = JSON.parse(paramsKey) as Record<string, unknown>;
    setLoading(true);
    try {
      let nextData: T | null = null;
      if (key === "workflow-overview") {
        const companyId = typeof parsedParams.companyId === "string" ? parsedParams.companyId : "";
        if (!companyId.trim()) {
          nextData = { workflows: [], activeRuns: [], recentRuns: [], projects: [], labels: [] } as T;
        } else {
          nextData = await coreApiJson<T>(`/companies/${encodeURIComponent(companyId)}/workflows/overview`);
        }
      } else if (key === "workflow-run-detail") {
        const runId = typeof parsedParams.runId === "string" ? parsedParams.runId : "";
        if (!runId.trim()) {
          nextData = null;
        } else {
          nextData = await coreApiJson<T>(`/workflow-runs/${encodeURIComponent(runId)}/detail`);
        }
      } else {
        throw new Error(`Unsupported workflow data key: ${key}`);
      }
      if (latestRequestKeyRef.current !== refreshKey) return undefined; // 늦은 옛 답 — 폐기한다.
      // [S7-1b D] 더 새 요청이 이미 적용된 뒤라면 이 답도 폐기한다 — 번호로 폐기된 답은 undefined 로 끝난다.
      if (sequence < lastAppliedSeqRef.current) return undefined;
      lastAppliedSeqRef.current = sequence;
      setLoaded({ requestKey: refreshKey, data: nextData, error: null });
      return nextData;
    } catch (nextError) {
      const error = nextError instanceof Error ? nextError : new Error(String(nextError));
      // [S7-1b D] 신원이 같고 마지막으로 적용된 요청보다 새 요청의 실패만 상태를 기록한다 — 더 새
      //   요청이 이미 적용된 뒤에 도착한 옛 요청의 오류는 아무 것도 바꾸지 않는다(호출자에게는
      //   오늘과 같이 거절이 전달된다).
      if (latestRequestKeyRef.current === refreshKey && sequence >= lastAppliedSeqRef.current) {
        lastAppliedSeqRef.current = sequence;
        // [S7-1 U2] 같은 요청(같은 회사/런)의 실패한 갱신은 이미 불러온 데이터를 유지한다.
        setLoaded((previous) => (previous && previous.requestKey === refreshKey
          ? { requestKey: refreshKey, data: previous.data, error }
          : { requestKey: refreshKey, data: null, error }));
      }
      // [S7-1 U2] 호출자(예: refreshOverview)가 실패를 알 수 있게 거절한다. 상태는 위에서 이미
      //   기록했으므로 여기서 삼키지 않는다.
      throw error;
    } finally {
      // [S7-1b D] loading 은 가장 새 요청과 함께 끝난다 — 오래된 번호의 요청이 끝나도 loading 은
      //   유지되고, 신원이 바뀐 직후의 옛 요청도 loading 을 끝내지 않는다(새 요청이 이어서 시작한다).
      if (latestRequestKeyRef.current === refreshKey && sequence === requestSeqRef.current) {
        setLoading(false);
      }
    }
  }, [key, paramsKey]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    // [S7-1 U2] 초기 로드 실패는 refresh 안에서 error 상태로 기록된다 — 미처리 거절만 막는다.
    void refresh().catch(() => undefined).finally(() => {
      if (cancelled) return;
    });
    return () => {
      cancelled = true;
    };
  }, [refresh]);

  // [S7-1 R1] 소유권 파생값 — 신원이 바뀐 직후의 렌더부터 옛 데이터/옛 오류를 돌려주지 않는다.
  const current = loaded !== null && loaded.requestKey === requestKey ? loaded : null;
  return {
    data: current?.data ?? null,
    loading: current !== null ? loading : true,
    error: current?.error ?? null,
    refresh,
  };
}

export function usePluginAction(key: string): (params: Record<string, unknown>) => Promise<unknown> {
  return useCallback(async (params: Record<string, unknown>) => {
    if (key === "create-workflow") {
      const companyId = String(params.companyId ?? "");
      const workflow = (params.workflow && typeof params.workflow === "object" ? params.workflow : params) as Record<string, unknown>;
      return await coreApiJson(`/companies/${encodeURIComponent(companyId)}/workflows`, {
        method: "POST",
        body: JSON.stringify(workflow),
      });
    }
    if (key === "update-workflow") {
      const workflowId = String(params.workflowId ?? params.id ?? "");
      const workflow = (params.patch && typeof params.patch === "object")
        ? params.patch as Record<string, unknown>
        : (params.workflow && typeof params.workflow === "object" ? params.workflow : params) as Record<string, unknown>;
      const { workflowId: _workflowId, id: _id, companyId: _companyId, patch: _patch, ...patch } = workflow;
      if (patch.projectId === "") patch.projectId = null;
      if (patch.goalId === "") patch.goalId = null;
      return await coreApiJson(`/workflows/${encodeURIComponent(workflowId)}`, {
        method: "PATCH",
        body: JSON.stringify(patch),
      });
    }
    if (key === "delete-workflow") {
      const workflowId = String(params.workflowId ?? params.id ?? "");
      return await coreApiJson(`/workflows/${encodeURIComponent(workflowId)}`, { method: "DELETE" });
    }
    if (key === "start-workflow") {
      const workflowId = String(params.workflowId ?? params.id ?? "");
      const { workflowId: _workflowId, id: _id, companyId: _companyId, ...body } = params;
      return await coreApiJson(`/workflows/${encodeURIComponent(workflowId)}/runs`, {
        method: "POST",
        body: JSON.stringify(body),
      });
    }
    if (key === "resume-run") {
      const runId = String(params.runId ?? params.id ?? "");
      return await coreApiJson(`/workflow-runs/${encodeURIComponent(runId)}/resume`, {
        method: "POST",
        body: JSON.stringify({}),
      });
    }
    if (key === "abort-run" || key === "cancel-run") {
      const runId = String(params.runId ?? params.id ?? "");
      return await coreApiJson(`/workflow-runs/${encodeURIComponent(runId)}/cancel`, {
        method: "POST",
        body: JSON.stringify({ reason: key }),
      });
    }
    if (key === "manual-complete") {
      const issueId = String(params.issueId ?? "");
      return await coreApiJson(`/issues/${encodeURIComponent(issueId)}/workflow/manual-complete`, {
        method: "POST",
        body: JSON.stringify({}),
      });
    }
    if (key === "rerun-step") {
      const stepRunId = String(params.stepRunId ?? "");
      return await coreApiJson(`/workflow-step-runs/${encodeURIComponent(stepRunId)}/rerun`, {
        method: "POST",
        body: JSON.stringify({ issueId: params.issueId ?? undefined }),
      });
    }
    throw new Error(`Unsupported workflow action key: ${key}`);
  }, [key]);
}

function companyLabelsUrl(companyId: string): string {
  return `${apiBaseUrl()}/api/companies/${encodeURIComponent(companyId)}/labels`;
}

export async function fetchCompanyLabels(companyId: string): Promise<LabelOption[]> {
  if (!companyId.trim()) {
    return [];
  }

  try {
    const res = await fetch(companyLabelsUrl(companyId));
    if (!res.ok) {
      return [];
    }
    const raw = await res.json() as Array<Record<string, unknown>>;
    return raw.map(normalizeLabel).filter((label) => label.id);
  } catch {
    return [];
  }
}

export async function createCompanyLabel(companyId: string, name: string, color: string): Promise<LabelOption> {
  const res = await fetch(companyLabelsUrl(companyId), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name, color }),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(text || `레이블 생성 실패 (${res.status})`);
  }
  const payload = await res.json() as Record<string, unknown>;
  return normalizeLabel(payload);
}

function normalizeWorkflowToolOption(input: Record<string, unknown>): WorkflowToolOption {
  const name = String(input.name ?? "");
  return {
    name,
    displayName: String(input.displayName ?? name),
    description: String(input.description ?? ""),
    pluginId: String(input.pluginId ?? ""),
    source: typeof input.source === "string" ? input.source : undefined,
    enabled: typeof input.enabled === "boolean" ? input.enabled : true,
  };
}

async function fetchAvailableWorkflowTools(companyId: string): Promise<{ tools: WorkflowToolOption[]; grants: WorkflowToolGrant[]; toolSystem: WorkflowToolSystemState }> {
  if (!companyId.trim()) {
    return { tools: [], grants: [], toolSystem: { available: false, reason: "No company selected." } };
  }

  const catalogRes = await fetch(`${apiBaseUrl()}/api/companies/${encodeURIComponent(companyId)}/workflows/tools`);
  if (!catalogRes.ok) {
    return { tools: [], grants: [], toolSystem: { available: false, reason: "Workflow tools could not be loaded." } };
  }
  const catalogPayload = await catalogRes.json() as Record<string, unknown>;
  const pageData = catalogPayload && typeof catalogPayload === "object" && !Array.isArray(catalogPayload)
    ? catalogPayload
    : {};
  const sources = pageData.sources && typeof pageData.sources === "object" && !Array.isArray(pageData.sources)
    ? pageData.sources as Record<string, unknown>
    : {};
  const toolRegistry = sources.toolRegistry && typeof sources.toolRegistry === "object" && !Array.isArray(sources.toolRegistry)
    ? sources.toolRegistry as Record<string, unknown>
    : {};
  const coreSource = sources.core && typeof sources.core === "object" && !Array.isArray(sources.core)
    ? sources.core as Record<string, unknown>
    : {};
  const toolsPayload = Array.isArray(pageData.tools) ? pageData.tools : [];
  const allTools = toolsPayload
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object" && !Array.isArray(item)))
    .map(normalizeWorkflowToolOption);
  const tools = getSelectableWorkflowTools(allTools);
  const pluginToolsAvailable = tools.some((tool) => tool.source === "plugin");
  const coreToolsAvailable = tools.some((tool) => tool.source === "core");
  const toolSystem = getWorkflowToolSystemState(allTools, {
    available: coreSource.available === true || coreToolsAvailable || toolRegistry.available === true || pluginToolsAvailable,
    reason: typeof toolRegistry.unavailableReason === "string" ? toolRegistry.unavailableReason : undefined,
  });

  const grantsPayload = Array.isArray(pageData.grants) ? pageData.grants : [];
  const grants: WorkflowToolGrant[] = grantsPayload
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object" && !Array.isArray(item)))
    .map((item) => {
      const d = (item as Record<string, unknown>);
      const inner = (d.data && typeof d.data === "object" && !Array.isArray(d.data)) ? d.data as Record<string, unknown> : {};
      return {
        agentName: String(d.agentName ?? inner.agentName ?? "").trim(),
        toolName: String(d.toolName ?? inner.toolName ?? "").trim(),
      };
    })
    .filter((g) => g.agentName && g.toolName);

  return { tools, grants, toolSystem };
}

export function useAvailableWorkflowTools(companyId: string): { tools: WorkflowToolOption[]; grants: WorkflowToolGrant[]; toolSystem: WorkflowToolSystemState } {
  const [tools, setTools] = useState<WorkflowToolOption[]>([]);
  const [grants, setGrants] = useState<WorkflowToolGrant[]>([]);
  const [toolSystem, setToolSystem] = useState<WorkflowToolSystemState>({ available: false });
  useEffect(() => {
    let cancelled = false;
    void fetchAvailableWorkflowTools(companyId)
      .then((result) => {
        if (!cancelled) {
          setTools(result.tools);
          setGrants(result.grants);
          setToolSystem(result.toolSystem);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setTools([]);
          setGrants([]);
          setToolSystem({ available: false, reason: "Workflow tools could not be loaded." });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [companyId]);
  return { tools, grants, toolSystem };
}

export function useWorkflowOverview(companyId: string | null | undefined) {
  return usePluginData<OverviewData>("workflow-overview", {
    companyId: companyId ?? "",
  });
}

export function useWorkflowRunDetail(runId: string | null | undefined) {
  return usePluginData<WorkflowRunDetailData | null>("workflow-run-detail", {
    runId: runId ?? "",
  });
}

export function formatDateTime(value: string): string {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    return value;
  }

  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(parsed);
}
