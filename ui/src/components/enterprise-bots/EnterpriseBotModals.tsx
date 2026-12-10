import { useState, type FormEvent } from "react";
import { Bot, Monitor, Plus, X } from "lucide-react";
import type { CompanySecret } from "@paperwork/shared";
import type { BotTerminalTransport, EnterpriseBotCallableBy, EnterpriseBotTeam } from "../../api/enterprise-bots";
import { CreateTeamInline } from "./CreateTeamInline";
import {
  ACTION_BTN_CLASS, INPUT_CLASS, PANEL_CLASS, PRIMARY_BTN_CLASS,
  type AttachBotSubmitPayload, type BotKind, type DataScope,
  type RegisterTerminalSubmitPayload, type TerminalKind,
} from "./enterprise-bots-view-types";

const BACKDROP_CLASS = "fixed inset-0 z-50 flex items-center justify-center bg-foreground/45 p-4 backdrop-blur-[2px]";
const FIELD_LABEL_CLASS = "font-medium text-foreground/85";

export interface AttachConnectorModalProps {
  secrets: CompanySecret[];
  teams: EnterpriseBotTeam[];
  companyId: string;
  busy: boolean;
  onClose: () => void;
  onSubmit: (payload: AttachBotSubmitPayload) => Promise<void>;
  onTeamCreated: (team: EnterpriseBotTeam) => void;
}

