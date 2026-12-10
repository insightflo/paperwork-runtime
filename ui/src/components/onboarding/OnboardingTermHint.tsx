import { useEffect, useRef, useState } from "react";
import { HelpCircle, X } from "lucide-react";
import { cn } from "@/lib/utils";

export type OnboardingTermKey = "workspace" | "adapter" | "mission" | "workflow";
export interface OnboardingTermDefinition { key: OnboardingTermKey; label: string; summary: string; }

export const ONBOARDING_GLOSSARY_TERMS: ReadonlyArray<OnboardingTermDefinition> = [
  { key: "workspace", label: "워크스페이스", summary: "회사 단위의 독립 작업 공간으로, 에이전트·미션·승인 정책·예산이 회사별로 격리됩니다." },
  { key: "adapter", label: "에이전트 어댑터", summary: "Claude, Codex, Pi 등 로컬·원격 AI 실행기를 Paperwork 에이전트에 연결하는 실행 브리지입니다." },
  { key: "mission", label: "미션", summary: "여러 작업과 의사결정을 하나의 목표로 묶어 진행률과 책임을 추적하는 운영 단위입니다." },
  { key: "workflow", label: "워크플로", summary: "작업 단계, 자동 검증(QA), 승인 게이트를 순서대로 연결해 반복 실행하는 흐름입니다." },
];

export interface OnboardingTermHintProps { term?: OnboardingTermKey; className?: string; }

export function OnboardingTermHint({ term, className }: OnboardingTermHintProps) {
  const [openKey, setOpenKey] = useState<OnboardingTermKey | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRefs = useRef<Partial<Record<OnboardingTermKey, HTMLButtonElement | null>>>({});
  const terms = term ? ONBOARDING_GLOSSARY_TERMS.filter((item) => item.key === term) : ONBOARDING_GLOSSARY_TERMS;

  useEffect(() => {
    if (!openKey) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      const prev = openKey;
      setOpenKey(null);
      if (prev) triggerRefs.current[prev]?.focus();
    };
    const onPointerDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpenKey(null);
    };
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("mousedown", onPointerDown);
    return () => { document.removeEventListener("keydown", onKeyDown); document.removeEventListener("mousedown", onPointerDown); };
  }, [openKey]);

  return (
    <div ref={rootRef} aria-label="핵심 용어 안내" className={cn("flex flex-wrap items-center gap-1.5", className)}>
      <span className="text-[11px] font-medium text-muted-foreground">핵심 용어:</span>
      {terms.map((item) => {
        const isOpen = openKey === item.key;
        const panelId = `onboarding-term-popover-${item.key}`;
        return (
          <div key={item.key} className="relative inline-flex">
            <button
              ref={(el) => { triggerRefs.current[item.key] = el; }}
              type="button"
              aria-expanded={isOpen}
              aria-controls={panelId}
              onClick={() => setOpenKey((prev) => (prev === item.key ? null : item.key))}
              className="inline-flex items-center gap-1 rounded-full border border-border bg-card px-2.5 py-0.5 text-[11px] font-medium text-foreground transition-colors duration-150 hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <HelpCircle aria-hidden="true" className="size-3 text-[var(--pw-token-accent)]" />
              <span>{item.label}</span>
            </button>
            {isOpen && (
              <div id={panelId} role="region" aria-label={`${item.label} 설명`} className="absolute left-0 top-full z-30 mt-1.5 w-64 rounded-lg border border-border bg-popover p-3 text-popover-foreground shadow-md">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-foreground">{item.label}</span>
                  <button
                    type="button"
                    aria-label={`${item.label} 설명 닫기`}
                    onClick={() => { setOpenKey(null); triggerRefs.current[item.key]?.focus(); }}
                    className="inline-flex size-5 items-center justify-center rounded-sm text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <X aria-hidden="true" className="size-3" />
                  </button>
                </div>
                <p className="mt-1 text-pretty text-xs leading-5 text-muted-foreground">{item.summary}</p>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
