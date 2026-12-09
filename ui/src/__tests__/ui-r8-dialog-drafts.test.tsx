// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "../components/ui/tooltip";
import { useFormDraft } from "../hooks/useFormDraft";
import { NewProjectDialog } from "../components/NewProjectDialog";
import { NewMissionDialog } from "../components/NewMissionDialog";

const mocks = vi.hoisted(() => ({
  closeNewProject: vi.fn(),
  closeNewMission: vi.fn(),
  createProject: vi.fn(async () => ({ id: "proj-1" })),
  createMission: vi.fn(async () => ({ id: "mission-1" })),
}));

vi.mock("../context/DialogContext", () => ({
  useDialog: () => ({
    newProjectOpen: true, closeNewProject: mocks.closeNewProject,
    newMissionOpen: true, closeNewMission: mocks.closeNewMission, newMissionDefaults: undefined,
  }),
}));
vi.mock("../context/CompanyContext", () => ({
  useCompany: () => ({ selectedCompanyId: "co-1", selectedCompany: { id: "co-1", name: "Paperwork" } }),
}));
vi.mock("../api/projects", () => ({ projectsApi: { create: mocks.createProject, list: async () => [], createWorkspace: vi.fn() } }));
vi.mock("../api/missions", () => ({ missionsApi: { create: mocks.createMission } }));
vi.mock("../api/agents", () => ({ agentsApi: { list: async () => [{ id: "ag-1", name: "Planner" }] } }));
vi.mock("../components/MarkdownEditor", () => ({ MarkdownEditor: () => <div data-testid="md" /> }));
vi.mock("../components/PathInstructionsModal", () => ({ ChoosePathButton: () => null }));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let host: HTMLDivElement;
let root: Root;
let client: QueryClient;

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  mocks.closeNewProject.mockClear(); mocks.closeNewMission.mockClear();
  mocks.createProject.mockClear(); mocks.createMission.mockClear();
  host = document.createElement("div"); document.body.append(host);
  root = createRoot(host);
  client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
});
afterEach(async () => {
  await act(async () => root.unmount());
  client.clear(); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});

async function render(node: React.ReactNode) {
  await act(async () => root.render(<QueryClientProvider client={client}><TooltipProvider>{node}</TooltipProvider></QueryClientProvider>));
  await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
}
async function setInput(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function fireKey(target: Element, init: KeyboardEventInit & { isComposing?: boolean }) {
  await act(async () => {
    const ev = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
    if (init.isComposing) Object.defineProperty(ev, "isComposing", { value: true });
    target.dispatchEvent(ev);
  });
}

function DraftHarness({ storageKey }: { storageKey: string }) {
  const [text, setText] = useState("");
  const { hasRestoredDraft, restoredAt, discardDraft } = useFormDraft({
    storageKey, enabled: true, value: { text }, isEmpty: (v) => !v.text.trim(), onRestore: (d) => setText(d.text),
  });
  return (
    <div>
      <input aria-label="Draft field" value={text} onChange={(e) => setText(e.target.value)} />
      <span data-testid="restored">{hasRestoredDraft ? String(restoredAt) : "none"}</span>
      <button type="button" onClick={() => { discardDraft(); setText(""); }}>Discard</button>
    </div>
  );
}

describe("useFormDraft", () => {
  it("restores saved drafts, tracks restoredAt, discards cleanly, and survives storage errors", async () => {
    const key = "test:draft:1";
    localStorage.setItem(key, JSON.stringify({ data: { text: "Recovered" }, savedAt: 1700000000000 }));
    await render(<DraftHarness storageKey={key} />);
    expect(document.querySelector<HTMLInputElement>('[aria-label="Draft field"]')!.value).toBe("Recovered");
    expect(document.querySelector('[data-testid="restored"]')?.textContent).toBe("1700000000000");
    await act(async () => document.querySelector("button")!.click());
    expect(localStorage.getItem(key)).toBeNull();
    expect(document.querySelector('[data-testid="restored"]')?.textContent).toBe("none");
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("QuotaExceededError"); });
    await setInput(document.querySelector<HTMLInputElement>('[aria-label="Draft field"]')!, "Safe write");
    expect(document.querySelector<HTMLInputElement>('[aria-label="Draft field"]')!.value).toBe("Safe write");
  });
});

