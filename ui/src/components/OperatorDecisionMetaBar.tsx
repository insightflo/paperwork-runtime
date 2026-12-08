import { useEffect, useRef, useState } from "react";
import { Check, Copy, Link2 } from "lucide-react";
import type { OperatorDecisionView } from "@paperwork/shared/types/operator-decision";
import { L, useCompanyLanguage } from "../lib/companyLanguage";
import { humanLabel } from "../lib/humanLabels";
import { timeAgo } from "../lib/timeAgo";

interface OperatorDecisionMetaBarProps {
  decision: OperatorDecisionView;
  isChoiceCard: boolean;
  decisionPointLabel: string | null;
}

function sourceLabel(decision: OperatorDecisionView, lang: ReturnType<typeof useCompanyLanguage>) {
  if (!decision.requestedBy) return L(lang, { en: "System", ko: "시스템" });
  return `${decision.requestedBy.type === "agent" ? L(lang, { en: "Agent", ko: "에이전트" }) : L(lang, { en: "Board", ko: "운영자" })} ${decision.requestedBy.id.slice(0, 8)}`;
}

export function buildDecisionLink(decisionId: string): string {
  const hash = `#decision-${encodeURIComponent(decisionId)}`;
  if (typeof window === "undefined" || !window.location) return hash;
  return `${window.location.origin}${window.location.pathname}${window.location.search}${hash}`;
}

async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* fallback below */ }
  if (typeof document === "undefined" || typeof document.execCommand !== "function") return false;
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.style.cssText = "position:fixed;opacity:0";
  document.body.append(area);
  area.select();
  try { return document.execCommand("copy"); } catch { return false; } finally { area.remove(); }
}

const META_BTN_CLASS =
  "inline-flex items-center gap-1 rounded-md border border-border bg-card px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

export function OperatorDecisionMetaBar({ decision, isChoiceCard, decisionPointLabel }: OperatorDecisionMetaBarProps) {
  const lang = useCompanyLanguage();
  const [copied, setCopied] = useState<"link" | "id" | null>(null);
  const timerRef = useRef<number | null>(null);

  useEffect(() => () => { if (timerRef.current !== null) window.clearTimeout(timerRef.current); }, []);

  async function handleCopy(kind: "link" | "id") {
    const ok = await copyToClipboard(kind === "link" ? buildDecisionLink(decision.id) : decision.id);
    if (!ok) return;
    setCopied(kind);
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => setCopied(null), 1800);
  }

  const copiedText = L(lang, { en: "Copied", ko: "복사됨" });
  const liveStatus = copied === "link"
    ? L(lang, { en: "Decision link copied", ko: "결정 링크를 복사했습니다" })
    : copied === "id" ? L(lang, { en: "Decision ID copied", ko: "결정 ID를 복사했습니다" }) : "";

  return (
    <>
      {(decision.missionTitle || decision.issueIdentifier || decision.issueTitle) && (
        <div data-operator-decision-context className="mb-2 flex flex-col gap-0.5 border-b border-border pb-2 text-xs text-muted-foreground">
          {decision.missionTitle && <span>{L(lang, { en: "Mission:", ko: "미션:" })} {decision.missionTitle}</span>}
          {(decision.issueIdentifier || decision.issueTitle) && (
            <span className="font-medium text-foreground">
              {L(lang, { en: "Issue:", ko: "이슈:" })} {decision.issueIdentifier ?? ""}{decision.issueIdentifier && decision.issueTitle ? " — " : ""}{decision.issueTitle ?? ""}
            </span>
          )}
        </div>
      )}
      <div data-operator-decision-meta className="flex flex-wrap items-center gap-2 text-xs tabular-nums text-muted-foreground">
        <span className="rounded-md border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-wide text-amber-700 dark:text-amber-400" title={decision.priority}>
          {humanLabel(lang, "priority", decision.priority).label}
        </span>
        {isChoiceCard && (
          <span data-operator-choice-badge className="rounded-md border border-blue-500/30 bg-blue-500/10 px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-wide text-blue-700 dark:text-blue-400">
            {decisionPointLabel === null
              ? L(lang, { en: "Decision request", ko: "결정 요청" })
              : `${L(lang, { en: "Decision request", ko: "결정 요청" })} · ${decisionPointLabel}`}
          </span>
        )}
        <span>{L(lang, { en: "Requested by", ko: "요청:" })} {sourceLabel(decision, lang)}</span>
        <span>{timeAgo(decision.createdAt)}</span>
        <div className="ml-auto flex items-center gap-1">
          <button
            type="button" data-operator-decision-copy-link onClick={() => void handleCopy("link")} className={META_BTN_CLASS}
            aria-label={copied === "link" ? L(lang, { en: "Copied decision link", ko: "결정 링크 복사됨" }) : L(lang, { en: "Copy decision link", ko: "결정 링크 복사" })}
          >
            {copied === "link" ? <Check className="size-3 text-emerald-600 dark:text-emerald-400" aria-hidden="true" /> : <Link2 className="size-3" aria-hidden="true" />}
            <span>{copied === "link" ? copiedText : L(lang, { en: "Copy link", ko: "링크 복사" })}</span>
          </button>
          <button
            type="button" data-operator-decision-copy-id onClick={() => void handleCopy("id")} className={META_BTN_CLASS}
            aria-label={copied === "id" ? L(lang, { en: "Copied decision ID", ko: "결정 ID 복사됨" }) : L(lang, { en: "Copy decision ID", ko: "결정 ID 복사" })}
          >
            {copied === "id" ? <Check className="size-3 text-emerald-600 dark:text-emerald-400" aria-hidden="true" /> : <Copy className="size-3" aria-hidden="true" />}
            <span>{copied === "id" ? copiedText : L(lang, { en: "Copy ID", ko: "ID 복사" })}</span>
          </button>
          <span role="status" aria-live="polite" className="sr-only">{liveStatus}</span>
        </div>
      </div>
    </>
  );
}
