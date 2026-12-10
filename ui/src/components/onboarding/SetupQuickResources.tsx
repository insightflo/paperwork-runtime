import { useState } from "react";
import { ArrowRight, Check, Container, Copy, Terminal } from "lucide-react";
import { Link } from "@/lib/router";
import { cn } from "@/lib/utils";

export interface SetupQuickResourcesProps {
  className?: string;
}

interface QuickCommandItem {
  id: "doctor" | "docker";
  label: string;
  description: string;
  command: string;
  ariaLabel: string;
  icon: typeof Terminal;
}

const QUICK_COMMANDS: ReadonlyArray<QuickCommandItem> = [
  {
    id: "doctor",
    label: "CLI 환경 진단 및 자동 복구",
    description: "Node·포트·어댑터·인증 구성을 한 번에 점검합니다.",
    command: "npx @paperwork/cli doctor --fix",
    ariaLabel: "CLI 진단 명령어 복사",
    icon: Terminal,
  },
  {
    id: "docker",
    label: "Docker 빠른 실행",
    description: "컨테이너 기반 서버와 데이터베이스를 백그라운드로 시작합니다.",
    command: "docker compose up -d",
    ariaLabel: "Docker 실행 명령어 복사",
    icon: Container,
  },
];

const LINK_CLASS =
  "inline-flex items-center gap-1 font-medium text-foreground transition-colors hover:text-[var(--pw-token-accent-text)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

export function SetupQuickResources({ className }: SetupQuickResourcesProps) {
  const [copiedId, setCopiedId] = useState<QuickCommandItem["id"] | null>(null);
  const [statusText, setStatusText] = useState("");

  async function handleCopy(item: QuickCommandItem) {
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(item.command);
      }
      setCopiedId(item.id);
      setStatusText(`${item.label} 명령어를 복사했습니다.`);
      window.setTimeout(() => setCopiedId((prev) => (prev === item.id ? null : prev)), 2000);
    } catch {
      setStatusText("클립보드 복사에 실패했습니다. 명령어를 직접 선택해 복사해 주세요.");
    }
  }

  return (
    <section
      aria-labelledby="setup-quick-resources-heading"
      className={cn("rounded-xl border border-border bg-card p-4 text-card-foreground shadow-xs", className)}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 id="setup-quick-resources-heading" className="text-balance text-sm font-semibold text-foreground">
            CLI · Docker 빠른 리소스
          </h2>
          <p className="mt-0.5 text-pretty text-xs text-muted-foreground">
            터미널에서 환경 진단이나 셀프 호스팅 실행이 필요할 때 바로 복사해 사용할 수 있습니다.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3 text-xs">
          <Link to="/instance/settings/general" className={LINK_CLASS}>
            <span>인스턴스 설정</span>
            <ArrowRight aria-hidden="true" className="size-3.5" />
          </Link>
          <Link to="/agents" className={LINK_CLASS}>
            <span>에이전트 관리</span>
            <ArrowRight aria-hidden="true" className="size-3.5" />
          </Link>
        </div>
      </div>

      <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-2">
        {QUICK_COMMANDS.map((item) => {
          const Icon = item.icon;
          const isCopied = copiedId === item.id;
          return (
            <div key={item.id} className="flex flex-col justify-between gap-2 rounded-lg border border-border bg-background/60 p-3">
              <div className="flex items-start gap-2">
                <Icon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-[var(--pw-token-accent)]" />
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-foreground">{item.label}</div>
                  <p className="mt-0.5 text-pretty text-[11px] text-muted-foreground">{item.description}</p>
                </div>
              </div>
              <div className="flex items-center gap-2 rounded-md border border-border bg-card px-2.5 py-1.5">
                <code className="min-w-0 flex-1 truncate font-mono text-xs text-foreground">{item.command}</code>
                <button
                  type="button"
                  onClick={() => void handleCopy(item)}
                  aria-label={item.ariaLabel}
                  className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border bg-background px-2 py-1 text-xs font-medium text-foreground transition-colors duration-150 hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {isCopied ? <Check aria-hidden="true" className="size-3.5 text-[var(--pw-token-success)]" /> : <Copy aria-hidden="true" className="size-3.5" />}
                  <span>{isCopied ? "복사됨" : "복사"}</span>
                </button>
              </div>
            </div>
          );
        })}
      </div>

      <p role="status" aria-live="polite" className={cn("mt-2 text-xs text-[var(--pw-token-success-text)]", !statusText && "sr-only")}>
        {statusText}
      </p>
    </section>
  );
}
