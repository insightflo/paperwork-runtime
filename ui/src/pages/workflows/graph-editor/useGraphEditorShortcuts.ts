import { useEffect, useRef } from "react";
import type { PendingWorkflowConnection } from "../workflow-control-nodes.js";
import { isEditableKeyboardTarget } from "./WorkflowGraphEditorHelpers.js";

export type UseGraphEditorShortcutsOptions = {
  enabled?: boolean;
  detailsOpen?: boolean;
  pendingConnection: PendingWorkflowConnection | null;
  onDeleteSelected: () => void;
  onCancelPendingConnection: () => void;
  onFitCanvas: () => void;
  onResetZoom: () => void;
  onCenterSelected: () => void;
  onToggleGridSnap?: () => void;
  onToggleEdgeRouteStyle?: () => void;
};

/**
 * Keyboard shortcuts for the workflow graph canvas.
 * Bypasses all shortcuts when editing text, holding modifiers, or when GraphDetailsDialog is open.
 */
export function useGraphEditorShortcuts(options: UseGraphEditorShortcutsOptions): void {
  const { enabled = true, detailsOpen = false } = options;
  const optionsRef = useRef(options);
  optionsRef.current = options;

  useEffect(() => {
    if (!enabled || detailsOpen) return undefined;

    const handleKeyDown = (event: KeyboardEvent): void => {
      const current = optionsRef.current;
      if (current.enabled === false || current.detailsOpen) return;
      if (event.isComposing) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (isEditableKeyboardTarget(event.target)) return;

      if (event.key === "Escape") {
        // Bubble-phase only: never block GraphDetailsDialog or other Escape listeners.
        if (!event.defaultPrevented && current.pendingConnection !== null && !current.detailsOpen) {
          current.onCancelPendingConnection();
        }
        return;
      }

      if (event.defaultPrevented) return;

      if (event.key === "Delete" || event.key === "Backspace") {
        event.preventDefault();
        current.onDeleteSelected();
        return;
      }

      const lowerKey = event.key.toLowerCase();
      if (lowerKey === "f") {
        event.preventDefault();
        current.onFitCanvas();
        return;
      }
      if (event.key === "1") {
        event.preventDefault();
        current.onResetZoom();
        return;
      }
      if (lowerKey === "c") {
        event.preventDefault();
        current.onCenterSelected();
        return;
      }
      if (lowerKey === "g" && current.onToggleGridSnap) {
        event.preventDefault();
        current.onToggleGridSnap();
        return;
      }
      if (lowerKey === "e" && current.onToggleEdgeRouteStyle) {
        event.preventDefault();
        current.onToggleEdgeRouteStyle();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [enabled, detailsOpen]);
}
