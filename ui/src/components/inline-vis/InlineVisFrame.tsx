// Portions adapted from get-bb/bb (plugins/inline-vis/frame.ts @ 34bc22724fca) under the MIT License.
// Copyright (c) 2026 Michael Yong — see THIRD_PARTY_LICENSES.md §5.
// SPDX-License-Identifier: AGPL-3.0-only AND MIT
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  FRAME_SANDBOX,
  frameDocument,
  frameError,
  frameHeight,
  frameResult,
  frameTheme,
  frameThemeMessage,
  frameThemesEqual,
  parseSafeFrameLink,
  readFrameContentHeight,
  readFrameLinkRequest,
  type FrameTheme,
} from "./frame";

export interface InlineVisFrameProps {
  /** Untrusted HTML produced by an agent; it only ever runs inside the sandboxed iframe. */
  html: string;
  appearance: FrameTheme["appearance"];
  title?: string;
  /** Upper bound for the frame height in px (clamped to the frame limits). */
  maxHeight?: number | null;
}

interface PendingLink {
  id: string | number;
  url: string;
}

function readHostTheme(appearance: FrameTheme["appearance"]): FrameTheme {
  const style = getComputedStyle(document.documentElement);
  return frameTheme(appearance, (name) => style.getPropertyValue(name));
}

/**
 * Sandboxed inline visualization preview. The iframe gets `allow-scripts` only (opaque
 * origin, no cookies/storage/DOM access to the host). Because the origin is opaque,
 * `event.origin` is the string "null", so every message is authenticated by comparing
 * `event.source` with this iframe's contentWindow.
 */
export default function InlineVisFrame({
  html,
  appearance,
  title = "Inline visualization",
  maxHeight = null,
}: InlineVisFrameProps) {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const [theme, setTheme] = useState(() => readHostTheme(appearance));
  const initialTheme = useRef(theme);
  const [contentHeight, setContentHeight] = useState<number | undefined>(undefined);
  const [pendingLink, setPendingLink] = useState<PendingLink | null>(null);

  // Theme is baked in once (so theme changes never reload the frame) and pushed afterwards.
  const srcDoc = useMemo(
    () => frameDocument(html, { theme: initialTheme.current }),
    [html],
  );

  const postToFrame = useCallback((message: unknown) => {
    // "*" is required: a sandboxed frame without allow-same-origin has an opaque origin.
    iframeRef.current?.contentWindow?.postMessage(message, "*");
  }, []);

  useEffect(() => {
    const refresh = () =>
      setTheme((previous) => {
        const next = readHostTheme(appearance);
        return frameThemesEqual(previous, next) ? previous : next;
      });
    refresh();
    const observer = new MutationObserver(refresh);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "style", "data-theme"],
    });
    return () => observer.disconnect();
  }, [appearance]);

  useEffect(() => {
    postToFrame(frameThemeMessage(theme));
  }, [postToFrame, theme]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const frameWindow = iframeRef.current?.contentWindow;
      // Reject anything not sent by our own sandboxed frame (other frames, popups, extensions).
      if (!frameWindow || event.source !== frameWindow) return;
      const reported = readFrameContentHeight(event.data);
      if (reported !== undefined) {
        setContentHeight(reported);
        return;
      }
      const link = readFrameLinkRequest(event.data);
      if (link) setPendingLink(link);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  const resolveLink = (accepted: boolean) => {
    if (!pendingLink) return;
    const safeUrl = parseSafeFrameLink(pendingLink.url);
    if (accepted && safeUrl) {
      window.open(safeUrl, "_blank", "noopener,noreferrer");
      postToFrame(frameResult(pendingLink.id));
    } else {
      postToFrame(frameError(pendingLink.id, "Link was not opened."));
    }
    setPendingLink(null);
  };

  let pendingHost = "";
  if (pendingLink) pendingHost = new URL(pendingLink.url).host;

  return (
    <div className="my-3 space-y-2" data-testid="inline-vis">
      <iframe
        ref={iframeRef}
        title={title}
        sandbox={FRAME_SANDBOX}
        srcDoc={srcDoc}
        referrerPolicy="no-referrer"
        loading="lazy"
        onLoad={() => postToFrame(frameThemeMessage(theme))}
        className="block w-full rounded-md border border-border bg-background"
        style={{ height: frameHeight(maxHeight, contentHeight) }}
      />
      {pendingLink ? (
        <div
          role="group"
          aria-label="Confirm opening external link"
          className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-card px-3 py-2 text-sm text-card-foreground shadow-xs"
        >
          <span className="min-w-0 flex-1 break-all">
            This visualization wants to open <strong>{pendingHost}</strong> in a new tab:{" "}
            <span className="text-muted-foreground">{pendingLink.url}</span>
          </span>
          <Button size="sm" onClick={() => resolveLink(true)}>
            Open link
          </Button>
          <Button size="sm" variant="outline" onClick={() => resolveLink(false)}>
            Cancel
          </Button>
        </div>
      ) : null}
    </div>
  );
}
