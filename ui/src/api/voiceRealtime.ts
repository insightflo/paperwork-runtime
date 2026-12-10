import { api } from "./client";

export type VoiceSessionStatus = "active" | "completed" | "failed" | "cancelled";
export type TerminalVoiceSessionStatus = "completed" | "failed" | "cancelled";

export interface VoiceRealtimeConfigView {
  configured: boolean;
  enabled: boolean;
  livekitUrl: string | null;
  defaultModel: string;
  hasLivekitApiKey: boolean;
  hasLivekitApiSecret: boolean;
  hasOpenaiApiKey: boolean;
  readyForCalls: boolean;
  updatedAt: string | null;
}

export interface UpsertVoiceRealtimeConfigInput {
  enabled?: boolean;
  livekitUrl?: string | null;
  defaultModel?: string;
  livekitApiKey?: string | null;
  livekitApiSecret?: string | null;
  openaiApiKey?: string | null;
  clearLivekitApiKey?: boolean;
  clearLivekitApiSecret?: boolean;
  clearOpenaiApiKey?: boolean;
}

export interface TestVoiceRealtimeConfigResult {
  ok: boolean;
  livekitUrlValid: boolean;
  hasAllCredentials: boolean;
  tokenMintOk: boolean;
  reason?: string;
}

export interface DeleteVoiceRealtimeConfigResult {
  deleted: boolean;
}

export interface VoiceSessionRecord {
  id: string;
  companyId: string;
  channelId: string | null;
  threadId: string | null;
  agentId: string | null;
  initiatedByUserId: string;
  roomName: string;
  model: string;
  status: VoiceSessionStatus;
  startedAt: string;
  endedAt: string | null;
  durationSec: number;
  inputAudioTokens: number;
  outputAudioTokens: number;
  inputTextTokens: number;
  outputTextTokens: number;
  costCents: number;
  summaryMessageId: string | null;
  costEventId: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface CreateVoiceSessionInput {
  channelId?: string | null;
  threadId?: string | null;
  agentId?: string | null;
  model?: string | null;
  participantName?: string | null;
}

export interface CreateVoiceSessionResult {
  session: VoiceSessionRecord;
  roomUrl: string;
  participantToken: string;
}

export interface CompleteVoiceSessionInput {
  status?: TerminalVoiceSessionStatus;
  durationSec?: number;
  inputAudioTokens?: number;
  outputAudioTokens?: number;
  inputTextTokens?: number;
  outputTextTokens?: number;
  costCents?: number;
  summaryMarkdown?: string | null;
}

export interface CompleteVoiceSessionResult {
  session: VoiceSessionRecord;
  alreadyFinalized: boolean;
  summaryMessageId: string | null;
  costEventId: string | null;
}

const base = (companyId: string) => `/companies/${encodeURIComponent(companyId)}/voice-realtime`;

export const voiceRealtimeApi = {
  getConfig: (companyId: string) => api.get<VoiceRealtimeConfigView>(`${base(companyId)}/config`),
  upsertConfig: (companyId: string, data: UpsertVoiceRealtimeConfigInput) =>
    api.put<VoiceRealtimeConfigView>(`${base(companyId)}/config`, data),
  deleteConfig: (companyId: string) => api.delete<DeleteVoiceRealtimeConfigResult>(`${base(companyId)}/config`),
  testConfig: (companyId: string) => api.post<TestVoiceRealtimeConfigResult>(`${base(companyId)}/config/test`, {}),
  listSessions: (companyId: string, limit?: number) =>
    api.get<VoiceSessionRecord[]>(`${base(companyId)}/sessions${typeof limit === "number" ? `?limit=${encodeURIComponent(String(limit))}` : ""}`),
  createSession: (companyId: string, data: CreateVoiceSessionInput = {}) =>
    api.post<CreateVoiceSessionResult>(`${base(companyId)}/sessions`, data),
  completeSession: (companyId: string, sessionId: string, data: CompleteVoiceSessionInput = {}) =>
    api.post<CompleteVoiceSessionResult>(`${base(companyId)}/sessions/${encodeURIComponent(sessionId)}/complete`, data),
};
