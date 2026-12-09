import { Component, type ErrorInfo, type ReactNode } from "react";
import { AlertTriangle, Check, Copy, Home, RefreshCw, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useNavigate } from "@/lib/router";

export interface ErrorBoundaryProps {
  children: ReactNode;
  onNavigateHome?: () => void;
  resetKey?: string;
  variant?: "root" | "route";
}

interface ErrorBoundaryState {
  hasError: boolean;
  errorRef: string | null;
  copyStatus: "idle" | "copied" | "failed";
  lastResetKey: string | undefined;
}

const FALLBACK_HEADING = "문제가 발생했어요";
const ROOT_FALLBACK_MESSAGE =
  "페이지를 표시하는 중에 예상치 못한 오류가 발생했습니다. 작업 중인 내용은 안전하게 보존되어 있으니, 잠시 후 아래 버튼으로 다시 시도해 주세요.";
const ROUTE_FALLBACK_MESSAGE =
  "이 화면을 표시하는 중에 예상치 못한 오류가 발생했습니다. 사이드바와 탐색 메뉴는 계속 사용할 수 있으니, 다시 시도하거나 다른 페이지로 이동해 주세요.";

function createOpaqueErrorRef(): string {
  const bytes = new Uint8Array(4);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") crypto.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  const token = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
  return `PW-UI-${Date.now().toString(36).slice(-4).toUpperCase()}-${token}`;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  private copyResetTimer: ReturnType<typeof setTimeout> | null = null;
  state: ErrorBoundaryState = { hasError: false, errorRef: null, copyStatus: "idle", lastResetKey: this.props.resetKey };

  static getDerivedStateFromError(): Partial<ErrorBoundaryState> {
    return { hasError: true, errorRef: createOpaqueErrorRef(), copyStatus: "idle" };
  }

  static getDerivedStateFromProps(props: ErrorBoundaryProps, state: ErrorBoundaryState): Partial<ErrorBoundaryState> | null {
    if (props.resetKey !== state.lastResetKey) {
      return { lastResetKey: props.resetKey, ...(state.hasError ? { hasError: false, errorRef: null, copyStatus: "idle" } : {}) };
    }
    return null;
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error(`[ErrorBoundary] render error (${this.state.errorRef ?? "unknown"}):`, error, info.componentStack);
  }

  componentWillUnmount(): void { this.clearCopyTimer(); }

  private clearCopyTimer(): void {
    if (this.copyResetTimer !== null) { clearTimeout(this.copyResetTimer); this.copyResetTimer = null; }
  }

  private handleRetry = (): void => {
    this.clearCopyTimer();
    this.setState({ hasError: false, errorRef: null, copyStatus: "idle" });
  };

  private handleReload = (): void => { window.location.reload(); };

  private handleGoHome = (): void => {
    const { onNavigateHome } = this.props;
    this.clearCopyTimer();
    this.setState({ hasError: false, errorRef: null, copyStatus: "idle" });
    if (onNavigateHome) { onNavigateHome(); return; }
    window.location.assign("/");
  };

  private handleCopyErrorRef = async (): Promise<void> => {
    const ref = this.state.errorRef;
    if (!ref) return;
    this.clearCopyTimer();
    try {
      if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) throw new Error("clipboard_unavailable");
      await navigator.clipboard.writeText(ref);
      this.setState({ copyStatus: "copied" });
    } catch {
      this.setState({ copyStatus: "failed" });
    }
    this.copyResetTimer = setTimeout(() => { this.copyResetTimer = null; this.setState({ copyStatus: "idle" }); }, 2000);
  };

  render(): ReactNode {
    if (!this.state.hasError) return this.props.children;
    const variant = this.props.variant ?? "root";
    const { errorRef, copyStatus } = this.state;
    const liveMessage =
      copyStatus === "copied" && errorRef ? `Copied error reference ${errorRef}`
        : copyStatus === "failed" ? "Unable to copy error reference" : "";

    return (
      <div
        role="alert"
        data-error-boundary-variant={variant}
        className={variant === "route" ? "mx-auto w-full max-w-xl py-8" : "mx-auto flex min-h-[60vh] w-full max-w-xl items-center px-4 py-10"}
      >
        <div className="w-full rounded-lg border border-border bg-card p-6 text-card-foreground shadow-xs">
          <div className="flex items-start gap-3">
            <span className="mt-0.5 inline-flex size-9 shrink-0 items-center justify-center rounded-md border border-destructive/30 bg-destructive/10 text-destructive">
              <AlertTriangle className="size-4" aria-hidden="true" />
            </span>
            <div className="min-w-0 flex-1">
              <h1 className="text-xl font-semibold text-foreground">{FALLBACK_HEADING}</h1>
              <p className="mt-1.5 text-sm text-muted-foreground">
                {variant === "route" ? ROUTE_FALLBACK_MESSAGE : ROOT_FALLBACK_MESSAGE}
              </p>
            </div>
          </div>

          {errorRef ? (
            <div className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/60 px-3 py-2">
              <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
                <span>Error ref</span>
                <code data-testid="error-boundary-ref" className="font-mono text-xs font-medium tabular-nums text-foreground">{errorRef}</code>
              </div>
              <button
                type="button"
                onClick={this.handleCopyErrorRef}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium text-foreground shadow-xs transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {copyStatus === "copied" ? <Check className="size-3.5 shrink-0" aria-hidden="true" /> : <Copy className="size-3.5 shrink-0" aria-hidden="true" />}
                <span>{copyStatus === "copied" ? "Copied" : "Copy error ref"}</span>
              </button>
            </div>
          ) : null}

          <span role="status" aria-live="polite" className="sr-only">{liveMessage}</span>

          <div className="mt-5 flex flex-wrap gap-2">
            <Button type="button" variant="outline" onClick={this.handleRetry} aria-label="Try again — 다시 시도">
              <RotateCcw className="size-3.5 shrink-0" aria-hidden="true" />
              <span>다시 시도</span>
            </Button>
            <Button type="button" variant="outline" onClick={this.handleReload}>
              <RefreshCw className="size-3.5 shrink-0" aria-hidden="true" />
              <span>Reload page</span>
            </Button>
            <Button type="button" onClick={this.handleGoHome}>
              <Home className="size-3.5 shrink-0" aria-hidden="true" />
              <span>홈으로 이동</span>
            </Button>
          </div>
        </div>
      </div>
    );
  }
}

export function ErrorBoundaryWithNavigation({ children }: { children: ReactNode }) {
  const navigate = useNavigate();
  return <ErrorBoundary variant="root" onNavigateHome={() => navigate("/", { replace: true })}>{children}</ErrorBoundary>;
}
