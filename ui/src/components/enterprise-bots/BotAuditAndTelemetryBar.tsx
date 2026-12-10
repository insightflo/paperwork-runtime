import { Component, useMemo, useState, type ErrorInfo, type ReactNode } from "react";
import { Activity, AlertTriangle, Copy, RefreshCw } from "lucide-react";
import type { ChannelAuditEntry } from "./ChannelInvokePreview";
import { ACTION_BTN_CLASS, PANEL_CLASS, type ClientTerminal, type EnterpriseBot } from "./enterprise-bots-view-types";

export interface EnterpriseTabErrorBoundaryProps { resetKey?: string; children: ReactNode; }
interface BoundaryState { hasError: boolean; message: string; }

export class EnterpriseTabErrorBoundary extends Component<EnterpriseTabErrorBoundaryProps, BoundaryState> {
  state: BoundaryState = { hasError: false, message: "" };
  static getDerivedStateFromError(error: Error): BoundaryState {
    return { hasError: true, message: error?.message || "탭을 표시하는 중 오류가 발생했습니다." };
  }
  componentDidCatch(_error: Error, _info: ErrorInfo) { /* rendered inline with retry */ }
  componentDidUpdate(prevProps: EnterpriseTabErrorBoundaryProps) {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) this.setState({ hasError: false, message: "" });
  }
  private handleReset = () => this.setState({ hasError: false, message: "" });

  render() {
    if (!this.state.hasError) return this.props.children;
    return (
      <div
        role="alert"
        data-testid="enterprise-tab-error-boundary"
        className={`${PANEL_CLASS} flex flex-wrap items-center justify-between gap-3 border-destructive/40 bg-destructive/5 px-4 py-3 text-xs text-destructive`}
      >
        <div className="flex min-w-0 items-center gap-2">
          <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden />
          <div className="min-w-0">
            <p className="font-semibold text-foreground">화면 일부를 렌더링하지 못했습니다.</p>
            <p className="truncate text-[11px] text-muted-foreground">{this.state.message}</p>
          </div>
        </div>
        <button
          type="button"
          data-error-boundary-retry
          onClick={this.handleReset}
          className="inline-flex h-7.5 cursor-pointer items-center gap-1.5 rounded-lg bg-primary px-3 text-xs font-semibold text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <RefreshCw className="h-3.5 w-3.5" aria-hidden />
          다시 시도
        </button>
      </div>
    );
  }
}

export interface SafeAuditExportRow {
  id: string; timestamp: string; actor: string; action: string; outcome: string; detail: string | null;
}

const SECRET_PATTERN = /\b(?:pcp_(?:bot|term)_[A-Za-z0-9_-]+|Bearer\s+[A-Za-z0-9._-]+|sk-[A-Za-z0-9_-]+)\b/gi;
const sanitizeDetail = (detail: string | null | undefined): string | null =>
  detail ? detail.replace(SECRET_PATTERN, "[REDACTED]") : null;

/** Allowlists strictly non-secret audit fields and redacts token-like substrings before export. */
export function buildSafeAuditExport(entries: ReadonlyArray<ChannelAuditEntry>): SafeAuditExportRow[] {
  return entries.map((e) => ({
    id: String(e.id), timestamp: String(e.timestamp), actor: String(e.actor),
    action: String(e.action), outcome: String(e.outcome), detail: sanitizeDetail(e.detail),
  }));
}

export interface BotAuditDrilldownBarProps {
  entries: ChannelAuditEntry[];
  bots: Pick<EnterpriseBot, "id" | "name">[];
  terminals: Pick<ClientTerminal, "id" | "name">[];
  onExport?: (json: string) => void;
}

