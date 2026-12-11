import { useEffect, useMemo, useState, type FormEvent } from "react";
import { AlertTriangle, Lock, Plus, RotateCcw, Save, ShieldCheck, Trash2 } from "lucide-react";
import type { BotCapabilityDataScope, EnterpriseBotCallableBy } from "../../api/enterprise-bots";
import {
  BOT_APPROVAL_LABELS, BOT_CTA, BOT_DATA_SCOPE_LABELS, BOT_EMPTY_COPY,
  BOT_SCOPE_LABELS, CAPABILITY_CATALOG, CAPABILITY_PRESETS, formatCountLabel,
  type CapabilityPresetKey,
} from "../../lib/bot-copy";

export interface BotCapabilityRule {
  capabilityKey: string;
  callableBy: EnterpriseBotCallableBy;
  dataScope: BotCapabilityDataScope;
  requiresApproval: boolean;
}

export interface CapabilityMatrixProps {
  capabilities: BotCapabilityRule[];
  botCallableBy?: EnterpriseBotCallableBy;
  canAdmin: boolean;
  saving?: boolean;
  onSave: (next: BotCapabilityRule[]) => Promise<void> | void;
  className?: string;
}

const SCOPE_OPTIONS: readonly BotCapabilityDataScope[] = ["self", "team", "company"];
const PRESET_LIST = Object.values(CAPABILITY_PRESETS);
const CATALOG_BY_KEY = new Map(CAPABILITY_CATALOG.map((item) => [item.key, item]));
const CUSTOM_OPTION = "__custom__";

const SELECT_CLASS =
  "h-8 max-w-full rounded-lg border border-border bg-card px-2.5 text-xs text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 disabled:cursor-not-allowed disabled:opacity-55";
const APPROVAL_ON =
  "border-amber-500/40 bg-amber-500/15 text-amber-800 dark:border-amber-400/40 dark:bg-amber-500/15 dark:text-amber-300";
const APPROVAL_OFF = "border-border bg-muted/60 text-muted-foreground";
const scopeToCallable = (scope: BotCapabilityDataScope): EnterpriseBotCallableBy =>
  scope === "self" ? "self_only" : scope;

export function countCapabilityDiffs(baseline: BotCapabilityRule[], draft: BotCapabilityRule[]): number {
  const baseMap = new Map(baseline.map((r) => [r.capabilityKey, r]));
  const draftMap = new Map(draft.map((r) => [r.capabilityKey, r]));
  let changes = 0;
  for (const [key, row] of draftMap) {
    const prev = baseMap.get(key);
    if (!prev || prev.callableBy !== row.callableBy || prev.dataScope !== row.dataScope || prev.requiresApproval !== row.requiresApproval) {
      changes += 1;
    }
  }
  for (const key of baseMap.keys()) if (!draftMap.has(key)) changes += 1;
  return changes;
}

function matchesPreset(rules: BotCapabilityRule[], key: CapabilityPresetKey): boolean {
  const preset = CAPABILITY_PRESETS[key];
  if (rules.length !== preset.capabilityKeys.length) return false;
  return preset.capabilityKeys.every((capKey, i) => {
    const r = rules[i];
    return r?.capabilityKey === capKey && r.callableBy === preset.callableBy && r.dataScope === preset.dataScope && r.requiresApproval === preset.approvalRequired;
  });
}

