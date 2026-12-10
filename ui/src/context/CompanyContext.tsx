import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import type { Company, CompanyDefaultLanguage } from "@paperwork/shared";
import { companiesApi } from "../api/companies";
import { ApiError } from "../api/client";
import { queryKeys } from "../lib/queryKeys";
import type { CompanySelectionSource } from "../lib/company-selection";
import { CompanyLanguageProvider, resolveCompanyLanguage } from "../lib/companyLanguage";
import {
  readMigratedStorageItem,
  writeMigratedStorageItem,
} from "../lib/storage-keys";
type CompanySelectionOptions = { source?: CompanySelectionSource };

export type CompanyRole = "owner" | "admin" | "member" | "viewer";

type CompanyWithRole = Company & {
  myRole?: CompanyRole | null;
};

export function resolveCompanyRole(company: Company | null): CompanyRole {
  const raw = (company as CompanyWithRole | null)?.myRole;
  if (raw === "owner" || raw === "admin" || raw === "member" || raw === "viewer") {
    return raw;
  }
  return "viewer";
}

interface CompanyContextValue {
  companies: Company[];
  selectedCompanyId: string | null;
  selectedCompany: Company | null;
  currentRole: CompanyRole;
  canWrite: boolean;
  canAdmin: boolean;
  isViewer: boolean;
  selectionSource: CompanySelectionSource;
  loading: boolean;
  error: Error | null;
  setSelectedCompanyId: (companyId: string, options?: CompanySelectionOptions) => void;
  reloadCompanies: () => Promise<void>;
  createCompany: (data: {
    name: string;
    description?: string | null;
    budgetMonthlyCents?: number;
    defaultLanguage?: CompanyDefaultLanguage;
  }) => Promise<Company>;
}

const STORAGE_KEY = "paperwork.selectedCompanyId";
const LEGACY_STORAGE_KEY = "paperclip.selectedCompanyId";

export const CompanyContext = createContext<CompanyContextValue | null>(null);

export function CompanyProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const [selectionSource, setSelectionSource] = useState<CompanySelectionSource>("bootstrap");
  const [selectedCompanyId, setSelectedCompanyIdState] = useState<string | null>(() =>
    readMigratedStorageItem(STORAGE_KEY, LEGACY_STORAGE_KEY),
  );

  const { data: companies = [], isLoading, error } = useQuery({
    queryKey: queryKeys.companies.all,
    queryFn: async () => {
      try {
        return await companiesApi.list();
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          return [];
        }
        throw err;
      }
    },
    retry: false,
  });
  const sidebarCompanies = useMemo(
    () => companies.filter((company) => company.status !== "archived"),
    [companies],
  );

  // Auto-select first company when list loads
  useEffect(() => {
    if (companies.length === 0) return;

    const selectableCompanies = sidebarCompanies.length > 0 ? sidebarCompanies : companies;
    const stored = readMigratedStorageItem(STORAGE_KEY, LEGACY_STORAGE_KEY);
    if (stored && selectableCompanies.some((c) => c.id === stored)) return;
    if (selectedCompanyId && selectableCompanies.some((c) => c.id === selectedCompanyId)) return;

    const next = selectableCompanies[0]!.id;
    setSelectedCompanyIdState(next);
    setSelectionSource("bootstrap");
    writeMigratedStorageItem(STORAGE_KEY, LEGACY_STORAGE_KEY, next);
  }, [companies, selectedCompanyId, sidebarCompanies]);

  const setSelectedCompanyId = useCallback((companyId: string, options?: CompanySelectionOptions) => {
    setSelectedCompanyIdState(companyId);
    setSelectionSource(options?.source ?? "manual");
    writeMigratedStorageItem(STORAGE_KEY, LEGACY_STORAGE_KEY, companyId);
  }, []);

  const reloadCompanies = useCallback(async () => {
    await queryClient.invalidateQueries({ queryKey: queryKeys.companies.all });
  }, [queryClient]);

  const createMutation = useMutation({
    mutationFn: (data: {
      name: string;
      description?: string | null;
      budgetMonthlyCents?: number;
      defaultLanguage?: CompanyDefaultLanguage;
    }) =>
      companiesApi.create(data),
    onSuccess: (company) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.companies.all });
      setSelectedCompanyId(company.id);
    },
  });

  const createCompany = useCallback(
    async (data: {
      name: string;
      description?: string | null;
      budgetMonthlyCents?: number;
      defaultLanguage?: CompanyDefaultLanguage;
    }) => {
      return createMutation.mutateAsync(data);
    },
    [createMutation],
  );

  const selectedCompany = useMemo(
    () => companies.find((company) => company.id === selectedCompanyId) ?? null,
    [companies, selectedCompanyId],
  );

  const currentRole = useMemo(
    () => resolveCompanyRole(selectedCompany),
    [selectedCompany],
  );
  const canWrite = currentRole === "owner" || currentRole === "admin" || currentRole === "member";
  const canAdmin = currentRole === "owner" || currentRole === "admin";
  const isViewer = currentRole === "viewer";

  const value = useMemo(
    () => ({
      companies,
      selectedCompanyId,
      selectedCompany,
      currentRole,
      canWrite,
      canAdmin,
      isViewer,
      selectionSource,
      loading: isLoading,
      error: error as Error | null,
      setSelectedCompanyId,
      reloadCompanies,
      createCompany,
    }),
    [
      companies,
      selectedCompanyId,
      selectedCompany,
      currentRole,
      canWrite,
      canAdmin,
      isViewer,
      selectionSource,
      isLoading,
      error,
      setSelectedCompanyId,
      reloadCompanies,
      createCompany,
    ],
  );

  return <CompanyContext.Provider value={value}><CompanyLanguageProvider language={resolveCompanyLanguage(selectedCompany)}>{children}</CompanyLanguageProvider></CompanyContext.Provider>;
}

export function useCompany() {
  const ctx = useContext(CompanyContext);
  if (!ctx) {
    throw new Error("useCompany must be used within CompanyProvider");
  }
  return ctx;
}
