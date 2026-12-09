import type { ReactNode } from "react";
import { Link } from "@/lib/router";
import type { ActivityEvent } from "@paperwork/shared";
import { Settings } from "lucide-react";
import type { MissionPlanRuntimeSummary } from "../../api/missions";
import { Button } from "@/components/ui/button";
import { formatMissionDate as formatDate } from "../../lib/missionDate";

export const MISSION_PILL_TONE: Record<string, string> = {
  active: "text-emerald-700 dark:text-emerald-300", completed: "text-emerald-700 dark:text-emerald-300", done: "text-emerald-700 dark:text-emerald-300",
  running: "text-cyan-700 dark:text-cyan-300", in_progress: "text-cyan-700 dark:text-cyan-300",
  planning: "text-blue-700 dark:text-blue-300", paused: "text-amber-700 dark:text-amber-300", pending_approval: "text-amber-700 dark:text-amber-300",
  failed: "text-red-700 dark:text-red-300", blocked: "text-red-700 dark:text-red-300", terminated: "text-red-700 dark:text-red-300",
  cancelled: "text-slate-600 dark:text-slate-300", canceled: "text-slate-600 dark:text-slate-300",
};

type JsonRecord = Record<string, unknown>;
const CARD_CLS = "tactile-card border-border bg-muted/40 dark:bg-card p-4";
const ITEM_CLS = "rounded-md border border-border bg-muted/40 dark:bg-card p-2";
const TITLE_CLS = "text-[11px] font-semibold uppercase text-muted-foreground text-balance";

const isRecord = (v: unknown): v is JsonRecord => typeof v === "object" && v !== null && !Array.isArray(v);
const recordArray = (v: unknown): JsonRecord[] => (Array.isArray(v) ? v.filter(isRecord) : []);
const textValue = (v: unknown): string | null => (typeof v === "string" && v.trim().length > 0 ? v.trim() : null);
const numberValue = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const labelForRecord = (r: JsonRecord, fallback: string) =>
  textValue(r.name) ?? textValue(r.title) ?? textValue(r.key) ?? textValue(r.id) ?? fallback;
const getPlanRefArray = (plan: MissionPlanRuntimeSummary | undefined, key: string) =>
  recordArray(isRecord(plan?.refs) ? plan.refs[key] : undefined);

function sourceRefLabel(r: JsonRecord): string | null {
  const ref = isRecord(r.sourceRef) ? r.sourceRef : null;
  const [type, id] = [textValue(ref?.type), textValue(ref?.id)];
  return type && id ? `${type}:${id}` : (type ?? id);
}

function proposedEditLabel(r: JsonRecord): string | null {
  const edit = isRecord(r.proposedEdit) ? r.proposedEdit : null;
  const [op, section] = [textValue(edit?.operation), textValue(edit?.section)];
  return op && section ? `${op} · ${section}` : (op ?? section);
}

function statusTone(status: string | null): string {
  const key = status?.toLowerCase() ?? "";
  if (key === "aborted" || key === "timed_out" || key === "timed-out") return "text-red-600 dark:text-red-400";
  return MISSION_PILL_TONE[key] ?? "text-muted-foreground";
}

function formatAuditEventSummary(event: ActivityEvent): string | null {
  const d = isRecord(event.details) ? event.details : {};
  const [f, r, a] = [numberValue(d.findingCount), numberValue(d.recommendationCount), numberValue(d.appliedActionCount)];
  return f || r || a ? `${f} findings · ${r} recommendations · ${a} applied` : null;
}

function RulesCard({ title, meta, children }: { title: string; meta?: string; children: ReactNode }) {
  return (
    <section className={CARD_CLS}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className={TITLE_CLS}>{title}</h3>
        {meta && <span className="text-xs text-muted-foreground">{meta}</span>}
      </div>
      {children}
    </section>
  );
}

export interface MissionExecutionRulesPanelProps {
  plan?: MissionPlanRuntimeSummary;
  auditEvents?: ActivityEvent[];
}

