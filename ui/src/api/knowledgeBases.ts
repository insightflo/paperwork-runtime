// [파일 목적] 계층형 KB 트리·검색·노드 상세·lint·공인 토글·CRUD API 클라이언트.
// [외부 연결] ui/src/components/KbTreePanel.tsx, ui/src/components/kb/*, server/src/routes/knowledge-bases.ts.
import { api } from "./client";

export type KbType = "static" | "rag" | "ontology";
export type KbNodeType = "concept" | "entity" | "glossary" | "fact" | "index" | "policy";
export type KbSourceRefType = "mission" | "issue" | "file" | "url" | "pr" | "manual";

function definedPayload<T extends object>(payload: T): Partial<T> {
  return Object.fromEntries(Object.entries(payload).filter(([, value]) => value !== undefined)) as Partial<T>;
}

export interface KbSourceRefDto {
  type: KbSourceRefType;
  id?: string;
  label?: string;
  url?: string;
  updatedAt?: string;
}

export interface KbTreeNodeDto {
  id: string;
  kbId: string;
  parentId: string | null;
  slug: string;
  title: string;
  summary: string;
  nodeType: string;
  certified: boolean;
  status: string;
  tags: string[];
  linkedNodeIds: string[];
  updatedAt: string;
}

export interface KbNodeRowDto extends KbTreeNodeDto {
  companyId: string;
  content: string;
  sourceRefs: KbSourceRefDto[];
  createdAt: string;
}

export interface KbTreeItemDto {
  id: string;
  name: string;
  type: string;
  description: string;
  grantCount: number;
  nodes: KbTreeNodeDto[];
}

export interface CompanyKbTreeDto {
  knowledgeBases: KbTreeItemDto[];
  totalNodes: number;
  truncated: boolean;
}

export interface KbSearchHitDto {
  id: string;
  kbId: string;
  kbName: string;
  slug: string;
  title: string;
  summary: string;
  nodeType: string;
  certified: boolean;
  snippet: string;
  sourceRefs: KbSourceRefDto[];
  score: number;
}

export interface KbNeighborDto {
  id: string;
  title: string;
  summary: string;
  nodeType: string;
  certified: boolean;
}

export interface KbNodeDetailDto {
  id: string;
  kbId: string;
  kbName: string;
  parentId: string | null;
  slug: string;
  title: string;
  summary: string;
  content: string;
  nodeType: string;
  certified: boolean;
  tags: string[];
  sourceRefs: KbSourceRefDto[];
  updatedAt: string;
  children: KbNeighborDto[];
  linkedNodes: KbNeighborDto[];
}

export interface KbLintFindingDto {
  nodeId: string;
  kbId: string;
  code: string;
  detail: string;
}

export interface KbLintResultDto {
  scannedCount: number;
  truncated?: boolean;
  findings: KbLintFindingDto[];
  staleRetireCandidateIds: string[];
  retiredIds: string[];
}

export interface CreateKbPayload {
  name: string;
  type?: KbType;
  description?: string | null;
  grantAllActiveAgents?: boolean;
}

export interface UpsertKbNodePayload {
  slug: string;
  title: string;
  summary?: string;
  content?: string;
  parentId?: string | null;
  nodeType?: KbNodeType;
  certified?: boolean;
  tags?: string[];
  linkedNodeIds?: string[];
  sourceRefs?: KbSourceRefDto[];
}

export type UpdateKbNodePayload = Partial<UpsertKbNodePayload>;

export interface DeleteKbNodeOptions {
  childrenMode?: "reparent" | "cascade";
  force?: boolean;
}

export interface DeleteKbNodeResult {
  deletedIds: string[];
  reparentedCount: number;
}

export const knowledgeBasesApi = {
  tree: (companyId: string): Promise<CompanyKbTreeDto> =>
    api.get<CompanyKbTreeDto>(`/companies/${companyId}/knowledge-bases/tree`),
  search: (companyId: string, q: string, limit = 8): Promise<{ hits: KbSearchHitDto[] }> =>
    api.get<{ hits: KbSearchHitDto[] }>(
      `/companies/${companyId}/knowledge-bases/search?q=${encodeURIComponent(q)}&limit=${limit}`,
    ),
  readNode: (companyId: string, nodeId: string): Promise<KbNodeDetailDto> =>
    api.get<KbNodeDetailDto>(`/companies/${companyId}/knowledge-bases/nodes/${nodeId}`),
  lint: (companyId: string, opts?: { staleDays?: number; autoRetire?: boolean }): Promise<KbLintResultDto> =>
    api.post<KbLintResultDto>(`/companies/${companyId}/knowledge-bases/lint`, opts ?? { autoRetire: false }),
  setCertified: (companyId: string, nodeId: string, certified: boolean): Promise<{ id: string; certified: boolean }> =>
    api.patch<{ id: string; certified: boolean }>(
      `/companies/${companyId}/knowledge-bases/nodes/${nodeId}/certified`,
      { certified },
    ),

  createKb: (companyId: string, payload: CreateKbPayload): Promise<KbTreeItemDto> => {
    const { name, type, description, grantAllActiveAgents } = payload;
    return api.post<KbTreeItemDto>(`/companies/${companyId}/knowledge-bases`, definedPayload({ name, type, description, grantAllActiveAgents }));
  },
  upsertNode: (companyId: string, kbId: string, payload: UpsertKbNodePayload): Promise<KbNodeRowDto> => {
    const { slug, title, summary, content, parentId, nodeType, certified, tags, linkedNodeIds, sourceRefs } = payload;
    return api.post<KbNodeRowDto>(`/companies/${companyId}/knowledge-bases/${kbId}/nodes`, definedPayload({ slug, title, summary, content, parentId, nodeType, certified, tags, linkedNodeIds, sourceRefs }));
  },
  updateNode: (companyId: string, nodeId: string, payload: UpdateKbNodePayload): Promise<KbNodeRowDto> => {
    const { slug, title, summary, content, parentId, nodeType, certified, tags, linkedNodeIds, sourceRefs } = payload;
    return api.patch<KbNodeRowDto>(`/companies/${companyId}/knowledge-bases/nodes/${nodeId}`, definedPayload({ slug, title, summary, content, parentId, nodeType, certified, tags, linkedNodeIds, sourceRefs }));
  },
  deleteNode: (companyId: string, nodeId: string, opts?: DeleteKbNodeOptions): Promise<DeleteKbNodeResult> => {
    const query = new URLSearchParams({
      childrenMode: opts?.childrenMode ?? "reparent",
      force: opts?.force === true ? "true" : "false",
    });
    return api.delete<DeleteKbNodeResult>(
      `/companies/${companyId}/knowledge-bases/nodes/${nodeId}?${query.toString()}`,
    );
  },
};
