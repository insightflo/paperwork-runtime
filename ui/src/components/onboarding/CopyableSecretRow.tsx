import { useEffect, useRef, useState } from "react";
import { Check, Copy, Eye, EyeOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export interface CopyableSecretRowProps {
  label?: string;
  value: string;
  maskedPreview?: string;
  copiedAnnouncement?: string;
  className?: string;
}

const DEFAULT_MASK = "••••••••••••••••";

export function CopyableSecretRow({
  label,
  value,
  maskedPreview = DEFAULT_MASK,
  copiedAnnouncement = "복사되었습니다",
  className,
}: CopyableSecretRowProps) {
  const [revealed, setRevealed] = useState(false);
  const [statusMessage, setStatusMessage] = useState("");
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => () => { if (timerRef.current !== null) window.clearTimeout(timerRef.current); }, []);

  async function handleCopy() {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    try {
      if (!navigator.clipboard?.writeText) throw new Error("clipboard unavailable");
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setStatusMessage(copiedAnnouncement);
    } catch {
      setCopied(false);
      setStatusMessage("복사에 실패했습니다");
    }
    timerRef.current = window.setTimeout(() => { setCopied(false); setStatusMessage(""); }, 2000);
  }

  return (
    <div className={cn("rounded-lg border border-border bg-card p-3 text-card-foreground", className)}>
      {label && <p className="mb-1.5 text-xs font-medium text-muted-foreground">{label}</p>}
      <div className="flex items-center gap-2">
        <code
          data-testid="copyable-secret-value"
          className="min-w-0 flex-1 truncate rounded-md border border-border bg-muted/60 px-2.5 py-1.5 font-mono text-xs text-foreground"
        >
          {revealed ? value : maskedPreview}
        </code>
        <Button
          type="button"
          variant="outline"
          size="sm"
          aria-pressed={revealed}
          aria-label={revealed ? "비밀 값 숨기기" : "비밀 값 표시"}
          onClick={() => setRevealed((prev) => !prev)}
          className="h-8 shrink-0 border-border bg-card px-2.5 text-xs text-foreground hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring"
        >
          {revealed ? <EyeOff aria-hidden="true" className="size-3.5" /> : <Eye aria-hidden="true" className="size-3.5" />}
          <span className="ml-1.5">{revealed ? "숨기기" : "보기"}</span>
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          aria-label={label ? `${label} 복사` : "비밀 값 복사"}
          onClick={() => void handleCopy()}
          className="h-8 shrink-0 border-border bg-card px-2.5 text-xs text-foreground hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring"
        >
          {copied ? <Check aria-hidden="true" className="size-3.5 text-[var(--pw-token-success-text)]" /> : <Copy aria-hidden="true" className="size-3.5" />}
          <span className="ml-1.5">{copied ? "복사됨" : "복사"}</span>
        </Button>
      </div>
      <span role="status" aria-live="polite" className="mt-1.5 block min-h-4 text-[11px] text-[var(--pw-token-success-text)]">
        {statusMessage}
      </span>
    </div>
  );
}
