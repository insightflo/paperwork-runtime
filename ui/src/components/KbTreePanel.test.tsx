// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import { act } from "react";
import { KbTreePanel } from "./KbTreePanel";
import {
  knowledgeBasesApi,
  type KbNodeDetailDto,
  type KbNodeRowDto,
  type KbTreeItemDto,
  type KbTreeNodeDto,
} from "../api/knowledgeBases";

vi.mock("../lib/companyLanguage", () => ({
  useCompanyLanguage: () => "ko",
  L: (_lang: string, m: { en: string; ko: string }) => m.ko,
}));

vi.mock("../api/knowledgeBases", () => ({
  knowledgeBasesApi: {
    tree: vi.fn(), search: vi.fn(), readNode: vi.fn(), lint: vi.fn(), setCertified: vi.fn(),
    createKb: vi.fn(), upsertNode: vi.fn(), updateNode: vi.fn(), deleteNode: vi.fn(),
  },
}));

const NOW = "2026-11-23T00:00:00Z";
type Control = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
if (!("ResizeObserver" in globalThis)) {
  (globalThis as { ResizeObserver?: typeof ResizeObserver }).ResizeObserver = class {
    observe() {} unobserve() {} disconnect() {}
  } as typeof ResizeObserver;
}

function treeNode(overrides: Partial<KbTreeNodeDto> = {}): KbTreeNodeDto {
  return {
    id: "n1", kbId: "kb1", parentId: null, slug: "root-node", title: "Root Node", summary: "Summary",
    nodeType: "entity", certified: false, status: "active", tags: [], linkedNodeIds: [], updatedAt: NOW, ...overrides,
  };
}
function detail(overrides: Partial<KbNodeDetailDto> = {}): KbNodeDetailDto {
  return {
    id: "n1", kbId: "kb1", kbName: "KB One", parentId: null, slug: "root-node", title: "Root Node", summary: "Summary",
    content: "# Root", nodeType: "entity", certified: false, tags: [], sourceRefs: [], updatedAt: NOW,
    children: [], linkedNodes: [], ...overrides,
  };
}
function tree(nodes: KbTreeNodeDto[] = [treeNode()], kb: Partial<KbTreeItemDto> = {}) {
  return {
    knowledgeBases: [{ id: "kb1", name: "KB One", type: "ontology", description: "", grantCount: 1, nodes, ...kb }],
    totalNodes: nodes.length, truncated: false,
  };
}
function row(overrides: Partial<KbNodeRowDto> = {}): KbNodeRowDto {
  return { ...treeNode(), companyId: "c1", content: "", sourceRefs: [], createdAt: NOW, ...overrides };
}

async function waitFor(assertion: () => void, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try { assertion(); return; } catch (error) {
      if (Date.now() > deadline) throw error;
      await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
    }
  }
}
function button(text: string, root: ParentNode = document.body, exact = false): HTMLButtonElement {
  const found = Array.from(root.querySelectorAll("button")).find((candidate) => {
    const label = candidate.textContent?.trim() ?? "";
    return exact ? label === text : label.includes(text);
  });
  if (!found) throw new Error(`button not found: ${text}`);
  return found;
}
function labeledControl(text: string): Control {
  const label = Array.from(document.body.querySelectorAll("label")).find((candidate) => candidate.textContent?.includes(text));
  const id = label?.getAttribute("for");
  const control = id ? document.getElementById(id) : null;
  if (!control) throw new Error(`control not found: ${text}`);
  return control as Control;
}
async function click(element: Element) {
  await act(async () => { (element as HTMLElement).click(); });
}
async function setControlValue(control: Control, value: string) {
  await act(async () => {
    const proto = control instanceof HTMLSelectElement ? HTMLSelectElement.prototype : control instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(control, value);
    control.dispatchEvent(new Event(control instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
  });
}
async function setLabeledValue(label: string, value: string) {
  await setControlValue(labeledControl(label), value);
}

const cleanups: Array<() => void> = [];
async function renderPanel() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const root = createRoot(container);
  await act(async () => {
    root.render(<QueryClientProvider client={qc}><KbTreePanel companyId="c1" /></QueryClientProvider>);
  });
  cleanups.push(() => root.unmount());
  return { container, qc };
}
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await act(async () => { cleanup(); });
  document.body.innerHTML = "";
});