describe("NewProjectDialog drafts, validation & keyboard", () => {
  const key = "paperwork:draft:new-project:co-1";
  it("restores draft, guards Esc when dirty, and discards on confirm", async () => {
    localStorage.setItem(key, JSON.stringify({ data: { name: "Saved Proj", description: "", status: "planned", targetDate: "", workspaceLocalPath: "", workspaceRepoUrl: "" }, savedAt: 1700000000000 }));
    await render(<NewProjectDialog />);
    expect(document.querySelector<HTMLInputElement>('[aria-label="Work context name"]')!.value).toBe("Saved Proj");
    expect(document.querySelector('[role="status"]')?.textContent).toContain("Restored unsaved draft");
    await fireKey(document.querySelector('[role="dialog"]')!, { key: "Escape" });
    expect(mocks.closeNewProject).not.toHaveBeenCalled();
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Discard and close"]')!.click());
    expect(localStorage.getItem(key)).toBeNull();
    expect(mocks.closeNewProject).toHaveBeenCalledOnce();
  });

  it("shows validation alert + aria-invalid, closes cleanly on Esc, and submits via IME-safe Cmd+Enter", async () => {
    await render(<NewProjectDialog />);
    const dialog = document.querySelector('[role="dialog"]')!;
    const input = document.querySelector<HTMLInputElement>('[aria-label="Work context name"]')!;
    await fireKey(dialog, { key: "Escape" });
    expect(mocks.closeNewProject).toHaveBeenCalledOnce();
    await fireKey(dialog, { key: "Enter", metaKey: true });
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("Work context name is required.");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    await setInput(input, "Alpha");
    expect(localStorage.getItem(key)).toContain("Alpha");
    await fireKey(dialog, { key: "Enter", metaKey: true, isComposing: true });
    expect(mocks.createProject).not.toHaveBeenCalled();
    await fireKey(dialog, { key: "Enter", ctrlKey: true });
    await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
    expect(mocks.createProject).toHaveBeenCalledWith("co-1", expect.objectContaining({ name: "Alpha" }));
    expect(localStorage.getItem(key)).toBeNull();
  });
});

describe("NewMissionDialog drafts, validation & keyboard", () => {
  const key = "paperwork:draft:new-mission:co-1";
  it("restores draft, validates blank title, guards Esc when dirty, and submits on Cmd+Enter", async () => {
    localStorage.setItem(key, JSON.stringify({ data: { title: "Saved Mission", description: "", status: "planning", ownerAgentId: "ag-1", projectId: "" }, savedAt: 1700000000000 }));
    await render(<NewMissionDialog />);
    const dialog = document.querySelector('[role="dialog"]')!;
    const input = document.querySelector<HTMLInputElement>('[aria-label="Mission title"]')!;
    expect(input.value).toBe("Saved Mission");
    await fireKey(dialog, { key: "Escape" });
    expect(mocks.closeNewMission).not.toHaveBeenCalled();
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Keep editing"]')!.click());
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Discard restored draft"]')!.click());
    expect(input.value).toBe(""); expect(localStorage.getItem(key)).toBeNull();
    await fireKey(dialog, { key: "Enter", metaKey: true });
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("Mission title is required.");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    await setInput(input, "Launch v2");
    await fireKey(dialog, { key: "Enter", metaKey: true, isComposing: true });
    expect(mocks.createMission).not.toHaveBeenCalled();
    await fireKey(dialog, { key: "Enter", metaKey: true });
    await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
    expect(mocks.createMission).toHaveBeenCalledWith("co-1", expect.objectContaining({ title: "Launch v2" }));
    expect(localStorage.getItem(key)).toBeNull();
  });
});

describe("UI Round 8 Track 2 warm-paper token hygiene", () => {
  it.each(["../hooks/useFormDraft.ts", "../components/NewProjectDialog.tsx", "../components/NewMissionDialog.tsx"])(
    "has 0 raw hex literals and 0 slate-* classes in %s",
    (relPath) => {
      const src = readFileSync(new URL(relPath, import.meta.url), "utf8");
      expect(src).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
      expect(src).not.toMatch(/\bslate-/);
    },
  );
});
