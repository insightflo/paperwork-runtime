import type { ChangeEvent, DragEvent, ReactNode, RefObject } from "react";
import type { IssueAttachment } from "@paperwork/shared";
import { cn } from "../../lib/utils";
import { Button } from "@/components/ui/button";
import { Paperclip, Trash2 } from "lucide-react";
import { isImageAttachment } from "./issue-detail-utils";

export function IssueAttachmentUploadControl({
  fileInputRef,
  onFilePicked,
  canWrite,
  uploadPending,
  importPending,
  writeRequiredTitle,
  dragActive,
}: {
  fileInputRef: RefObject<HTMLInputElement | null>;
  onFilePicked: (evt: ChangeEvent<HTMLInputElement>) => Promise<void>;
  canWrite: boolean;
  uploadPending: boolean;
  importPending: boolean;
  writeRequiredTitle: string;
  dragActive: boolean;
}) {
  return (
    <>
      <input
        ref={fileInputRef}
        type="file" aria-label="Upload attachments"
        accept="image/*,application/pdf,text/plain,text/markdown,application/json,text/csv,text/html,.md,.markdown"
        className="hidden"
        onChange={onFilePicked}
        multiple
      />
      <Button
        variant="outline"
        size="sm"
        onClick={() => fileInputRef.current?.click()}
        disabled={!canWrite || uploadPending || importPending}
        title={!canWrite ? writeRequiredTitle : undefined}
        className={cn(
          "shadow-none disabled:cursor-not-allowed disabled:opacity-50",
          dragActive && "border-primary bg-primary/5",
        )}
      >
        <Paperclip className="h-3.5 w-3.5 mr-1.5" />
        {uploadPending || importPending ? "Uploading..." : "Upload attachment"}
      </Button>
    </>
  );
}

export function IssueAttachmentsSection({
  attachments,
  attachmentError,
  canWrite,
  writeRequiredTitle,
  deletePending,
  onDelete,
  setDragActive,
  onDropFiles,
  uploadControl,
  headingClassName,
  metadataClassName,
}: {
  attachments: IssueAttachment[];
  attachmentError: string | null;
  canWrite: boolean;
  writeRequiredTitle: string;
  deletePending: boolean;
  onDelete: (attachmentId: string) => void;
  setDragActive: (active: boolean) => void;
  onDropFiles: (evt: DragEvent<HTMLDivElement>) => Promise<void>;
  uploadControl: ReactNode;
  headingClassName: string;
  metadataClassName: string;
}) {
  if (attachments.length === 0) return null;

  return (
    <div
      className={cn(
        "space-y-3 tactile-card border-border bg-card dark:border-border dark:bg-card p-3 transition-colors",
      )}
      onDragEnter={(evt) => {
        evt.preventDefault();
        setDragActive(true);
      }}
      onDragOver={(evt) => {
        evt.preventDefault();
        setDragActive(true);
      }}
      onDragLeave={(evt) => {
        if (evt.currentTarget.contains(evt.relatedTarget as Node | null)) return;
        setDragActive(false);
      }}
      onDrop={(evt) => void onDropFiles(evt)}
    >
      <div className="flex items-center justify-between gap-2">
        <h3 className={headingClassName}>Attachments</h3>
        {uploadControl}
      </div>

      {attachmentError && (
        <p role="alert" className="whitespace-pre-wrap font-mono text-xs text-destructive">{attachmentError}</p>
      )}

      <div className="space-y-2">
        {attachments.map((attachment) => (
          <div key={attachment.id} className="rounded-[10px] border border-border bg-muted/40 p-2 shadow-[inset_0_1px_0_rgba(255,255,255,0.82)] dark:border-border dark:bg-background dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.05)]">
            <div className="flex items-center justify-between gap-2">
              <a
                href={attachment.contentPath}
                target="_blank"
                rel="noopener noreferrer"
                className="text-xs hover:underline truncate"
                title={attachment.originalFilename ?? attachment.id}
              >
                {attachment.originalFilename ?? attachment.id}
              </a>
              <button
                type="button" aria-label={`Delete attachment: ${attachment.originalFilename ?? attachment.id}`}
                className="text-muted-foreground hover:text-destructive disabled:cursor-not-allowed disabled:opacity-50"
                onClick={() => onDelete(attachment.id)}
                disabled={!canWrite || deletePending}
                title={!canWrite ? writeRequiredTitle : "Delete attachment"}
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
            <p className={metadataClassName}>
              {attachment.contentType} · {(attachment.byteSize / 1024).toFixed(1)} KB
            </p>
            {isImageAttachment(attachment) && (
              <a href={attachment.contentPath} target="_blank" rel="noopener noreferrer">
                <img
                  src={attachment.contentPath}
                  alt={attachment.originalFilename ?? "attachment"}
                  className="mt-2 max-h-56 rounded border border-border object-contain bg-accent/10 outline -outline-offset-1 outline-black/10 dark:outline-white/10"
                  loading="lazy" decoding="async"
                />
              </a>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
