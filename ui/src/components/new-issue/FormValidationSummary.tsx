import { AlertCircle } from "lucide-react";
import { cn } from "../../lib/utils";

export interface FormValidationError {
  id: string;
  fieldId: string;
  label: string;
  message: string;
  onFocus?: () => void;
}

export interface FormValidationSummaryProps {
  errors: FormValidationError[];
  heading?: string;
  id?: string;
  className?: string;
}

export function FormValidationSummary({
  errors,
  heading,
  id = "new-issue-validation-summary",
  className,
}: FormValidationSummaryProps) {
  if (errors.length === 0) return null;

  const summaryHeading =
    heading ??
    `Please fix ${errors.length} ${errors.length === 1 ? "issue" : "issues"} before creating this work item`;

  function focusErrorField(error: FormValidationError) {
    if (error.onFocus) {
      error.onFocus();
      return;
    }
    const target = document.getElementById(error.fieldId);
    if (target instanceof HTMLElement) {
      target.focus();
      target.scrollIntoView?.({ block: "nearest" });
    }
  }

  return (
    <div
      id={id}
      role="alert"
      aria-live="assertive"
      className={cn(
        "rounded-lg border border-destructive/30 bg-[var(--pw-token-danger-soft)] px-3 py-2 text-xs text-[var(--pw-token-danger-text)]",
        className,
      )}
    >
      <div className="flex items-center gap-1.5 font-medium tabular-nums">
        <AlertCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span>{summaryHeading}</span>
      </div>
      <ul className="mt-1.5 space-y-1 pl-5 list-disc">
        {errors.map((error) => (
          <li key={error.id}>
            <button
              type="button"
              aria-label={`Jump to ${error.label}: ${error.message}`}
              className="inline-flex flex-wrap items-baseline gap-1 rounded-sm text-left underline decoration-current/50 underline-offset-2 transition-opacity hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => focusErrorField(error)}
            >
              <span className="font-medium">{error.label}:</span>
              <span>{error.message}</span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
