/** @vitest-environment jsdom */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { PersonalEndpoints } from "./PersonalEndpoints";
import { endpointBotsApi, type EndpointAuditEventRecord, type EndpointBotRecord } from "../api/endpointBots";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
vi.mock("../context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: "company-1" }) }));

let listMock: MockInstance<typeof endpointBotsApi.list>;
let auditMock: MockInstance<typeof endpointBotsApi.listAudit>;
let codeMock: MockInstance<typeof endpointBotsApi.issuePairingCode>;
let enqueueMock: MockInstance<typeof endpointBotsApi.enqueueTask>;
let revokeMock: MockInstance<typeof endpointBotsApi.revoke>;
let updateFoldersMock: MockInstance<typeof endpointBotsApi.updateFolders>;

beforeEach(() => {
  listMock = vi.spyOn(endpointBotsApi, "list");
  auditMock = vi.spyOn(endpointBotsApi, "listAudit").mockResolvedValue(auditResponse([]));
  codeMock = vi.spyOn(endpointBotsApi, "issuePairingCode");
  enqueueMock = vi.spyOn(endpointBotsApi, "enqueueTask");
  revokeMock = vi.spyOn(endpointBotsApi, "revoke");
  updateFoldersMock = vi.spyOn(endpointBotsApi, "updateFolders");
});

const LAST_SEEN_AT = "2026-01-01T09:00:00.000Z";
const RECORDS: EndpointBotRecord[] = [{
  companyId: "company-1", deviceId: "dev-1", botName: "my-mac", os: "macOS", arch: "arm64",
  detectedClis: ["claude", { id: "codex", binary: "codex", path: null, available: true }],
  allowedFolders: [{ path: "/Users/me/Projects", mode: "ro" }],
  lastSeenAt: LAST_SEEN_AT, pendingOutboxCount: 2, online: true,
}];
const AUDIT_EVENT: EndpointAuditEventRecord = {
  id: "audit-1", companyId: "company-1", deviceId: "dev-1", botName: "my-mac", taskId: "task-1",
  kind: "list_dir", targetPath: "~/Projects/paperclip", outcome: "denied", summary: "폴더 정책으로 차단됨",
  createdAtMs: Date.parse("2026-01-01T09:15:00.000Z"),
};

function auditResponse(items: EndpointAuditEventRecord[]) {
  return {
    items,
    stats: {
      total: items.length,
      enqueued: items.filter((item) => item.outcome === "enqueued").length,
      completed: items.filter((item) => item.outcome === "completed").length,
      failed: items.filter((item) => item.outcome === "failed").length,
      denied: items.filter((item) => item.outcome === "denied").length,
    },
  };
}

let root: Root | null = null;
const container = document.createElement("div");

async function renderPage(props?: { embedded?: boolean }) {
  if (!root) {
    document.body.appendChild(container);
    root = createRoot(container);
  }
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root!.render(<QueryClientProvider client={client}><PersonalEndpoints {...props} /></QueryClientProvider>);
  });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

