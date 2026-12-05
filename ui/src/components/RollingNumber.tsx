import { type CSSProperties, useEffect, useRef } from "react";
import { cn } from "@/lib/utils";

type Direction = "rise" | "fall";

interface PrevSnapshot {
  text: string;
  num: number;
  gens: Record<number, number>;
  anim: Record<number, Direction | undefined>;
}

const DIGIT_RE = /\d/;
const SUFFIX_MULT: Record<string, number> = { K: 1e3, M: 1e6, B: 1e9 };

function parseNumericValue(text: string): number {
  const cleaned = text.replace(/[,$\s%]/g, "");
  const match = cleaned.match(/-?\d+(?:\.\d+)?([KMB])?/i);
  if (!match) return Number.NaN;
  const num = Number.parseFloat(match[0]);
  if (!Number.isFinite(num)) return Number.NaN;
  const suffix = match[1]?.toUpperCase();
  return suffix ? num * (SUFFIX_MULT[suffix] ?? 1) : num;
}

/** Odometer-style numeric display that preserves exact textContent and animates only changed digits. */
export function RollingNumber({ value, className }: { value: string | number; className?: string }) {
  const text = String(value);
  const nextNum = parseNumericValue(text);
  const prevRef = useRef<PrevSnapshot | null>(null);
  const prev = prevRef.current;
  const gens: Record<number, number> = {};
  const anim: Record<number, Direction | undefined> = {};

  if (!prev) {
    for (let i = 0; i < text.length; i++) {
      if (!DIGIT_RE.test(text[i]!)) continue;
      const slot = text.length - 1 - i;
      gens[slot] = 0;
      anim[slot] = "rise";
    }
  } else if (text === prev.text) {
    Object.assign(gens, prev.gens);
    Object.assign(anim, prev.anim);
  } else {
    const dir: Direction =
      Number.isFinite(nextNum) && Number.isFinite(prev.num) && nextNum < prev.num ? "fall" : "rise";
    for (let i = 0; i < text.length; i++) {
      const ch = text[i]!;
      if (!DIGIT_RE.test(ch)) continue;
      const slot = text.length - 1 - i;
      const prevIdx = prev.text.length - 1 - slot;
      const prevCh = prevIdx >= 0 ? prev.text[prevIdx] : undefined;
      const prevGen = prev.gens[slot] ?? 0;
      gens[slot] = ch !== prevCh ? prevGen + 1 : prevGen;
      anim[slot] = ch !== prevCh ? dir : undefined;
    }
  }

  useEffect(() => {
    prevRef.current = { text, num: nextNum, gens, anim };
  });

  let staggerIdx = 0;
  return (
    <span className={cn("inline-flex items-baseline whitespace-pre tabular-nums", className)}>
      {Array.from(text, (ch, i) => {
        if (!DIGIT_RE.test(ch)) return <span key={`s-${i}`}>{ch}</span>;
        const slot = text.length - 1 - i;
        const dir = anim[slot];
        const cls = dir === "rise" ? "pw-digit-rise" : dir === "fall" ? "pw-digit-fall" : undefined;
        const style = dir ? ({ "--pw-stagger-i": staggerIdx++ } as CSSProperties) : undefined;
        return (
          <span key={`d-${slot}-${gens[slot] ?? 0}`} className={cls} style={style}>
            {ch}
          </span>
        );
      })}
    </span>
  );
}