export function CapabilityMatrix({
  capabilities, botCallableBy, canAdmin, saving = false, onSave, className = "",
}: CapabilityMatrixProps) {
  const [draft, setDraft] = useState<BotCapabilityRule[]>(capabilities);
  const [selectedCatalog, setSelectedCatalog] = useState("");
  const [customKey, setCustomKey] = useState("");
  const [newDataScope, setNewDataScope] = useState<BotCapabilityDataScope>(
    botCallableBy === "self_only" ? "self" : botCallableBy ?? "team",
  );
  const [newRequiresApproval, setNewRequiresApproval] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);

  useEffect(() => {
    setDraft(capabilities);
    setAddError(null);
  }, [capabilities]);

  const dirtyCount = useMemo(() => countCapabilityDiffs(capabilities, draft), [capabilities, draft]);
  const approvalCount = useMemo(() => draft.filter((r) => r.requiresApproval).length, [draft]);
  const autoCount = draft.length - approvalCount;
  const isDirty = dirtyCount > 0;
  const readOnly = !canAdmin || saving;
  const isCustomMode = selectedCatalog === CUSTOM_OPTION;
  const resolvedNewKey = (isCustomMode ? customKey : selectedCatalog).trim();

  const updateRow = (key: string, patch: Partial<BotCapabilityRule>) =>
    setDraft((prev) => prev.map((row) => (row.capabilityKey === key ? { ...row, ...patch } : row)));
  const removeRow = (key: string) =>
    setDraft((prev) => prev.filter((row) => row.capabilityKey !== key));

  const applyPreset = (presetKey: CapabilityPresetKey) => {
    if (readOnly) return;
    const preset = CAPABILITY_PRESETS[presetKey];
    setDraft(preset.capabilityKeys.map((capabilityKey) => ({
      capabilityKey, callableBy: preset.callableBy, dataScope: preset.dataScope, requiresApproval: preset.approvalRequired,
    })));
    setAddError(null);
  };

  const handleCatalogChange = (value: string) => {
    setSelectedCatalog(value);
    if (addError) setAddError(null);
    const catalog = CATALOG_BY_KEY.get(value);
    if (catalog) {
      setNewDataScope(catalog.dataScope);
      setNewRequiresApproval(catalog.approvalRequired);
    }
  };

  const handleAdd = (e: FormEvent) => {
    e.preventDefault();
    if (readOnly) return;
    if (!resolvedNewKey) { setAddError("추가할 기능을 선택하거나 입력하세요."); return; }
    if (draft.some((r) => r.capabilityKey === resolvedNewKey)) {
      setAddError(`"${resolvedNewKey}" 기능은 이미 등록되어 있습니다.`);
      return;
    }
    setDraft((prev) => [
      ...prev,
      { capabilityKey: resolvedNewKey, callableBy: scopeToCallable(newDataScope), dataScope: newDataScope, requiresApproval: newRequiresApproval },
    ]);
    setSelectedCatalog("");
    setCustomKey("");
    setNewRequiresApproval(false);
    setAddError(null);
  };

  return (
    <div data-capability-matrix className={`tactile-card min-w-0 space-y-3 rounded-xl border border-border bg-card p-3 text-xs tabular-nums ${className}`.trim()}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5" aria-live="polite" aria-atomic="true">
          <ShieldCheck className="size-4 shrink-0 text-primary" aria-hidden="true" />
          <h3 className="text-xs font-semibold text-foreground text-balance">
            권한 및 허용 기능 ({formatCountLabel(draft.length, "기능")})
          </h3>
          <span data-governance-summary className="rounded-full border border-border bg-muted/60 px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
            승인 필요 {approvalCount}건 · 자동 실행 {autoCount}건
          </span>
          {isDirty && <span className="sr-only">{formatCountLabel(dirtyCount, "변경")}</span>}
        </div>
        {!canAdmin && (
          <span data-readonly-hint className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
            <Lock className="size-3" aria-hidden="true" />관리자 전용
          </span>
        )}
      </div>

      <div role="group" aria-label="권한 프리셋" data-capability-presets className="grid grid-cols-1 gap-1.5 sm:grid-cols-3">
        {PRESET_LIST.map((preset) => {
          const active = matchesPreset(draft, preset.key);
          return (
            <button
              key={preset.key} type="button" data-capability-preset={preset.key} aria-pressed={active} disabled={readOnly}
              onClick={() => applyPreset(preset.key)}
              className={`flex min-h-9 cursor-pointer flex-col items-start rounded-lg border px-2.5 py-1.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-55 ${
                active ? "border-primary bg-primary/10 text-primary" : "border-border bg-muted/35 text-foreground hover:border-primary/40 hover:bg-accent"
              }`}
            >
              <span className="text-xs font-semibold">{preset.label}</span>
              <span className="line-clamp-1 text-[11px] text-muted-foreground">{preset.description}</span>
            </button>
          );
        })}
      </div>

      <div data-capability-scroll className="relative min-w-0 overflow-x-auto">
        {draft.length === 0 ? (
          <p className="rounded-lg border border-dashed border-border bg-muted/30 px-3 py-4 text-center text-xs text-muted-foreground text-pretty">
            {BOT_EMPTY_COPY.capabilities}
          </p>
        ) : (
          <ul className="divide-y divide-border rounded-lg border border-border bg-background/40">
            {draft.map((row) => {
              const catalog = CATALOG_BY_KEY.get(row.capabilityKey);
              const hasDrift = Boolean(botCallableBy && row.callableBy !== botCallableBy);
              return (
                <li key={row.capabilityKey} data-capability-row={row.capabilityKey} className="space-y-2 px-3 py-2.5">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-xs font-semibold text-foreground">{catalog ? catalog.label : row.capabilityKey}</span>
                        {catalog && <code className="rounded bg-muted/70 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">{row.capabilityKey}</code>}
                        {hasDrift && botCallableBy && (
                          <span data-callable-drift={row.capabilityKey} title={`봇 기본 범위(${BOT_SCOPE_LABELS[botCallableBy]})와 다릅니다`} className={`inline-flex items-center gap-0.5 rounded border px-1.5 py-0.5 text-[10px] font-medium ${APPROVAL_ON}`}>
                            <AlertTriangle className="size-2.5" aria-hidden="true" />기본 범위와 다름
                          </span>
                        )}
                      </div>
                      <p className="truncate text-[11px] text-muted-foreground text-pretty">
                        {catalog ? catalog.description : "사용자 지정 권한 규칙"}
                      </p>
                    </div>
                    <button
                      type="button" aria-label={`Remove ${row.capabilityKey}`} disabled={readOnly} onClick={() => removeRow(row.capabilityKey)}
                      className="inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      <Trash2 className="size-3.5" aria-hidden="true" />
                    </button>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <select
                      aria-label={`Data scope for ${row.capabilityKey}`} disabled={readOnly} value={row.dataScope}
                      onChange={(e) => {
                        const nextScope = e.target.value as BotCapabilityDataScope;
                        updateRow(row.capabilityKey, { dataScope: nextScope, callableBy: scopeToCallable(nextScope) });
                      }}
                      className={SELECT_CLASS}
                    >
                      {SCOPE_OPTIONS.map((opt) => <option key={opt} value={opt}>{BOT_DATA_SCOPE_LABELS[opt]}</option>)}
                    </select>
                    <button
                      type="button" role="switch" aria-checked={row.requiresApproval} aria-label={`Requires approval for ${row.capabilityKey}`}
                      disabled={readOnly} onClick={() => updateRow(row.capabilityKey, { requiresApproval: !row.requiresApproval })}
                      className={`inline-flex h-8 cursor-pointer items-center justify-center rounded-lg border px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-55 ${row.requiresApproval ? APPROVAL_ON : APPROVAL_OFF}`}
                    >
                      {row.requiresApproval ? BOT_APPROVAL_LABELS.required : BOT_APPROVAL_LABELS.auto}
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <form onSubmit={handleAdd} className="space-y-2 border-t border-border pt-2.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <select aria-label="표준 기능 선택" disabled={readOnly} value={selectedCatalog} onChange={(e) => handleCatalogChange(e.target.value)} className={`${SELECT_CLASS} min-w-[150px] flex-1`}>
            <option value="">표준 기능 선택...</option>
            {CAPABILITY_CATALOG.map((item) => <option key={item.key} value={item.key}>{item.label}</option>)}
            <option value={CUSTOM_OPTION}>직접 입력</option>
          </select>
          {isCustomMode && (
            <input
              value={customKey} onChange={(e) => { setCustomKey(e.target.value); if (addError) setAddError(null); }}
              disabled={readOnly} placeholder="기능 키 입력 (예: reports.export)" aria-label="직접 기능 키 입력"
              className="h-8 min-w-[150px] flex-1 rounded-lg border border-border bg-muted/50 px-2.5 font-mono text-xs text-foreground outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:bg-card focus-visible:ring-2 focus-visible:ring-ring/30 disabled:cursor-not-allowed disabled:opacity-55"
            />
          )}
          <select aria-label="새 기능 데이터 범위" disabled={readOnly} value={newDataScope} onChange={(e) => setNewDataScope(e.target.value as BotCapabilityDataScope)} className={SELECT_CLASS}>
            {SCOPE_OPTIONS.map((opt) => <option key={opt} value={opt}>{BOT_DATA_SCOPE_LABELS[opt]}</option>)}
          </select>
          <button
            type="button" role="switch" aria-checked={newRequiresApproval} aria-label="새 기능 승인 여부" disabled={readOnly}
            onClick={() => setNewRequiresApproval((v) => !v)}
            className={`inline-flex h-8 cursor-pointer items-center rounded-lg border px-2.5 text-xs font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-55 ${newRequiresApproval ? APPROVAL_ON : APPROVAL_OFF}`}
          >
            {newRequiresApproval ? BOT_APPROVAL_LABELS.required : BOT_APPROVAL_LABELS.auto}
          </button>
          <button type="submit" disabled={readOnly || !resolvedNewKey} className="inline-flex h-8 cursor-pointer items-center gap-1 rounded-lg border border-border bg-card px-2.5 text-xs font-medium text-foreground transition-colors hover:border-primary/40 hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50">
            <Plus className="size-3.5" aria-hidden="true" />{BOT_CTA.addCapability}
          </button>
        </div>
        {addError && <p role="alert" className="text-[11px] text-destructive">{addError}</p>}
      </form>

      {isDirty && canAdmin && (
        <div data-unsaved-bar className="sticky bottom-0 z-10 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/40 bg-card px-3 py-2 shadow-sm">
          <span data-dirty-badge className="text-xs font-semibold text-amber-800 dark:text-amber-300">
            {formatCountLabel(dirtyCount, "변경")} · 되돌리기 / {BOT_CTA.saveChanges}
          </span>
          <div className="flex items-center gap-1.5">
            <button type="button" data-reset-matrix disabled={saving} onClick={() => { setDraft(capabilities); setAddError(null); }} className="inline-flex h-8 cursor-pointer items-center gap-1 rounded-lg border border-border bg-card px-2.5 text-xs font-medium text-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50">
              <RotateCcw className="size-3" aria-hidden="true" />되돌리기
            </button>
            <button type="button" data-save-matrix disabled={!canAdmin || !isDirty || saving} onClick={() => void onSave(draft)} className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg bg-primary px-3 text-xs font-semibold text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50">
              <Save className="size-3" aria-hidden="true" />{saving ? "저장 중..." : BOT_CTA.saveChanges}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