async function renderLoaded(nodes = [treeNode()]) {
  vi.mocked(knowledgeBasesApi.tree).mockResolvedValue(tree(nodes));
  vi.mocked(knowledgeBasesApi.readNode).mockResolvedValue(detail());
  const rendered = await renderPanel();
  await waitFor(() => expect(rendered.container.textContent).toContain("Root Node"));
  return rendered;
}
async function selectRootNode() {
  await click(button("Root Node"));
  await waitFor(() => expect(document.body.textContent).toContain("# Root"));
}
async function openDeleteConfirmation() {
  await selectRootNode();
  await click(button("삭제", document.body, true));
  await waitFor(() => expect(document.body.textContent).toContain("하위 노드를 이 노드의 상위로 이동"));
}

describe("KbTreePanel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(knowledgeBasesApi.search).mockResolvedValue({ hits: [] });
    vi.mocked(knowledgeBasesApi.lint).mockResolvedValue({ scannedCount: 1, findings: [], staleRetireCandidateIds: [], retiredIds: [] });
    vi.mocked(knowledgeBasesApi.setCertified).mockResolvedValue({ id: "n1", certified: true });
    vi.mocked(knowledgeBasesApi.upsertNode).mockResolvedValue(row({ id: "n-new" }));
    vi.mocked(knowledgeBasesApi.updateNode).mockResolvedValue(row());
    vi.mocked(knowledgeBasesApi.deleteNode).mockResolvedValue({ deletedIds: ["n1"], reparentedCount: 0 });
  });

  it("renders KB tree, runs lint, and toggles node certification", async () => {
    await renderLoaded();

    // Click node to inspect
    await selectRootNode();

    // Click certify button
    await click(button("공인 지정"));
    await waitFor(() => expect(knowledgeBasesApi.setCertified).toHaveBeenCalledWith("c1", "n1", true));

    // Click lint button
    await click(button("KB Lint 점검"));
    await waitFor(() => expect(document.body.textContent).toContain("점검 1개 노드"));
  });

  it("selects search hits and follows linked nodes", async () => {
    const rootNode = treeNode();
    const hitNode = treeNode({ id: "n2", slug: "hit-node", title: "Hit Node" });
    vi.mocked(knowledgeBasesApi.tree).mockResolvedValue(tree([rootNode]));
    vi.mocked(knowledgeBasesApi.search).mockResolvedValue({
      hits: [{ ...hitNode, kbName: "KB One", snippet: "hit snippet", sourceRefs: [], score: 4 }],
    });
    vi.mocked(knowledgeBasesApi.readNode).mockImplementation((_companyId, nodeId) => Promise.resolve(
      nodeId === "n2"
        ? detail({ id: "n2", slug: "hit-node", title: "Hit Node", content: "# Hit", linkedNodes: [{ id: "n1", title: "Linked Root", summary: "", nodeType: "entity", certified: false }] })
        : detail(),
    ));
    await renderPanel();
    await waitFor(() => expect(document.body.textContent).toContain("KB One"));

    const searchInput = document.querySelector('input[placeholder*="KB 근거 검색"]') as HTMLInputElement;
    await setControlValue(searchInput, "hit");
    await waitFor(() => expect(document.body.textContent).toContain("hit snippet"));
    await click(button("Hit Node"));
    await waitFor(() => expect(document.body.textContent).toContain("# Hit"));

    await click(button("Linked Root"));
    await waitFor(() => expect(document.body.textContent).toContain("# Root"));
    expect(knowledgeBasesApi.readNode).toHaveBeenLastCalledWith("c1", "n1");
  });

  it("creates a KB and uses it as the active KB for root node creation", async () => {
    const createdKb = { id: "kb-new", name: "Created KB", type: "ontology", description: "", grantCount: 1, nodes: [] };
    vi.mocked(knowledgeBasesApi.tree)
      .mockResolvedValueOnce({ knowledgeBases: [], totalNodes: 0, truncated: false })
      .mockResolvedValue(tree([], createdKb));
    vi.mocked(knowledgeBasesApi.createKb).mockResolvedValue(createdKb);
    const { container } = await renderPanel();
    await waitFor(() => expect(container.textContent).toContain("등록된 지식베이스가 아직 없습니다"));

    await click(button("+ 새 KB", document.body, true));
    await waitFor(() => expect(document.body.textContent).toContain("지식베이스 만들기"));
    await setLabeledValue("이름", "Created KB");
    await click(button("KB 생성", document.body, true));
    await waitFor(() => expect(knowledgeBasesApi.createKb).toHaveBeenCalledWith("c1", {
      name: "Created KB", type: "ontology", description: null, grantAllActiveAgents: true,
    }));
    await waitFor(() => expect(container.textContent).toContain("Created KB"));

    await click(button("+ 노드", document.body, true));
    await waitFor(() => expect(document.body.textContent).toContain("KB 노드 만들기"));
    await setLabeledValue("제목", "Created Node");
    await click(button("노드 저장", document.body, true));
    await waitFor(() => expect(knowledgeBasesApi.upsertNode).toHaveBeenCalledWith("c1", "kb-new", expect.objectContaining({
      title: "Created Node", slug: "created-node", parentId: null,
    })));
  });

  it("edits the selected node through the node editor dialog", async () => {
    await renderLoaded();
    await selectRootNode();

    await click(button("편집", document.body, true));
    await waitFor(() => expect((labeledControl("제목") as HTMLInputElement).value).toBe("Root Node"));
    await setLabeledValue("제목", "Renamed Node");
    await click(button("노드 저장", document.body, true));
    await waitFor(() => expect(knowledgeBasesApi.updateNode).toHaveBeenCalledWith("c1", "n1", expect.objectContaining({
      title: "Renamed Node", slug: "root-node", parentId: null,
    })));
  });

  it.each([{ mode: "reparent" as const }, { mode: "cascade" as const }])(
    "deletes the selected node with %s children mode and clears selection",
    async ({ mode }) => {
      await renderLoaded();
      await openDeleteConfirmation();
      if (mode === "cascade") await click(labeledControl("하위 트리 전체"));

      await click(button("삭제 확인", document.body, true));
      await waitFor(() => expect(knowledgeBasesApi.deleteNode).toHaveBeenCalledWith("c1", "n1", { childrenMode: mode, force: false }));
      await waitFor(() => expect(document.body.textContent).toContain("트리 또는 검색 결과에서 노드를 선택"));
    },
  );

  it("blocks certified-node deletion until force confirmation submits force true", async () => {
    vi.mocked(knowledgeBasesApi.tree).mockResolvedValue(tree([treeNode({ certified: true })]));
    vi.mocked(knowledgeBasesApi.readNode).mockResolvedValue(detail({ certified: true }));
    await renderPanel();
    await waitFor(() => expect(document.body.textContent).toContain("Root Node"));
    await openDeleteConfirmation();

    expect(button("삭제 확인", document.body, true).disabled).toBe(true);
    await click(button("삭제 확인", document.body, true));
    expect(knowledgeBasesApi.deleteNode).not.toHaveBeenCalled();

    await click(labeledControl("공인 노드 내용 삭제"));
    await waitFor(() => expect(button("삭제 확인", document.body, true).disabled).toBe(false));
    await click(button("삭제 확인", document.body, true));
    await waitFor(() => expect(knowledgeBasesApi.deleteNode).toHaveBeenCalledWith("c1", "n1", { childrenMode: "reparent", force: true }));
  });
});
