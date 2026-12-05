import { useCallback, useRef, useState } from "react";
import { cn } from "@/lib/utils";

interface CopyTextProps {
  text: string;
  /** What to display. Defaults to `text`. */
  children?: React.ReactNode;
  className?: string;
  /** Tooltip message shown after copying. Default: "Copied!" */
  copiedLabel?: string;
}

export function CopyText({ text, children, className, copiedLabel = "Copied!" }: CopyTextProps) {
  const [visible, setVisible] = useState(false);
  const [label, setLabel] = useState(copiedLabel);
  const timerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const handleClick = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(text);
      setLabel(copiedLabel);
    } catch {
      setLabel("Copy failed");
    }
    clearTimeout(timerRef.current);
    setVisible(true);
    timerRef.current = setTimeout(() => setVisible(false), 1500);
  }, [copiedLabel, text]);

  return (
    <span className="relative inline-flex">
      <button
        ref={triggerRef}
        type="button"
        aria-label={`Copy ${text}`}
        className={cn(
          "cursor-copy hover:text-foreground active:scale-[0.97] motion-reduce:active:scale-100 transition-[color,transform,scale] duration-100 ease-[var(--pw-ease-press)]",
          className,
        )}
        onClick={handleClick}
      >
        {children ?? text}
      </button>
      <span
        role="status"
        aria-live="polite"
        className={cn(
          "pointer-events-none absolute left-1/2 -translate-x-1/2 bottom-full mb-1.5 rounded-md bg-foreground text-background px-2 py-1 text-xs whitespace-nowrap transition-[opacity,translate,scale] duration-200 ease-[var(--pw-ease-spring)] motion-reduce:transition-opacity motion-reduce:translate-y-0 motion-reduce:scale-100",
          visible ? "opacity-100 translate-y-0 scale-100" : "opacity-0 translate-y-1 scale-95",
        )}
      >
        {visible ? label : ""}
      </span>
    </span>
  );
}
