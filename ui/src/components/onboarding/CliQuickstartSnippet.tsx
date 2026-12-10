import { useRef, useState, type KeyboardEvent } from "react";
import { Check, Copy, Terminal } from "lucide-react";
import { cn } from "@/lib/utils";

export interface CliQuickstartSnippetProps {
  className?: string;
}

type QuickstartTabId = "docker" | "npx" | "pnpm";
interface QuickstartTab { id: QuickstartTabId; label: string; description: string; command: string; }

const QUICKSTART_TABS: ReadonlyArray<QuickstartTab> = [
  { id: "docker", label: "Docker", description: "Docker Compose로 서버와 데이터베이스를 백그라운드 실행합니다.", command: "docker compose up -d" },
  { id: "npx", label: "npx", description: "Node 24+ 환경에서 대화형 CLI 온보딩을 바로 실행합니다.", command: "npx @paperwork/cli onboard --yes" },
  { id: "pnpm", label: "pnpm", description: "로컬 저장소에서 내장 PGlite로 개발 서버를 시작합니다.", command: "pnpm dev" },
];

export function CliQuickstartSnippet({ className }: CliQuickstartSnippetProps) {
  const [activeId, setActiveId] = useState<QuickstartTabId>("docker");
  const [copiedId, setCopiedId] = useState<QuickstartTabId | null>(null);
  const [statusMessage, setStatusMessage] = useState("");
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const activeTab = QUICKSTART_TABS.find((tab) => tab.id === activeId) ?? QUICKSTART_TABS[0]!;

  function handleTabKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") nextIndex = (index + 1) % QUICKSTART_TABS.length;
    else if (event.key === "ArrowLeft") nextIndex = (index - 1 + QUICKSTART_TABS.length) % QUICKSTART_TABS.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = QUICKSTART_TABS.length - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    setActiveId(QUICKSTART_TABS[nextIndex]!.id);
    tabRefs.current[nextIndex]?.focus();
  }

  async function handleCopy(tab: QuickstartTab) {
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(tab.command);
      }
      setCopiedId(tab.id);
      setStatusMessage(`${tab.label} 실행 명령어를 복사했습니다.`);
      window.setTimeout(() => setCopiedId((prev) => (prev === tab.id ? null : prev)), 2000);
    } catch {
      setStatusMessage("명령어 복사에 실패했습니다. 명령어를 직접 선택해 복사해 주세요.");
    }
  }

  const isCopied = copiedId === activeTab.id;
  return (
    <section
      aria-labelledby="cli-quickstart-heading"
      className={cn("rounded-xl border border-border bg-card p-4 text-card-foreground shadow-xs", className)}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Terminal aria-hidden="true" className="size-4 text-[var(--pw-token-accent)]" />
          <h2 id="cli-quickstart-heading" className="text-balance text-sm font-semibold text-foreground">
            빠른 실행 명령어
          </h2>
        </div>
        <div role="tablist" aria-label="실행 방식 선택" className="inline-flex rounded-lg border border-border bg-muted/60 p-0.5">
          {QUICKSTART_TABS.map((tab, index) => {
            const selected = tab.id === activeTab.id;
            return (
              <button
                key={tab.id}
                ref={(el) => { tabRefs.current[index] = el; }}
                type="button"
                role="tab"
                id={`cli-quickstart-tab-${tab.id}`}
                aria-selected={selected}
                aria-controls={`cli-quickstart-panel-${tab.id}`}
                tabIndex={selected ? 0 : -1}
                onClick={() => setActiveId(tab.id)}
                onKeyDown={(e) => handleTabKeyDown(e, index)}
                className={cn(
                  "rounded-md px-2.5 py-1 text-xs font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  selected ? "bg-card text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground",
                )}
              >
                {tab.label}
              </button>
            );
          })}
        </div>
      </div>

      <div
        role="tabpanel"
        id={`cli-quickstart-panel-${activeTab.id}`}
        aria-labelledby={`cli-quickstart-tab-${activeTab.id}`}
        className="mt-3 space-y-2"
      >
        <p className="text-pretty text-xs text-muted-foreground">{activeTab.description}</p>
        <div className="flex items-center gap-2 rounded-lg border border-border bg-background/70 px-3 py-2">
          <code className="min-w-0 flex-1 truncate font-mono text-xs text-foreground">{activeTab.command}</code>
          <button
            type="button"
            onClick={() => void handleCopy(activeTab)}
            aria-label={`${activeTab.label} 명령어 복사`}
            className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border bg-card px-2.5 py-1 text-xs font-medium text-foreground transition-colors duration-150 hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {isCopied ? <Check aria-hidden="true" className="size-3.5 text-[var(--pw-token-success)]" /> : <Copy aria-hidden="true" className="size-3.5" />}
            <span>{isCopied ? "복사됨" : "복사"}</span>
          </button>
        </div>
      </div>

      <p role="status" aria-live="polite" className={cn("mt-2 text-xs text-[var(--pw-token-success-text)]", !statusMessage && "sr-only")}>
        {statusMessage}
      </p>
    </section>
  );
}
