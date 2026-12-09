// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { act, forwardRef, useImperativeHandle, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NewIssueDialog } from "../components/NewIssueDialog";
import {
  DRAFT_DEBOUNCE_MS, getIssueDraftKey, loadIssueDraft, saveIssueDraft,
} from "../components/new-issue/useNewIssueDraft";

const createIssueMock = vi.fn();
const closeNewIssueMock = vi.fn();
const invalidateQueriesMock = vi.fn();
const pushToastMock = vi.fn();
const dialogState = { newIssueOpen: true, newIssueDefaults: {} as Record<string, unknown>, closeNewIssue: closeNewIssueMock };

vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({ data: undefined, isLoading: false, isSuccess: false }),
  useMutation: ({ mutationFn, onSuccess }: { mutationFn: (vars: unknown) => Promise<unknown>; onSuccess?: (res: unknown) => void }) => ({
    isPending: false, isError: false, error: null,
    mutate: (vars: unknown) => { Promise.resolve(mutationFn(vars)).then((res) => onSuccess?.(res)); },
    mutateAsync: mutationFn,
  }),
  useQueryClient: () => ({ invalidateQueries: invalidateQueriesMock }),
}));
vi.mock("../context/DialogContext", () => ({ useDialog: () => dialogState }));
vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({
    selectedCompanyId: "company-1",
    selectedCompany: { id: "company-1", name: "Acme", issuePrefix: "ACM", status: "active" },
    companies: [{ id: "company-1", name: "Acme", issuePrefix: "ACM", status: "active" }],
  }),
}));
vi.mock("../context/ToastContext", () => ({ useToast: () => ({ pushToast: pushToastMock }) }));
vi.mock("../api/issues", () => ({
  issuesApi: { create: (...args: unknown[]) => createIssueMock(...args), upsertDocument: vi.fn(), uploadAttachment: vi.fn() },
}));
vi.mock("../hooks/useProjectOrder", () => ({ useProjectOrder: () => ({ orderedProjects: [] }) }));
vi.mock("../hooks/useAdapterModelEfforts", () => ({ useAdapterModelEfforts: () => ({ data: [], isSuccess: false }) }));
vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ open, children }: { open: boolean; children: ReactNode }) => (open ? <div data-testid="dialog">{children}</div> : null),
  DialogContent: ({ children, onKeyDown }: { children: ReactNode; onKeyDown?: (e: React.KeyboardEvent) => void }) => (
    <div role="dialog" onKeyDown={onKeyDown}>{children}</div>
  ),
}));
vi.mock("@/components/ui/popover", () => ({
  Popover: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  PopoverTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
  PopoverContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../components/MarkdownEditor", () => ({
  MarkdownEditor: forwardRef(({ value, onChange, placeholder }: { value: string; onChange: (v: string) => void; placeholder?: string }, ref) => {
    useImperativeHandle(ref, () => ({ focus: vi.fn() }));
    return <textarea data-testid="mock-description" aria-label="Work item description" placeholder={placeholder} value={value} onChange={(e) => onChange(e.target.value)} />;
  }),
}));

let host: HTMLDivElement;
let root: Root;

function setInputValue(el: HTMLTextAreaElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

async function mountDialog() {
  await act(async () => { root.render(<NewIssueDialog />); });
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.useFakeTimers();
  window.localStorage.clear();
  createIssueMock.mockReset().mockResolvedValue({ id: "issue-1", identifier: "ACM-1" });
  closeNewIssueMock.mockReset();
  invalidateQueriesMock.mockReset();
  dialogState.newIssueOpen = true;
  dialogState.newIssueDefaults = {};
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
});

