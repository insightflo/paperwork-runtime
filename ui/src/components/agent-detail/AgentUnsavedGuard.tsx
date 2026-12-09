import { AlertTriangle } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "../../lib/utils";

export interface AgentUnsavedGuardProps {
  isMobile: boolean;
  showSaveBar: boolean;
  saving: boolean;
  pendingTabLabel: string | null;
  canSave?: boolean;
  onSave: () => void;
  onCancel: () => void;
  onStay: () => void;
  onDiscardAndSwitch: () => void;
  onSaveAndSwitch: () => void;
}

export function AgentUnsavedGuard({
  isMobile,
  showSaveBar,
  saving,
  pendingTabLabel,
  canSave = true,
  onSave,
  onCancel,
  onStay,
  onDiscardAndSwitch,
  onSaveAndSwitch,
}: AgentUnsavedGuardProps) {
  const dialogOpen = pendingTabLabel !== null;

  return (
    <>
      {/* Floating Save/Cancel bar (desktop) */}
      {!isMobile && (
        <div
          className={cn(
            "sticky top-6 z-10 float-right transition-opacity duration-150",
            showSaveBar ? "opacity-100" : "pointer-events-none opacity-0",
          )}
          aria-hidden={!showSaveBar}
        >
          <div className="tactile-card flex items-center gap-2 border-border bg-card px-3 py-1.5 text-card-foreground shadow-sm">
            <span
              role="status"
              aria-live="polite"
              className="hidden items-center gap-1.5 text-xs text-muted-foreground sm:inline-flex"
            >
              <span className="size-1.5 rounded-full bg-primary" aria-hidden="true" />
              {saving ? "Saving…" : "Unsaved changes"}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={onCancel}
              disabled={saving || !showSaveBar}
              tabIndex={showSaveBar ? 0 : -1}
            >
              Cancel
            </Button>
            <Button
              type="button"
              size="sm"
              onClick={onSave}
              disabled={saving || !showSaveBar}
              tabIndex={showSaveBar ? 0 : -1}
            >
              {saving ? "Saving…" : "Save"}
            </Button>
          </div>
        </div>
      )}

      {/* Mobile fixed bottom Save/Cancel bar */}
      {isMobile && showSaveBar && (
        <div className="fixed inset-x-0 bottom-0 z-30 border-t border-border bg-card text-card-foreground shadow-md">
          <div
            className="flex items-center justify-between gap-2 px-3 py-2"
            style={{ paddingBottom: "max(env(safe-area-inset-bottom), 0.5rem)" }}
          >
            <span role="status" aria-live="polite" className="text-xs text-muted-foreground">
              {saving ? "Saving…" : "Unsaved changes"}
            </span>
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={onCancel}
                disabled={saving}
              >
                Cancel
              </Button>
              <Button
                type="button"
                size="sm"
                onClick={onSave}
                disabled={saving}
              >
                {saving ? "Saving…" : "Save"}
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* Accessible confirmation dialog for tab switching with unsaved edits */}
      <Dialog open={dialogOpen} onOpenChange={(open) => { if (!open) onStay(); }}>
        <DialogContent className="border-border bg-card text-card-foreground sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-balance text-base font-semibold text-foreground">
              <AlertTriangle className="size-4 shrink-0 text-primary" aria-hidden="true" />
              Unsaved changes
            </DialogTitle>
            <DialogDescription className="text-pretty text-sm text-muted-foreground">
              You have unsaved edits on this tab. Save or discard your changes before switching to{" "}
              <span className="font-medium text-foreground">{pendingTabLabel}</span>.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="gap-2 sm:justify-end">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={onStay}
              disabled={saving}
            >
              Stay
            </Button>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              onClick={onDiscardAndSwitch}
              disabled={saving}
            >
              Discard &amp; Switch
            </Button>
            {canSave && (
              <Button
                type="button"
                size="sm"
                onClick={onSaveAndSwitch}
                disabled={saving}
              >
                {saving ? "Saving…" : "Save & Switch"}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