export function BotAuditDrilldownBar({ entries, bots, terminals, onExport }: BotAuditDrilldownBarProps) {
  const [targetFilter, setTargetFilter] = useState("");
  const [exportStatus, setExportStatus] = useState<string | null>(null);

  const selectedTarget = useMemo(() => {
    if (!targetFilter) return null;
    const [kind, id] = targetFilter.split(":");
    const item = kind === "bot" ? bots.find((b) => b.id === id) : terminals.find((t) => t.id === id);
    return item ? { id: item.id, name: item.name } : null;
  }, [targetFilter, bots, terminals]);

  const filtered = useMemo(() => {
    if (!selectedTarget) return entries;
    const needles = [selectedTarget.id.toLowerCase(), selectedTarget.name.toLowerCase()].filter(Boolean);
    return entries.filter((ev) => {
      const hay = `${ev.actor} ${ev.action} ${ev.detail ?? ""}`.toLowerCase();
      return needles.some((n) => hay.includes(n));
    });
  }, [entries, selectedTarget]);

  const handleExport = async () => {
    const payload = JSON.stringify({ exportedAt: new Date().toISOString(), count: filtered.length, events: buildSafeAuditExport(filtered) }, null, 2);
    onExport?.(payload);
    if (typeof window !== "undefined" && typeof URL.createObjectURL === "function") {
      try {
        const url = URL.createObjectURL(new Blob([payload], { type: "application/json" }));
        const a = document.createElement("a");
        a.href = url;
        a.download = "enterprise-bots-audit.json";
        a.click();
        URL.revokeObjectURL(url);
        setExportStatus(`${filtered.length}건 JSON 저장됨`);
        return;
      } catch {
        // Fallback to clipboard below.
      }
    }
    try {
      await navigator.clipboard?.writeText(payload);
      setExportStatus(`${filtered.length}건 클립보드 복사됨`);
    } catch {
      setExportStatus(`${filtered.length}건 내보내기 준비됨`);
    }
  };

  return (
    <section
      data-testid="bot-audit-telemetry-bar"
      aria-label="감사 로그 드릴다운 및 사용량 안내"
      className={`${PANEL_CLASS} flex flex-wrap items-center justify-between gap-2.5 bg-card px-3 py-2 text-xs text-foreground`}
    >
      <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
        <span className="inline-flex items-center gap-1.5 font-semibold text-foreground">
          <Activity className="h-3.5 w-3.5 text-primary" aria-hidden />
          감사 드릴다운
        </span>
        <select
          aria-label="감사 로그 대상 필터"
          data-audit-target-filter
          value={targetFilter}
          onChange={(e) => { setTargetFilter(e.target.value); setExportStatus(null); }}
          className="h-7 min-w-0 max-w-full rounded-lg border border-border bg-background px-2 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <option value="">전체 대상 ({entries.length})</option>
          {bots.length > 0 && (
            <optgroup label="커넥터">
              {bots.map((b) => <option key={b.id} value={`bot:${b.id}`}>{b.name}</option>)}
            </optgroup>
          )}
          {terminals.length > 0 && (
            <optgroup label="런타임 노드">
              {terminals.map((t) => <option key={t.id} value={`terminal:${t.id}`}>{t.name}</option>)}
            </optgroup>
          )}
        </select>
        <span data-audit-filtered-count className="font-mono text-[11px] text-muted-foreground">
          {filtered.length}건 표시
        </span>
      </div>

      <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
        <span
          data-usage-pending
          className="inline-flex items-center gap-1 rounded-full border border-border bg-muted/60 px-2 py-0.5 text-[11px] text-muted-foreground"
        >
          <Activity className="h-3 w-3 text-primary" aria-hidden />
          사용량/비용 집계 준비 중
        </span>
        <button type="button" data-audit-export onClick={() => void handleExport()} className={ACTION_BTN_CLASS}>
          <Copy className="h-3.5 w-3.5" aria-hidden />
          JSON 내보내기
        </button>
        {exportStatus && (
          <span role="status" aria-live="polite" data-audit-export-status className="text-[11px] text-muted-foreground">
            {exportStatus}
          </span>
        )}
      </div>
    </section>
  );
}