export function MissionExecutionRulesPanel({ plan, auditEvents = [] }: MissionExecutionRulesPanelProps) {
  if (!plan?.available) {
    return (
      <div className={`${CARD_CLS} p-8 text-center`}>
        <Settings className="mx-auto mb-2 size-8 text-muted-foreground" aria-hidden="true" />
        <p className="mb-1 text-sm text-muted-foreground">No active mission execution plan yet</p>
        <p className="text-pretty text-xs text-muted-foreground">
          Worktree Rules, KB excerpts, required inputs, and maintenance decisions appear here once the mission owner substrate creates an active plan.
        </p>
        <div className="mt-4">
          <Button asChild size="sm" variant="outline"><Link to="/worktree/rules">Open global execution rules</Link></Button>
        </div>
      </div>
    );
  }

  const [ruleRefs, kbRefs, executionUnits, selfImprovementCandidates] = [
    getPlanRefArray(plan, "ruleRefs"), getPlanRefArray(plan, "kbRefs"),
    getPlanRefArray(plan, "executionUnits"), getPlanRefArray(plan, "selfImprovementCandidates"),
  ];
  const { openRequiredInputs = [], ruleNames = [], ruleModes = [], stepSummary = [] } = plan;
  const blockedOrFailed = plan.blockedOrFailedUnitCount ?? 0;
  const selectedUnitCount = plan.selectedExecutionUnitCount ?? 0;
  const exc = plan.selectedExecutionUnitExecutionStateCounts;
  const selectedUnitLabels = (plan.selectedExecutionUnitLabels ?? []).filter((l) => l.trim().length > 0).slice(0, 3);
  const selectedExceptionSummary = exc ? `blocked ${exc.blocked}, failed ${exc.failed}, cancelled ${exc.cancelled}` : null;
  const rulesToRender = (ruleRefs.length > 0 ? ruleRefs : ruleNames.map<JsonRecord>((name) => ({ name }))).slice(0, 10);

  return (
    <div className="space-y-4 tabular-nums">
      <div className={CARD_CLS}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className={TITLE_CLS}>Latest Maintenance Decision</h3>
            <p className="mt-1 text-sm font-medium text-foreground">Mission plan revision {plan.revision ?? "—"} · {plan.status ?? "active"}</p>
          </div>
          <div className="text-xs text-muted-foreground">
            {plan.executionUnitCount ?? executionUnits.length} execution units · {blockedOrFailed} blocked/failed
          </div>
        </div>
        {plan.missionGoal && <p className="mt-3 whitespace-pre-wrap break-words text-pretty text-sm text-foreground/90">{plan.missionGoal}</p>}
        <div className="mt-3 grid gap-2 sm:grid-cols-3">
          {[
            ["Required inputs", `${plan.requiredInputsCount ?? openRequiredInputs.length} total · ${openRequiredInputs.length} open`],
            ["Suggested status/action", "Owner decision required for retry/replan/escalation"],
            ["Handoff target", "Main executor / operator as required"],
          ].map(([label, value]) => (
            <div key={label} className="rounded-lg border border-border bg-muted/40 dark:bg-card p-3">
              <p className="text-xs font-medium text-muted-foreground">{label}</p>
              <p className="mt-1 text-sm text-foreground">{value}</p>
            </div>
          ))}
        </div>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <RulesCard title="Plan steps">
          {stepSummary.length > 0 ? (
            <ol className="mt-3 space-y-2 text-sm">
              {stepSummary.map((step, i) => (
                <li key={`${step}-${i}`} className={ITEM_CLS}><span className="mr-2 text-xs text-muted-foreground">{i + 1}.</span><span>{step}</span></li>
              ))}
            </ol>
          ) : <p className="mt-3 text-sm text-muted-foreground">No plan steps summarized yet.</p>}
        </RulesCard>

        <RulesCard title="Execution units">
          {executionUnits.length > 0 ? (
            <ul className="mt-3 space-y-2 text-sm">
              {executionUnits.slice(0, 8).map((unit, i) => {
                const status = textValue(unit.status);
                const source = sourceRefLabel(unit);
                return (
                  <li key={`${source ?? labelForRecord(unit, "Execution unit")}-${i}`} className={ITEM_CLS}>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="min-w-0 truncate font-medium">{labelForRecord(unit, `Execution unit ${i + 1}`)}</span>
                      {status && <span className={`shrink-0 text-xs ${statusTone(status)}`}>{status}</span>}
                    </div>
                    {source && <p className="mt-1 truncate font-mono text-[11px] text-muted-foreground">{source}</p>}
                  </li>
                );
              })}
            </ul>
          ) : <p className="mt-3 text-sm text-muted-foreground">No execution units attached to this active plan.</p>}
        </RulesCard>
      </div>

      {selectedUnitCount > 0 && (
        <RulesCard title="Selected execution units" meta={`${selectedUnitCount} total`}>
          {plan.selectedExecutionUnitSelectionStateCounts && (
            <p className="mt-3 text-sm text-muted-foreground">
              selected {plan.selectedExecutionUnitSelectionStateCounts.selected} · candidate {plan.selectedExecutionUnitSelectionStateCounts.candidate} · excluded {plan.selectedExecutionUnitSelectionStateCounts.excluded} · satisfied {plan.selectedExecutionUnitSelectionStateCounts.satisfied}
            </p>
          )}
          {selectedExceptionSummary && <p className="mt-2 text-sm text-muted-foreground">exceptions: {selectedExceptionSummary}</p>}
          {selectedUnitLabels.length > 0 && (
            <ul className="mt-3 flex flex-wrap gap-2 text-sm">
              {selectedUnitLabels.map((label) => <li key={label} className="rounded-full border border-border bg-muted/40 dark:bg-card px-2 py-1">{label}</li>)}
            </ul>
          )}
        </RulesCard>
      )}

      <div className="grid gap-4 lg:grid-cols-2">
        <RulesCard title="Applied Worktree Rules">
          {rulesToRender.length > 0 ? (
            <ul className="mt-3 space-y-2 text-sm">
              {rulesToRender.map((rule, i) => {
                const mode = textValue(rule.mode) ?? ruleModes[i] ?? null;
                return (
                  <li key={`${labelForRecord(rule, "Rule")}-${i}`} className={ITEM_CLS}>
                    <span className="min-w-0 truncate font-medium">{labelForRecord(rule, `Rule ${i + 1}`)}</span>
                    {mode && <span className="ml-2 text-xs text-muted-foreground">{mode}</span>}
                  </li>
                );
              })}
            </ul>
          ) : <p className="mt-3 text-sm text-muted-foreground">No rule refs attached to the active mission plan.</p>}
        </RulesCard>

        <RulesCard title="Injected KB references/excerpts">
          {kbRefs.length > 0 ? (
            <ul className="mt-3 space-y-2 text-sm">
              {kbRefs.slice(0, 5).map((kb, i) => (
                <li key={`${labelForRecord(kb, "KB")}-${i}`} className={ITEM_CLS}>
                  <span className="min-w-0 truncate font-medium">{labelForRecord(kb, `KB ${i + 1}`)}</span>
                  {textValue(kb.excerpt) && <p className="mt-1 whitespace-pre-wrap font-mono text-[11px] leading-relaxed text-muted-foreground">{textValue(kb.excerpt)}</p>}
                </li>
              ))}
            </ul>
          ) : <p className="mt-3 text-sm text-muted-foreground">No KB excerpts are attached to this active plan.</p>}
        </RulesCard>
      </div>

      <RulesCard title="Self-improvement candidates" meta={`${selfImprovementCandidates.length} candidates`}>
        {selfImprovementCandidates.length > 0 ? (
          <ul className="mt-3 space-y-2 text-sm">
            {selfImprovementCandidates.slice(0, 8).map((c, i) => {
              const assetRef = textValue(c.assetRef) ?? labelForRecord(c, `Candidate ${i + 1}`);
              const [assetType, result, edit, gateOwner, pattern] = [
                textValue(c.assetType), textValue(c.autoAdoptionResult), proposedEditLabel(c), textValue(c.gateOwner), textValue(c.pattern),
              ];
              return (
                <li key={`${assetRef}-${i}`} className={ITEM_CLS}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="min-w-0 truncate font-mono text-[13px]">{assetRef}</span>
                    {result && <span className={`shrink-0 text-xs ${statusTone(result)}`}>{result}</span>}
                  </div>
                  <div className="mt-1 flex flex-wrap gap-2 text-xs text-muted-foreground">
                    {assetType && <span>{assetType}</span>}{edit && <span>{edit}</span>}{gateOwner && <span>gate: {gateOwner}</span>}
                  </div>
                  {pattern && <p className="mt-2 whitespace-pre-wrap font-mono text-[11px] leading-relaxed text-muted-foreground">{pattern}</p>}
                </li>
              );
            })}
          </ul>
        ) : <p className="mt-3 text-sm text-muted-foreground">No self-improvement candidates attached to this active plan.</p>}
      </RulesCard>

      <RulesCard title="Required inputs">
        {openRequiredInputs.length > 0 ? (
          <ul className="mt-3 flex flex-wrap gap-2 text-sm">
            {openRequiredInputs.map((input) => <li key={input} className="rounded-full border border-border bg-muted/40 dark:bg-card px-2 py-1">{input}</li>)}
          </ul>
        ) : <p className="mt-3 text-sm text-muted-foreground">No open required inputs reported.</p>}
      </RulesCard>

      <RulesCard title="Audit timeline">
        {auditEvents.length > 0 ? (
          <ul className="mt-3 space-y-2 text-sm">
            {auditEvents.slice(0, 8).map((event) => (
              <li key={event.id} className={ITEM_CLS}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="min-w-0 truncate font-mono text-[12px]">{event.action}</span>
                  <span className="shrink-0 text-xs text-muted-foreground">{formatDate(event.createdAt)}</span>
                </div>
                {formatAuditEventSummary(event) && <p className="mt-1 text-xs text-muted-foreground">{formatAuditEventSummary(event)}</p>}
              </li>
            ))}
          </ul>
        ) : <p className="mt-3 text-sm text-muted-foreground">No route-level audit events recorded for this mission yet.</p>}
      </RulesCard>
    </div>
  );
}