export function AttachConnectorModal({
  secrets, teams, companyId, busy, onClose, onSubmit, onTeamCreated,
}: AttachConnectorModalProps) {
  const [name, setName] = useState("");
  const [kind, setKind] = useState<BotKind>("company");
  const [callableBy, setCallableBy] = useState<EnterpriseBotCallableBy>("team");
  const [dataScope, setDataScope] = useState<DataScope>("team");
  const [webhookUrl, setWebhookUrl] = useState("");
  const [secretMode, setSecretMode] = useState<"none" | "existing" | "new">("none");
  const [apiSecretId, setApiSecretId] = useState("");
  const [newSecretName, setNewSecretName] = useState("");
  const [newSecretValue, setNewSecretValue] = useState("");
  const [capabilitiesText, setCapabilitiesText] = useState("");
  const [teamId, setTeamId] = useState("");
  const requiresTeam = kind === "team";
  const teamMissing = requiresTeam && !teamId;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim() || teamMissing) return;
    const capabilities = capabilitiesText.split(",").map((s) => s.trim()).filter(Boolean);
    await onSubmit({
      name: name.trim(), kind, callableBy, dataScope,
      ...(requiresTeam && teamId ? { teamId } : {}),
      webhookUrl: webhookUrl.trim() || null,
      apiSecretId: secretMode === "existing" && apiSecretId ? apiSecretId : null,
      newSecretName: secretMode === "new" ? newSecretName.trim() : undefined,
      newSecretValue: secretMode === "new" ? newSecretValue : undefined,
      capabilities,
    });
  };

  return (
    <div className={BACKDROP_CLASS}>
      <div role="dialog" aria-modal="true" aria-label="커넥터 연결" data-testid="attach-connector-modal" className={`${PANEL_CLASS} w-full max-w-lg space-y-4 p-5`}>
        <div className="flex items-center justify-between border-b border-border pb-3">
          <div className="flex items-center gap-2">
            <Bot className="h-4 w-4 text-primary" aria-hidden />
            <h2 className="text-sm font-semibold text-foreground">커넥터 연결</h2>
          </div>
          <button type="button" aria-label="커넥터 연결 대화상자 닫기" onClick={onClose} className={ACTION_BTN_CLASS}>
            <X className="h-3.5 w-3.5" aria-hidden />
          </button>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3 text-xs">
          <label className="block space-y-1">
            <span className={FIELD_LABEL_CLASS}>봇 이름</span>
            <input required value={name} onChange={(e) => setName(e.target.value)} placeholder="예: Research Copilot" aria-label="봇 이름" className={INPUT_CLASS} />
          </label>

          <div className="grid grid-cols-3 gap-2.5">
            <label className="block space-y-1">
              <span className={FIELD_LABEL_CLASS}>종류</span>
              <select aria-label="봇 종류" value={kind} onChange={(e) => setKind(e.target.value as BotKind)} className={INPUT_CLASS}>
                <option value="personal">personal</option><option value="team">team</option><option value="company">company</option>
              </select>
            </label>
            <label className="block space-y-1">
              <span className={FIELD_LABEL_CLASS}>호출 권한</span>
              <select aria-label="호출 권한" value={callableBy} onChange={(e) => setCallableBy(e.target.value as EnterpriseBotCallableBy)} className={INPUT_CLASS}>
                <option value="self_only">self_only</option><option value="team">team</option><option value="company">company</option>
              </select>
            </label>
            <label className="block space-y-1">
              <span className={FIELD_LABEL_CLASS}>데이터 범위</span>
              <select aria-label="데이터 범위" value={dataScope} onChange={(e) => setDataScope(e.target.value as DataScope)} className={INPUT_CLASS}>
                <option value="self">self</option><option value="team">team</option><option value="company">company</option>
              </select>
            </label>
          </div>

          {requiresTeam && (
            <label className="block space-y-1">
              <span className={FIELD_LABEL_CLASS}>팀</span>
              <select aria-label="봇 팀" value={teamId} onChange={(e) => setTeamId(e.target.value)} className={INPUT_CLASS}>
                <option value="">팀 선택...</option>{teams.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
              </select>
            </label>
          )}

          <label className="block space-y-1">
            <span className={FIELD_LABEL_CLASS}>웹훅 URL (선택)</span>
            <input type="url" value={webhookUrl} onChange={(e) => setWebhookUrl(e.target.value)} placeholder="https://bot.example.com/webhook" aria-label="웹훅 URL" className={INPUT_CLASS} />
          </label>

          <div className="space-y-2 rounded-lg border border-border/80 bg-muted/40 p-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className={FIELD_LABEL_CLASS}>API 시크릿 (선택)</span>
              <select aria-label="API 시크릿 모드" value={secretMode} onChange={(e) => setSecretMode(e.target.value as "none" | "existing" | "new")} className="h-7 rounded-md border border-border bg-card px-2 text-[11px] text-foreground">
                <option value="none">없음</option><option value="existing">기존 시크릿 사용</option><option value="new">새 시크릿 생성</option>
              </select>
            </div>
            {secretMode === "existing" && (
              <select aria-label="기존 시크릿" value={apiSecretId} onChange={(e) => setApiSecretId(e.target.value)} className={INPUT_CLASS}>
                <option value="">회사 시크릿 선택...</option>{secrets.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
            )}
            {secretMode === "new" && (
              <div className="grid grid-cols-2 gap-2">
                <input value={newSecretName} onChange={(e) => setNewSecretName(e.target.value)} placeholder="시크릿 이름 (예: PAPERWORK_CONNECTOR_KEY)" aria-label="새 시크릿 이름" className={INPUT_CLASS} />
                <input type="password" autoComplete="new-password" value={newSecretValue} onChange={(e) => setNewSecretValue(e.target.value)} placeholder="시크릿 값" aria-label="새 시크릿 값" className={INPUT_CLASS} />
              </div>
            )}
          </div>

          <label className="block space-y-1">
            <span className={FIELD_LABEL_CLASS}>역량 (쉼표 구분)</span>
            <input value={capabilitiesText} onChange={(e) => setCapabilitiesText(e.target.value)} placeholder="web.search, doc.summarize" aria-label="역량" className={INPUT_CLASS} />
          </label>

          <div className="flex justify-end gap-2 border-t border-border pt-3">
            <button type="button" onClick={onClose} className={ACTION_BTN_CLASS}>취소</button>
            <button type="submit" disabled={busy || !name.trim() || teamMissing} className={PRIMARY_BTN_CLASS}>
              <Plus className="h-3.5 w-3.5" aria-hidden />{busy ? "연결 중..." : "연결"}
            </button>
          </div>
        </form>
        {requiresTeam && (
          <CreateTeamInline companyId={companyId} onCreated={(team) => { onTeamCreated(team); setTeamId(team.id); }} />
        )}
      </div>
    </div>
  );
}

export interface RegisterTerminalModalProps {
  busy: boolean;
  companyId: string;
  teams: EnterpriseBotTeam[];
  teamsLoadError: string | null;
  onClose: () => void;
  onSubmit: (payload: RegisterTerminalSubmitPayload) => Promise<void>;
  onTeamCreated: (team: EnterpriseBotTeam) => void;
}

export function RegisterTerminalModal({
  busy, companyId, teams, teamsLoadError, onClose, onSubmit, onTeamCreated,
}: RegisterTerminalModalProps) {
  const [name, setName] = useState("");
  const [kind, setKind] = useState<TerminalKind>("personal_terminal");
  const [transport, setTransport] = useState<BotTerminalTransport>("outbound_wss");
  const [teamId, setTeamId] = useState("");
  const requiresTeam = kind === "worker_node";
  const teamMissing = requiresTeam && !teamId;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim() || teamMissing) return;
    await onSubmit({ name: name.trim(), kind, transport, ...(requiresTeam && teamId ? { teamId } : {}) });
  };

  return (
    <div className={BACKDROP_CLASS}>
      <div role="dialog" aria-modal="true" aria-label="Register Terminal" data-testid="register-terminal-modal" className={`${PANEL_CLASS} w-full max-w-md space-y-4 p-5`}>
        <div className="flex items-center justify-between border-b border-border pb-3">
          <div className="flex items-center gap-2">
            <Monitor className="h-4 w-4 text-primary" aria-hidden />
            <h2 className="text-sm font-semibold text-foreground">Register Terminal</h2>
          </div>
          <button type="button" aria-label="Close Register Terminal dialog" onClick={onClose} className={ACTION_BTN_CLASS}>
            <X className="h-3.5 w-3.5" aria-hidden />
          </button>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3 text-xs">
          <label className="block space-y-1">
            <span className={FIELD_LABEL_CLASS}>Terminal Name</span>
            <input required value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. maya-macbook" aria-label="Terminal Name" className={INPUT_CLASS} />
          </label>

          <div className="grid grid-cols-2 gap-2.5">
            <label className="block space-y-1">
              <span className={FIELD_LABEL_CLASS}>Kind</span>
              <select aria-label="Terminal Kind" value={kind} onChange={(e) => setKind(e.target.value as TerminalKind)} className={INPUT_CLASS}>
                <option value="personal_terminal">personal_terminal</option><option value="worker_node">worker_node</option>
              </select>
            </label>
            <label className="block space-y-1">
              <span className={FIELD_LABEL_CLASS}>Transport</span>
              <select aria-label="Terminal Transport" value={transport} onChange={(e) => setTransport(e.target.value as BotTerminalTransport)} className={INPUT_CLASS}>
                <option value="outbound_wss">outbound_wss</option><option value="tailscale_direct">tailscale_direct</option>
              </select>
            </label>
          </div>

          {requiresTeam && (
            <label className="block space-y-1">
              <span className={FIELD_LABEL_CLASS}>Team</span>
              <select aria-label="Terminal Team" value={teamId} onChange={(e) => setTeamId(e.target.value)} className={INPUT_CLASS}>
                <option value="">Select a team...</option>{teams.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
              </select>
              {teamsLoadError ? (
                <span role="note" aria-live="polite" data-teams-error="true" className="text-[11px] text-destructive">
                  Failed to load teams: {teamsLoadError}
                </span>
              ) : teams.length === 0 ? (
                <span role="note" aria-live="polite" data-teams-empty="true" className="text-[11px] text-amber-700 dark:text-amber-400">
                  No teams found for this company. Create a team first.
                </span>
              ) : null}
            </label>
          )}

          <div className="flex justify-end gap-2 border-t border-border pt-3">
            <button type="button" onClick={onClose} className={ACTION_BTN_CLASS}>Cancel</button>
            <button type="submit" disabled={busy || !name.trim() || teamMissing} className={PRIMARY_BTN_CLASS}>
              <Plus className="h-3.5 w-3.5" aria-hidden />{busy ? "Registering..." : "Create Terminal"}
            </button>
          </div>
        </form>
        {requiresTeam && (
          <CreateTeamInline companyId={companyId} onCreated={(team) => { onTeamCreated(team); setTeamId(team.id); }} />
        )}
      </div>
    </div>
  );
}
