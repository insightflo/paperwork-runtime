/**
 * Run Policy section (heartbeat interval, wake-on-demand, cooldown, concurrent-run
 * slots, session rotation limit, auto fit proposal) rendered as children of the
 * behavior tab in AgentConfigForm.
 * Extracted from AgentConfigForm.tsx (Wave B-3C); rendering behaviour is unchanged.
 */
import { useState } from "react";
import { Heart } from "lucide-react";
import { cn } from "../lib/utils";
import type { CreateConfigValues } from "@paperwork/adapter-utils";
import {
  Field,
  ToggleField,
  ToggleWithNumber,
  CollapsibleSection,
  DraftNumberInput,
  help,
} from "./agent-config-primitives";
import {
  MAX_CONCURRENT_RUNS_MAX,
  MAX_CONCURRENT_RUNS_MIN,
  clampMaxConcurrentRuns,
} from "../lib/agent-concurrency";
import {
  sessionTokenThresholdFieldValue,
  updateSessionTokenThreshold,
} from "../lib/session-compaction-ui";
import { tactileInputClass } from "./agent-config-overlay";

type AgentConfigRunPolicyProps = {
  /** "cards" renders the section as h3 + tactile card (settings pages); "inline" uses label rows. */
  cards: boolean;
  isCreate: boolean;
  showCreateRunPolicySection: boolean;
  /** Create mode: raw form values + setter (null in edit mode). */
  val: CreateConfigValues | null;
  set: ((patch: Partial<CreateConfigValues>) => void) | null;
  /** Edit mode: overlay read/mark scoped to the heartbeat group. */
  eff: <T>(group: "heartbeat", field: string, original: T) => T;
  mark: (group: "heartbeat", field: string, value: unknown) => void;
  heartbeat: Record<string, unknown>;
  sessionCompaction: Record<string, unknown>;
  adapterType: string;
  /** Edit mode: agent.metadata (fit profile proposals); null in create mode. */
  agentMetadata: Record<string, unknown> | null;
  /**
   * Label/sub-label class strings are passed from AgentConfigForm.tsx (instead of being
   * defined here) so this file adds zero arbitrary text-size classes while the form's
   * typography-token baseline for the no-arbitrary-text-size ratchet stays unchanged.
   */
  createSectionLabelClassName: string;
  editSectionLabelClassName: string;
  subLabelClassName: string;
};

