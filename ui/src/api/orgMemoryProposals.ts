import type {
  Approval,
  ApprovalStatus,
  CompanyInstructionFileDetail,
} from "@paperclipai/shared";
import { api } from "./client";

export interface OrgMemoryProposalPayload {
  schemaVersion: 1;
  targetPath: string;
  baseSha256: string;
  beforeContent: string;
  proposedContent: string;
  rationale: string;
  diffLines: string[];
  appliedAt?: string | null;
  appliedSha256?: string | null;
}

export type OrgMemoryProposal = Omit<Approval, "type" | "payload"> & {
  type: "org_memory_proposal";
  payload: OrgMemoryProposalPayload;
};

export interface CreateOrgMemoryProposalInput {
  targetPath: string;
  proposedContent: string;
  rationale: string;
  baseSha256?: string;
}

export interface DecideOrgMemoryProposalInput {
  decisionNote?: string | null;
}

export type OrgMemoryAppliedFile = CompanyInstructionFileDetail & {
  sha256: string;
};

export interface ApproveOrgMemoryProposalResult {
  approval: OrgMemoryProposal;
  file: OrgMemoryAppliedFile;
}

function proposalsPath(companyId: string, suffix = ""): string {
  return `/companies/${encodeURIComponent(companyId)}/org-memory/proposals${suffix}`;
}

export const orgMemoryProposalsApi = {
  list: (companyId: string, status?: ApprovalStatus | string) => {
    const trimmed = status?.trim();
    const qs = trimmed ? `?${new URLSearchParams({ status: trimmed }).toString()}` : "";
    return api.get<OrgMemoryProposal[]>(`${proposalsPath(companyId)}${qs}`);
  },
  get: (companyId: string, proposalId: string) =>
    api.get<OrgMemoryProposal>(proposalsPath(companyId, `/${encodeURIComponent(proposalId)}`)),
  propose: (companyId: string, input: CreateOrgMemoryProposalInput) =>
    api.post<OrgMemoryProposal>(proposalsPath(companyId), input),
  approve: (companyId: string, proposalId: string, input?: DecideOrgMemoryProposalInput) =>
    api.post<ApproveOrgMemoryProposalResult>(
      proposalsPath(companyId, `/${encodeURIComponent(proposalId)}/approve`),
      input ?? {},
    ),
  reject: (companyId: string, proposalId: string, input?: DecideOrgMemoryProposalInput) =>
    api.post<OrgMemoryProposal>(
      proposalsPath(companyId, `/${encodeURIComponent(proposalId)}/reject`),
      input ?? {},
    ),
};
