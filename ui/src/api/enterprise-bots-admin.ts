import { api } from "./client";
import type {
  BotCapabilityDataScope, BotCapabilityMatrixEntry, CreateBotInput,
  DecideApprovalResponse, EnterpriseBotCallableBy, EnterpriseBotKind, EnterpriseBotRecord,
} from "./enterprise-bots";

const BASE = "/enterprise-bots";

export interface CreateBotStrictPayload {
  kind: EnterpriseBotKind;
  name: string;
  ownerUserId?: string | null;
  teamId?: string | null;
  agentId?: string | null;
  callableBy?: EnterpriseBotCallableBy;
  webhookUrl?: string | null;
  tokenSecretId?: string | null;
  mintInboundToken?: boolean;
  capabilities?: BotCapabilityMatrixEntry[];
}

export interface RotateBotInboundTokenResponse {
  bot: EnterpriseBotRecord;
  capabilities?: BotCapabilityMatrixEntry[];
  inboundToken?: string;
}

export type ApprovalDecisionAction = "approve" | "deny" | "approved" | "rejected";

function toStrictCapability(
  entry: string | BotCapabilityMatrixEntry,
  defaultCallableBy: EnterpriseBotCallableBy,
  defaultDataScope: BotCapabilityDataScope,
): BotCapabilityMatrixEntry | null {
  if (typeof entry === "string") {
    const capabilityKey = entry.trim();
    return capabilityKey
      ? { capabilityKey, callableBy: defaultCallableBy, dataScope: defaultDataScope, requiresApproval: false }
      : null;
  }
  const capabilityKey = entry.capabilityKey.trim();
  if (!capabilityKey) return null;
  return {
    capabilityKey,
    callableBy: entry.callableBy ?? defaultCallableBy,
    dataScope: entry.dataScope ?? defaultDataScope,
    requiresApproval: Boolean(entry.requiresApproval),
  };
}

/** Maps UI `CreateBotInput` to the exact frozen `.strict()` server `createBotSchema` contract. */
export function buildCreateBotPayload(input: CreateBotInput): CreateBotStrictPayload {
  const defaultCallableBy: EnterpriseBotCallableBy =
    input.callableBy ?? (input.kind === "company" ? "company" : "team");
  const defaultDataScope: BotCapabilityDataScope = input.dataScope ?? "self";
  const payload: CreateBotStrictPayload = {
    kind: input.kind,
    name: input.name.trim(),
    callableBy: defaultCallableBy,
  };
  const ownerUserId = input.ownerUserId?.trim();
  if (ownerUserId) payload.ownerUserId = ownerUserId;
  const teamId = input.teamId?.trim();
  if (teamId) payload.teamId = teamId;
  const agentId = input.agentId?.trim();
  if (agentId) payload.agentId = agentId;
  const webhookUrl = input.webhookUrl?.trim();
  if (webhookUrl) payload.webhookUrl = webhookUrl;
  else if (input.webhookUrl === null) payload.webhookUrl = null;
  const tokenSecretId = input.tokenSecretId?.trim() || input.apiSecretId?.trim() || "";
  if (tokenSecretId) payload.tokenSecretId = tokenSecretId;
  if (typeof input.mintInboundToken === "boolean") payload.mintInboundToken = input.mintInboundToken;
  if (Array.isArray(input.capabilities)) {
    const mapped = input.capabilities
      .map((entry) => toStrictCapability(entry, defaultCallableBy, defaultDataScope))
      .filter((entry): entry is BotCapabilityMatrixEntry => entry !== null);
    if (mapped.length > 0) payload.capabilities = mapped;
  }
  return payload;
}

/** `PATCH /enterprise-bots/companies/:companyId/bots/:botId` with `{ rotateInboundToken: true }`. */
export function rotateBotInboundToken(companyId: string, botId: string) {
  return api.patch<RotateBotInboundTokenResponse>(
    `${BASE}/companies/${encodeURIComponent(companyId)}/bots/${encodeURIComponent(botId)}`,
    { rotateInboundToken: true },
  );
}

/** `POST /companies/:companyId/enterprise-bots/bots/:botId/restore` (mounted on `/api` via `bot-proactive.ts`). */
export function restoreBot(companyId: string, botId: string) {
  return api.post<EnterpriseBotRecord>(
    `/companies/${encodeURIComponent(companyId)}/enterprise-bots/bots/${encodeURIComponent(botId)}/restore`,
    {},
  );
}

/** `DELETE /enterprise-bots/companies/:companyId/teams/:teamId`. */
export function deleteTeam(companyId: string, teamId: string) {
  return api.delete<{ deleted: true; teamId: string }>(
    `${BASE}/companies/${encodeURIComponent(companyId)}/teams/${encodeURIComponent(teamId)}`,
  );
}

/** `POST /enterprise-bots/companies/:companyId/approvals/:approvalId/decision` matching server `.strict()` schema. */
export function decideApprovalWithNote(
  companyId: string,
  approvalId: string,
  decision: ApprovalDecisionAction,
  decisionNote?: string,
) {
  const normalized: "approve" | "deny" = decision === "approve" || decision === "approved" ? "approve" : "deny";
  const trimmed = decisionNote?.trim();
  return api.post<DecideApprovalResponse>(
    `${BASE}/companies/${encodeURIComponent(companyId)}/approvals/${encodeURIComponent(approvalId)}/decision`,
    trimmed ? { decision: normalized, note: trimmed } : { decision: normalized },
  );
}