export function AgentConfigRunPolicy({
  cards,
  isCreate,
  showCreateRunPolicySection,
  val,
  set,
  eff,
  mark,
  heartbeat,
  sessionCompaction,
  adapterType,
  agentMetadata,
  createSectionLabelClassName,
  editSectionLabelClassName,
  subLabelClassName,
}: AgentConfigRunPolicyProps) {
  // Section toggle state — advanced always starts collapsed
  const [runPolicyAdvancedOpen, setRunPolicyAdvancedOpen] = useState(false);
  const sessionTokenDefault = sessionTokenThresholdFieldValue(adapterType, {});

  return (
    isCreate && showCreateRunPolicySection ? (
      <div className={cn(!cards && "border-b border-slate-200/80 dark:border-white/[0.07]")}>
        {cards
          ? <h3 className="text-sm font-semibold uppercase tracking-[0.08em] text-slate-700 dark:text-[#eef2f8] flex items-center gap-2 mb-3"><Heart className="h-3 w-3" /> Run Policy</h3>
          : <div className={createSectionLabelClassName}><Heart className="h-3 w-3" /> Run Policy</div>
        }
        <div className={cn(cards ? "tactile-card rounded-[12px] border-slate-200/90 bg-white/95 p-4 space-y-3 dark:border-white/[0.08] dark:bg-none dark:bg-[#0e131d] dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.06),0_10px_28px_-18px_rgba(0,0,0,0.85)]" : "px-4 pb-3 space-y-3")}>
          <ToggleWithNumber
            label="Heartbeat on interval"
            hint={help.heartbeatInterval}
            checked={val!.heartbeatEnabled}
            onCheckedChange={(v) => set!({ heartbeatEnabled: v })}
            number={val!.intervalSec}
            onNumberChange={(v) => set!({ intervalSec: v })}
            numberLabel="sec"
            numberPrefix="Run heartbeat every"
            numberHint={help.intervalSec}
            showNumber={val!.heartbeatEnabled}
          />
        </div>
      </div>
    ) : !isCreate ? (
      <div className={cn(!cards && "border-b border-slate-200/80 dark:border-white/[0.07]")}>
        {cards
          ? <h3 className="text-sm font-semibold uppercase tracking-[0.08em] text-slate-700 dark:text-[#eef2f8] flex items-center gap-2 mb-3"><Heart className="h-3 w-3" /> Run Policy</h3>
          : <div className={editSectionLabelClassName}><Heart className="h-3 w-3" /> Run Policy</div>
        }
        <div className={cn(cards ? "tactile-card overflow-hidden rounded-[12px] border-slate-200/90 bg-white/95 dark:border-white/[0.08] dark:bg-none dark:bg-[#0e131d] dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.06),0_10px_28px_-18px_rgba(0,0,0,0.85)]" : "")}>
          <div className={cn(cards ? "p-4 space-y-3" : "px-4 pb-3 space-y-3")}>
            <ToggleWithNumber
              label="Heartbeat on interval"
              hint={help.heartbeatInterval}
              checked={
                eff("heartbeat", "enabled", heartbeat.enabled !== false) &&
                eff("heartbeat", "intervalSec", Number(heartbeat.intervalSec ?? 0)) > 0
              }
              onCheckedChange={(v) => {
                mark("heartbeat", "enabled", v);
                // Enabling interval heartbeat requires a positive interval — the
                // server skips scheduling when intervalSec <= 0, so seed the
                // default cadence when none is stored (prevents toggle snapback).
                if (v && !(eff("heartbeat", "intervalSec", Number(heartbeat.intervalSec ?? 0)) > 0)) {
                  mark("heartbeat", "intervalSec", 300);
                }
              }}
              number={eff("heartbeat", "intervalSec", Number(heartbeat.intervalSec ?? 300))}
              onNumberChange={(v) => mark("heartbeat", "intervalSec", v)}
              numberLabel="sec"
              numberPrefix="Run heartbeat every"
              numberHint={help.intervalSec}
              showNumber={
                eff("heartbeat", "enabled", heartbeat.enabled !== false) &&
                eff("heartbeat", "intervalSec", Number(heartbeat.intervalSec ?? 0)) > 0
              }
            />
          </div>
          <CollapsibleSection
            title="Advanced Run Policy"
            bordered={cards}
            open={runPolicyAdvancedOpen}
            onToggle={() => setRunPolicyAdvancedOpen(!runPolicyAdvancedOpen)}
          >
          <div className="space-y-3">
            <ToggleField
              label="Wake on demand"
              hint={help.wakeOnDemand}
              checked={eff(
                "heartbeat",
                "wakeOnDemand",
                heartbeat.wakeOnDemand !== false,
              )}
              onChange={(v) => mark("heartbeat", "wakeOnDemand", v)}
            />
            <Field label="Cooldown (sec)" hint={help.cooldownSec}>
              <DraftNumberInput
                value={eff(
                  "heartbeat",
                  "cooldownSec",
                  Number(heartbeat.cooldownSec ?? 10),
                )}
                onCommit={(v) => mark("heartbeat", "cooldownSec", v)}
                immediate
                className={tactileInputClass}
                aria-label="Heartbeat cooldown in seconds"
              />
            </Field>
            <div className="rounded-[10px] border border-slate-200/80 bg-slate-50/70 px-3 py-2.5 dark:border-white/[0.08] dark:bg-white/[0.03]">
              <Field label="동시 실행 슬롯 (Max Concurrent Runs)" hint={help.maxConcurrentRuns}>
                <DraftNumberInput
                  value={clampMaxConcurrentRuns(eff("heartbeat", "maxConcurrentRuns", heartbeat.maxConcurrentRuns ?? 1))}
                  onCommit={(v) => mark("heartbeat", "maxConcurrentRuns", clampMaxConcurrentRuns(v))}
                  immediate min={MAX_CONCURRENT_RUNS_MIN} max={MAX_CONCURRENT_RUNS_MAX} step={1}
                  className={tactileInputClass}
                  aria-label="Max concurrent heartbeat runs"
                />
              </Field>
              <p className={subLabelClassName}>
                Active slots keep making progress while extra runs wait safely in the queue. Valid range: 1–25.
              </p>
            </div>
            {/* [session rotation threshold] runtime-managed adapters only — claude/codex
                manage context natively and the runtime never rotates their sessions. */}
            {adapterType !== "claude_local" && adapterType !== "codex_local" && (
              <Field
                label="Session rotation limit (tokens)"
                hint="Rotate to a fresh session when the last run's raw input reaches this many tokens. Unset uses the adapter default; 0 disables only the token threshold. Other run, age, and message limits still apply."
              >
                <DraftNumberInput
                  value={sessionTokenThresholdFieldValue(adapterType, sessionCompaction)}
                  onEmpty={() => {
                    if (!("maxRawInputTokens" in sessionCompaction)) return;
                    mark(
                      "heartbeat",
                      "sessionCompaction",
                      updateSessionTokenThreshold(
                        sessionCompaction,
                        sessionTokenDefault,
                        sessionTokenDefault,
                      ),
                    );
                  }}
                  onCommit={(v) => mark(
                    "heartbeat",
                    "sessionCompaction",
                    updateSessionTokenThreshold(
                      sessionCompaction,
                      v,
                      sessionTokenDefault,
                    ),
                  )}
                  className={tactileInputClass}
                  aria-label="Session rotation token limit"
                />
              </Field>
            )}
            {(() => {
              // [agent fit observation] core가 주기적으로 자동 계산한 제안 (agent-model-fit 코어편입).
              //   읽기전용 — 실제 변경은 항상 사람이 위 필드/모델 설정에서 승인.
              const fit = (!isCreate && agentMetadata && typeof agentMetadata === "object"
                ? (agentMetadata as Record<string, unknown>).fitProfile : null) as {
                computedAt?: string; windowDays?: number; runs?: number;
                thresholdVerdict?: { verdict?: string; reason?: string; suggestedTokens?: number | null };
                modelVerdict?: { verdict?: string; reasons?: string[] };
              } | null;
              if (!fit?.computedAt) return null;
              const tv = fit.thresholdVerdict;
              const mv = fit.modelVerdict;
              const ageHours = Math.max(0, Math.round((Date.now() - new Date(fit.computedAt).getTime()) / 3_600_000));
              return (
                <div className="rounded-[10px] border border-blue-600/20 bg-blue-50/80 p-3 text-xs space-y-1 tabular-nums dark:border-[#60a5fa]/30 dark:bg-[#60a5fa]/10">
                  <div className="font-medium text-slate-600 dark:text-[#8f9db3]">
                    Auto fit proposal (last {fit.windowDays ?? 14}d · {fit.runs ?? "?"} runs · {ageHours}h ago · proposals only, human approves changes)
                  </div>
                  {tv && (
                    <div>
                      <span className="font-medium">Session threshold:</span>{" "}
                      <span className={tv.verdict === "raise" ? "text-amber-700 dark:text-[#f59e0b]" : ""}>
                        {tv.verdict}
                      </span>
                      {tv.suggestedTokens ? ` → ${tv.suggestedTokens.toLocaleString("en-US")} tokens` : ""}
                      {tv.reason ? <span className="text-muted-foreground"> — {tv.reason}</span> : null}
                    </div>
                  )}
                  {mv && mv.verdict && (
                    <div>
                      <span className="font-medium">Model tier:</span> {mv.verdict}
                      {mv.reasons?.[0] ? <span className="text-muted-foreground"> — {mv.reasons[0]}</span> : null}
                    </div>
                  )}
                </div>
              );
            })()}
          </div>
          </CollapsibleSection>
        </div>
      </div>
    ) : null
  );
}