describe("UI Round 8 Track 1 — NewIssueDialog", () => {
  it("auto-saves and restores description-only drafts per company, and Discard clears storage", async () => {
    await mountDialog();
    const desc = host.querySelector<HTMLTextAreaElement>('[data-testid="mock-description"]')!;
    await act(async () => { setInputValue(desc, "Investigate warm-paper border contrast"); });
    await act(async () => { vi.advanceTimersByTime(DRAFT_DEBOUNCE_MS + 50); });

    const stored = loadIssueDraft("company-1");
    expect(stored?.description).toBe("Investigate warm-paper border contrast");
    expect(stored?.savedAt).toBeTypeOf("number");
    expect(loadIssueDraft("company-2")).toBeNull();
    expect(window.localStorage.getItem(getIssueDraftKey("company-1"))).toContain("Investigate warm-paper");

    await act(async () => root.unmount());
    root = createRoot(host);
    await mountDialog();

    expect(host.querySelector('[role="status"]')?.textContent).toContain("Draft restored");
    expect(host.querySelector<HTMLTextAreaElement>('[data-testid="mock-description"]')?.value).toBe("Investigate warm-paper border contrast");

    const discardBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Discard restored draft"]')!;
    expect(discardBtn.type).toBe("button");
    await act(async () => { discardBtn.click(); });

    expect(loadIssueDraft("company-1")).toBeNull();
    expect(host.querySelector('[role="status"]')).toBeNull();
    expect(host.querySelector<HTMLTextAreaElement>('[data-testid="mock-description"]')?.value).toBe("");
  });

  it("renders accessible FormValidationSummary alert with click-to-focus jump on invalid submit", async () => {
    await mountDialog();
    const submitBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Create Work Item"]')!;
    submitBtn.focus();
    await act(async () => { submitBtn.click(); });

    expect(createIssueMock).not.toHaveBeenCalled();
    const alert = host.querySelector('#new-issue-validation-summary[role="alert"]');
    expect(alert?.getAttribute("aria-live")).toBe("assertive");
    expect(alert?.textContent).toContain("Work item title");

    const titleEl = host.querySelector<HTMLTextAreaElement>("#new-issue-title")!;
    expect(titleEl.getAttribute("aria-invalid")).toBe("true");
    await act(async () => { alert!.querySelector<HTMLButtonElement>("button")!.click(); });
    expect(document.activeElement).toBe(titleEl);
  });

  it("supports IME-safe Cmd/Ctrl+Enter submit with kbd hint and clears saved draft on success", async () => {
    saveIssueDraft("company-1", {
      title: "", description: "Body ready", status: "todo", priority: "", assigneeValue: "",
      projectId: "", assigneeModelOverride: "", assigneeThinkingEffort: "", assigneeChrome: false,
      savedAt: Date.now(),
    });
    await mountDialog();

    const submitBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Create Work Item"]')!;
    expect(submitBtn.querySelector("kbd")?.textContent).toContain("⌘↵");

    const titleEl = host.querySelector<HTMLTextAreaElement>("#new-issue-title")!;
    await act(async () => { setInputValue(titleEl, "Ship keyboard submit"); });

    const dialogEl = host.querySelector('[role="dialog"]')!;
    const composingEvt = new KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true, cancelable: true });
    Object.defineProperty(composingEvt, "isComposing", { value: true });
    await act(async () => { dialogEl.dispatchEvent(composingEvt); });
    expect(createIssueMock).not.toHaveBeenCalled();

    const submitEvt = new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true });
    await act(async () => { dialogEl.dispatchEvent(submitEvt); await Promise.resolve(); });

    expect(createIssueMock).toHaveBeenCalledTimes(1);
    expect(createIssueMock).toHaveBeenCalledWith("company-1", expect.objectContaining({ title: "Ship keyboard submit" }));
    expect(loadIssueDraft("company-1")).toBeNull();
    expect(closeNewIssueMock).toHaveBeenCalledTimes(1);
  });

  it("enforces zero raw hex literals and zero slate-* classes across all 4 component files", () => {
    const files = [
      "../components/NewIssueDialog.tsx",
      "../components/new-issue/useNewIssueDraft.ts",
      "../components/new-issue/NewIssueWorkspaceSection.tsx",
      "../components/new-issue/FormValidationSummary.tsx",
    ];
    for (const rel of files) {
      const src = readFileSync(new URL(rel, import.meta.url), "utf8");
      expect(src.match(/(?<![\w-])#[0-9a-fA-F]{3,8}\b/g), `${rel} raw hex`).toBeNull();
      expect(src.match(/slate-/g), `${rel} slate-`).toBeNull();
    }
  });
});
