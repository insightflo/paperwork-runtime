// Portions adapted from get-bb/bb (plugins/agent-annotations/page-script.ts @ 34bc22724fca) under the MIT License.
// Copyright (c) 2026 Michael Yong — see THIRD_PARTY_LICENSES.md §5.
// SPDX-License-Identifier: AGPL-3.0-only AND MIT
import { useEffect, useMemo, useReducer, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import {
  buildElementSelector,
  formatAnnotationsAsMarkdown,
  readReactFiberComponentName,
  readSourceHint,
  type PinnedAnnotationPayload,
} from "./annotation-model";

export interface AnnotationOverlayProps {
  /** Descendants of this element can be pinned; everything else is left untouched. */
  container: HTMLElement | null;
  active: boolean;
  onClose: () => void;
  onSubmitAnnotations: (markdown: string, pins: PinnedAnnotationPayload[]) => void;
  title?: string;
}

interface Pin {
  payload: PinnedAnnotationPayload;
  element: Element;
}

interface Draft {
  element: Element;
  selector: string;
  componentName: string | null;
  sourceHint: string | null;
}

const OVERLAY_ATTRIBUTE = "data-annotation-overlay";
const POPOVER_WIDTH = 320;
const POPOVER_HEIGHT = 220;

function relativeRect(element: Element, container: HTMLElement) {
  const box = element.getBoundingClientRect();
  const origin = container.getBoundingClientRect();
  return { x: box.left - origin.left, y: box.top - origin.top, width: box.width, height: box.height };
}

/**
 * Native React overlay for pinning numbered review notes on elements of a container.
 * It never injects scripts or markup into the host page: it only listens for clicks in
 * the capture phase while active and renders its own controls through a portal.
 */
export default function AnnotationOverlay({
  container,
  active,
  onClose,
  onSubmitAnnotations,
  title,
}: AnnotationOverlayProps) {
  const [pins, setPins] = useState<Pin[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [comment, setComment] = useState("");
  const [status, setStatus] = useState("");
  const [, reposition] = useReducer((tick: number) => tick + 1, 0);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const draftRef = useRef(draft);
  draftRef.current = draft;

  const payloads = useMemo(() => pins.map((pin) => pin.payload), [pins]);
  const markdown = useMemo(() => formatAnnotationsAsMarkdown(payloads, { title }), [payloads, title]);

  useEffect(() => {
    if (active) return;
    setPins([]);
    setDraft(null);
    setComment("");
    setStatus("");
  }, [active]);

  useEffect(() => {
    if (!active || !container) return;
    const onClick = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Element) || target.closest(`[${OVERLAY_ATTRIBUTE}]`)) return;
      if (!container.contains(target)) return;
      event.preventDefault();
      event.stopPropagation();
      setComment("");
      setStatus("");
      setDraft({
        element: target,
        selector: buildElementSelector(target),
        componentName: readReactFiberComponentName(target),
        sourceHint: readSourceHint(target),
      });
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      if (draftRef.current === null) closeRef.current();
      else setDraft(null);
    };
    document.addEventListener("click", onClick, true);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", reposition, true);
    window.addEventListener("resize", reposition);
    return () => {
      document.removeEventListener("click", onClick, true);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", reposition, true);
      window.removeEventListener("resize", reposition);
    };
  }, [active, container]);

  if (!active || !container || typeof document === "undefined") return null;

  const addPin = () => {
    const text = comment.trim();
    if (!draft || text === "") return;
    const number = pins.reduce((max, pin) => Math.max(max, pin.payload.number), 0) + 1;
    const payload: PinnedAnnotationPayload = {
      id: `pin-${number}`,
      number,
      selector: draft.selector,
      componentName: draft.componentName,
      sourceHint: draft.sourceHint,
      comment: text,
      rect: relativeRect(draft.element, container),
    };
    setPins((current) => [...current, { payload, element: draft.element }]);
    setDraft(null);
    setComment("");
  };

  const submit = () => {
    if (pins.length === 0) return;
    onSubmitAnnotations(markdown, payloads);
    setPins([]);
    setStatus("Feedback sent.");
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(markdown);
      setStatus("Markdown copied.");
    } catch {
      setStatus("Copy failed. Use Submit feedback instead.");
    }
  };

  const removePin = (id: string) => setPins((current) => current.filter((pin) => pin.payload.id !== id));

  const onDraftKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      addPin();
    }
  };

  const draftBox = draft?.element.getBoundingClientRect();
  const popoverStyle = draftBox
    ? {
        top: Math.max(8, Math.min(draftBox.bottom + 8, window.innerHeight - POPOVER_HEIGHT)),
        left: Math.max(8, Math.min(draftBox.left, window.innerWidth - POPOVER_WIDTH - 8)),
        width: POPOVER_WIDTH,
      }
    : undefined;

  return createPortal(
    <div {...{ [OVERLAY_ATTRIBUTE]: "" }}>
      {pins.map(({ payload, element }) => {
        if (!element.isConnected) return null;
        const box = element.getBoundingClientRect();
        return (
          <button
            key={payload.id}
            type="button"
            aria-label={`Pin ${payload.number}: ${payload.comment}`}
            title={payload.comment}
            className="fixed z-50 flex size-6 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border border-background bg-primary text-xs font-semibold text-primary-foreground shadow-md"
            style={{ top: box.top, left: box.left }}
            onClick={() => removePin(payload.id)}
          >
            {payload.number}
          </button>
        );
      })}
      {draft && popoverStyle ? (
        <div
          role="dialog"
          aria-label="Add annotation"
          className="fixed z-50 space-y-2 rounded-md border border-border bg-popover p-3 text-popover-foreground shadow-lg"
          style={popoverStyle}
        >
          <p className="truncate text-xs text-muted-foreground">{`${draft.componentName ?? ""} ${draft.selector}`.trim()}</p>
          <Textarea
            autoFocus
            aria-label="Review note"
            placeholder="What should change here?"
            value={comment}
            onChange={(event) => setComment(event.target.value)}
            onKeyDown={onDraftKeyDown}
          />
          <div className="flex justify-end gap-2">
            <Button size="sm" variant="outline" onClick={() => setDraft(null)}>Cancel</Button>
            <Button size="sm" disabled={comment.trim() === ""} onClick={addPin}>
              Add pin
            </Button>
          </div>
        </div>
      ) : null}
      <section
        aria-label="Annotations"
        className="fixed bottom-4 right-4 z-50 w-80 space-y-2 rounded-md border border-border bg-card p-3 text-sm text-card-foreground shadow-lg"
      >
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-sm font-medium">Annotations ({pins.length})</h2>
          <Button size="xs" variant="ghost" onClick={onClose}>Done</Button>
        </div>
        <p className="text-xs text-muted-foreground">Click an element to pin a note. Esc cancels.</p>
        <ol className="max-h-40 space-y-1 overflow-auto text-xs">
          {pins.map(({ payload }) => (
            <li key={payload.id} className="flex items-start justify-between gap-2">
              <span className="min-w-0 break-words">
                <strong>{payload.number}.</strong> {payload.comment}
              </span>
              <Button size="xs" variant="ghost" aria-label={`Remove pin ${payload.number}`} onClick={() => removePin(payload.id)}>
                Remove
              </Button>
            </li>
          ))}
        </ol>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" disabled={pins.length === 0} onClick={submit}>
            Submit feedback
          </Button>
          <Button size="sm" variant="outline" disabled={pins.length === 0} onClick={copy}>
            Copy Markdown
          </Button>
          <Button size="sm" variant="ghost" disabled={pins.length === 0} onClick={() => setPins([])}>Clear</Button>
        </div>
        <p role="status" aria-live="polite" className="min-h-4 text-xs text-muted-foreground">{status}</p>
      </section>
    </div>,
    document.body,
  );
}
