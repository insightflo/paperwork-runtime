import type {
  Company,
  UpdateCompanyBranding,
  CompanyDefaultLanguage,
  WorkspaceCapabilitiesSnapshot,
} from "@paperclipai/shared";
import type {
  CompanyDecommissionRequest,
  CompanyDecommissionResponse,
} from "@paperclipai/shared/types/company-decommission";
import { api } from "./client";

export type CompanyStats = Record<string, { agentCount: number; issueCount: number }>;

export const companiesApi = {
  list: () => api.get<Company[]>("/companies"),
  get: (companyId: string) => api.get<Company>(`/companies/${companyId}`),
  capabilities: (companyId: string) =>
    api.get<WorkspaceCapabilitiesSnapshot>(`/companies/${encodeURIComponent(companyId)}/capabilities`),
  stats: () => api.get<CompanyStats>("/companies/stats"),
  create: (data: {
    name: string;
    description?: string | null;
    budgetMonthlyCents?: number;
    defaultLanguage?: CompanyDefaultLanguage;
  }) =>
    api.post<Company>("/companies", data),
  update: (
    companyId: string,
    data: Partial<
      Pick<
        Company,
        "name" | "description" | "status" | "budgetMonthlyCents" | "requireBoardApprovalForNewAgents" | "brandColor" | "logoAssetId" | "workProductRoot" | "defaultLanguage"
      >
    >,
  ) => api.patch<Company>(`/companies/${companyId}`, data),
  updateBranding: (companyId: string, data: UpdateCompanyBranding) =>
    api.patch<Company>(`/companies/${companyId}/branding`, data),
  archive: (companyId: string) => api.post<Company>(`/companies/${companyId}/archive`, {}),
  decommission: (companyId: string, payload: CompanyDecommissionRequest) =>
    api.post<CompanyDecommissionResponse>(`/companies/${encodeURIComponent(companyId)}/decommission`, payload),
  remove: (companyId: string) => api.delete<{ ok: true }>(`/companies/${companyId}`),
};