async function click(el: Element | null | undefined) {
  expect(el, "click target exists").toBeTruthy();
  await act(async () => { el!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

async function setInput(el: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const buttonByText = (text: string) =>
  [...container.querySelectorAll("button")].find((button) => button.textContent?.includes(text));

afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = null;
  container.remove();
  vi.restoreAllMocks();
});

describe("PersonalEndpoints", () => {
  it("renders a single 3-step pairing card with no duplicate form and no native leak", async () => {
    listMock.mockResolvedValue([]);
    await renderPage();
    expect(container.querySelectorAll('[data-testid="endpoint-pairing-card"]')).toHaveLength(1);
    expect(container.querySelector('section[aria-label="페어링 코드 발급"]')).toBeNull();
    expect(container.querySelector('input[aria-label="페어링 봇 이름"]')).toBeNull();
    expect(container.textContent).toContain("개인 기기 연결");
    expect(container.textContent).not.toContain("(Rust 네이티브)");
    expect(container.textContent).toContain("1. 앱 설치");
    expect(container.textContent).toContain("2. 코드 발급");
    expect(container.textContent).toContain("3. 연결 확인");
    const details = container.querySelector<HTMLDetailsElement>('[data-testid="endpoint-pairing-card"] details');
    expect(details).toBeTruthy();
    expect(details?.open).toBe(false);
    expect(details?.textContent).toContain("터미널로 직접 설치");
    expect(container.querySelector(".cockpit-strip")).toBeTruthy();
  });

  it("hides duplicate inner cockpit-strip when embedded", async () => {
    listMock.mockResolvedValue(RECORDS);
    await renderPage({ embedded: true });
    expect(container.querySelector(".cockpit-strip")).toBeNull();
    expect(container.querySelector("h1")).toBeNull();
    expect(container.querySelector("h2")?.textContent).toContain("개인 단말 봇");
  });

  it("issues pairing code with ~/Projects, promotes deep link, handles drift reissue, and announces new devices", async () => {
    const expiresAtMs = Date.now() + 600_000;
    listMock.mockResolvedValueOnce([]).mockResolvedValueOnce(RECORDS);
    codeMock
      .mockResolvedValueOnce({ code: "482913", expiresAtMs })
      .mockResolvedValueOnce({ code: "774129", expiresAtMs: expiresAtMs + 60_000 });
    await renderPage();

    const nameInput = container.querySelector<HTMLInputElement>('input[aria-label="단말 이름"]')!;
    const folderInput = container.querySelector<HTMLInputElement>('input[aria-label="허용 작업 폴더"]')!;
    expect(folderInput.value).toBe("~/Projects");

    await setInput(folderInput, "~/Projects/../secret");
    expect(container.textContent).toContain("상위 폴더 이동(..)");
    expect(buttonByText("페어링 코드 발급")?.hasAttribute("disabled")).toBe(true);

    await setInput(nameInput, "studio-book");
    await setInput(folderInput, "~/Projects");
    await click(buttonByText("페어링 코드 발급"));
    expect(codeMock).toHaveBeenCalledWith("company-1", {
      botName: "studio-book",
      requestedFolders: [{ path: "~/Projects", mode: "ro" }],
    });
    const anchor = container.querySelector("[data-pairing-code]")!;
    expect(anchor.getAttribute("data-pairing-code")).toBe("482913");
    expect(anchor.querySelector("[data-pairing-code-pill]")?.textContent).toBe("482913");
    expect(anchor.querySelector('button[aria-label="페어링 코드 복사"]')).toBeTruthy();
    expect(anchor.querySelector('[role="progressbar"]')).toBeTruthy();
    expect(anchor.querySelector("time")?.getAttribute("datetime")).toBe(new Date(expiresAtMs).toISOString());
    expect(container.querySelector('a[data-desktop-deep-link]')?.getAttribute("href")).toContain("paperwork-bot://pair?");
    expect(container.textContent).toContain("새 기기 연결 대기 중…");

    await setInput(nameInput, "studio-book-2");
    expect(container.textContent).toContain("입력값이 바뀌어 기존 코드와 다릅니다");
    await click(buttonByText("새 코드로 다시 발급"));
    expect(codeMock).toHaveBeenCalledTimes(2);
    expect(container.querySelector("[data-pairing-code-pill]")?.textContent).toBe("774129");

    await click(buttonByText("새로고침"));
    expect(container.querySelector('[data-testid="new-device-connected-banner"]')?.textContent).toContain("새 기기가 연결되었습니다");
    expect(container.querySelector('[data-testid="new-device-connected-banner"]')?.textContent).toContain("my-mac");
  });

  it("renders loaded endpoint bots, malformed lastSeenAt safely, and recent audit items", async () => {
    listMock.mockResolvedValue([RECORDS[0], { ...RECORDS[0], deviceId: "dev-bad", botName: "bad-date", lastSeenAt: "not-a-date" }]);
    auditMock.mockResolvedValue(auditResponse([AUDIT_EVENT, { ...AUDIT_EVENT, id: "audit-unknown", kind: "future_kind" }]));
    await renderPage();
    const list = container.querySelector('[aria-label="개인 단말 봇"]')!;
    expect(list.textContent).toContain("my-mac");
    expect(list.textContent).toContain("macOS / arm64");
    expect(list.textContent).toContain("전송 대기 2건");
    expect(list.textContent).toContain("마지막 연결: —");
    expect(list.textContent).not.toContain("Invalid Date");
    expect(list.querySelector("time")?.getAttribute("datetime")).toBe(LAST_SEEN_AT);
    const auditList = container.querySelector('[aria-label="최근 로컬 작업 기록"] ul')!;
    expect(auditList.querySelectorAll("li")).toHaveLength(1);
    expect(auditList.textContent).toContain("정책 차단");
  });

  it("accepts ~/Projects and rejects .. in folder editor, uses Korean mode labels, and saves", async () => {
    listMock.mockResolvedValue(RECORDS);
    updateFoldersMock
      .mockRejectedValueOnce(new Error("folder denied"))
      .mockResolvedValueOnce({ ...RECORDS[0], allowedFolders: [...RECORDS[0].allowedFolders, { path: "~/Extra", mode: "rw" }] });
    await renderPage();
    await click(container.querySelector('button[aria-label="my-mac 폴더 편집"]'));
    const input = container.querySelector<HTMLInputElement>('input[aria-label="추가할 폴더 절대 경로"]')!;
    await setInput(input, "~/../etc");
    await click(buttonByText("폴더 추가"));
    expect(container.textContent).toContain("상위 폴더 이동(..)");

    await setInput(input, "~/Extra");
    const addModeGroup = container.querySelector('[aria-label="추가할 폴더 권한"]')!;
    await click([...addModeGroup.querySelectorAll("button")].find((b) => b.textContent?.includes("읽기·쓰기 (주의)")));
    await click(buttonByText("폴더 추가"));
    expect(container.textContent).toContain("~/Extra");

    await click(container.querySelector('button[aria-label="폴더 저장"]'));
    expect(container.textContent).toContain("folder denied");
    await click(container.querySelector('button[aria-label="폴더 저장"]'));
    expect(updateFoldersMock).toHaveBeenLastCalledWith("company-1", "dev-1", [
      { path: "/Users/me/Projects", mode: "ro" },
      { path: "~/Extra", mode: "rw" },
    ]);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(listMock).toHaveBeenCalledTimes(2);
  });

  it("shows an error banner when the bot list fails to load", async () => {
    listMock.mockRejectedValueOnce(new Error("network down"));
    await renderPage();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("network down");
  });

  it("confirms revoke, dispatches local tasks, and filters offline devices", async () => {
    listMock.mockResolvedValue([RECORDS[0], { ...RECORDS[0], deviceId: "dev-2", botName: "off-win", os: "Windows", online: false }]);
    revokeMock.mockResolvedValue({ revoked: true, deviceId: "dev-1" });
    enqueueMock.mockResolvedValueOnce({
      companyId: "company-1", deviceId: "dev-1", taskId: "task-77", kind: "list_dir",
      targetPath: "~/Projects/paperclip", status: "pending", createdAtMs: Date.now(),
    });
    await renderPage();

    await click(container.querySelector('button[aria-label="my-mac 연결 해제"]'));
    expect(revokeMock).not.toHaveBeenCalled();
    await click(container.querySelector('button[aria-label="my-mac 연결 해제 확인"]'));
    expect(revokeMock).toHaveBeenCalledWith("company-1", "dev-1");

    const pathInput = container.querySelector<HTMLInputElement>('input[aria-label="대상 경로"]')!;
    await setInput(pathInput, "~/Projects/paperclip");
    const taskForm = container.querySelector<HTMLFormElement>('[aria-label="로컬 작업 접수"] form')!;
    await act(async () => { taskForm.requestSubmit(); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(container.textContent).toContain("task-77");

    await click(buttonByText("오프라인"));
    expect(container.querySelector('[aria-label="개인 단말 봇"]')?.textContent).toContain("off-win");
    expect(container.querySelector('[aria-label="개인 단말 봇"]')?.textContent).not.toContain("my-mac");
  });

  it("renders initial allowedFolders chips in EndpointLocalTaskCard before clicking 작업 실행", async () => {
    listMock.mockResolvedValue([{ ...RECORDS[0], allowedFolders: [{ path: "~/Projects", mode: "ro" }] }]);
    await renderPage();
    const taskCard = container.querySelector('[aria-label="로컬 작업 접수"]')!;
    const chip = taskCard.querySelector<HTMLButtonElement>('button[aria-label="허용 폴더 ~/Projects 선택"]');
    expect(chip).toBeTruthy();
    expect(chip?.textContent).toContain("~/Projects");
    expect(chip?.textContent).toContain("읽기 전용");
  });
});
