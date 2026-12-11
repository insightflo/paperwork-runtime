// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { endpointBotsApi } from "../api/endpointBots";
import { EndpointLocalTaskCard, type EndpointLocalTaskInput } from "./EndpointLocalTaskCard";
import { EndpointMobileConnectPanel } from "./EndpointMobileConnectPanel";

let host: HTMLDivElement;
let root: Root;
const mac = {
  deviceId: "dev-mac", botName: "작업용 Mac", online: true,
  allowedFolders: [{ path: "/Users/me/docs", mode: "ro" as const }, { path: "/Users/me/work", mode: "rw" as const }],
};
const originalNotification = Object.getOwnPropertyDescriptor(globalThis, "Notification");
const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");

async function render(node: ReactNode) { await act(async () => { root.render(node); }); }
const buttons = () => Array.from(host.querySelectorAll<HTMLButtonElement>("button"));
const byText = (text: string) => buttons().find((b) => b.textContent === text);
async function setValue(el: HTMLInputElement | HTMLSelectElement, value: string) {
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
}
async function submit() {
  await act(async () => { host.querySelector("form")!.requestSubmit(); });
  await act(async () => { await Promise.resolve(); });
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await act(async () => root.unmount());
  host.remove();
  if (originalNotification) Object.defineProperty(globalThis, "Notification", originalNotification);
  else Reflect.deleteProperty(globalThis, "Notification");
  if (originalClipboard) Object.defineProperty(navigator, "clipboard", originalClipboard);
  else Reflect.deleteProperty(navigator, "clipboard");
});

describe("EndpointLocalTaskCard", () => {
  it("uses human presets for task kinds while keeping API kind values unchanged", async () => {
    const onDispatch = vi.fn().mockResolvedValue({ taskId: "t-1" });
    await render(<EndpointLocalTaskCard endpoints={[mac]} onDispatch={onDispatch} />);
    const select = host.querySelector<HTMLSelectElement>('select[aria-label="로컬 작업 종류"]')!;
    expect(Array.from(select.options).map((o) => [o.value, o.textContent])).toEqual([
      ["list_dir", "폴더 살펴보기"], ["read_file", "파일 읽기"], ["shell_exec", "명령 실행"],
    ]);
    await setValue(host.querySelector<HTMLInputElement>('input[aria-label="대상 경로"]')!, "/Users/me/docs");
    await submit();
    expect(onDispatch).toHaveBeenCalledWith("dev-mac", { kind: "list_dir", targetPath: "/Users/me/docs" } satisfies EndpointLocalTaskInput);
  });

  it("fills the target path from allowedFolders chips so granted paths need no typing", async () => {
    await render(<EndpointLocalTaskCard endpoints={[mac]} onDispatch={vi.fn()} />);
    const chip = host.querySelector<HTMLButtonElement>('button[aria-label="허용 폴더 /Users/me/work 선택"]')!;
    expect(chip.textContent).toContain("읽기·쓰기");
    await act(async () => { chip.click(); });
    expect(host.querySelector<HTMLInputElement>('input[aria-label="대상 경로"]')!.value).toBe("/Users/me/work");
    expect(chip.getAttribute("aria-pressed")).toBe("true");
  });

  it("shows a live feed with result preview, copy button, and keeps only the last 5 runs", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    let n = 0;
    const onDispatch = vi.fn(async () => ({ taskId: `task-${++n}`, status: "completed" as const, output: `결과 ${n}` }));
    await render(<EndpointLocalTaskCard endpoints={[mac]} onDispatch={onDispatch} />);
    expect(host.textContent).toContain("아직 실행한 로컬 작업 기록이 없습니다.");
    await setValue(host.querySelector<HTMLInputElement>('input[aria-label="대상 경로"]')!, "/Users/me/docs");
    for (let i = 0; i < 6; i += 1) await submit();
    const rows = host.querySelectorAll('div[aria-label="실시간 실행 피드"] li');
    expect(rows).toHaveLength(5);
    expect(rows[0].textContent).toContain("완료");
    expect(rows[0].textContent).toContain("task-6");
    expect(host.querySelector('pre[aria-label="실행 결과 미리보기"]')?.textContent).toBe("결과 6");
    expect(host.textContent).not.toContain("task-1 ");
    await act(async () => { byText("결과 복사")!.click(); });
    expect(writeText).toHaveBeenCalledWith("결과 6");
    expect(byText("복사됨")).toBeDefined();
    await act(async () => { rows[1].querySelector("button")!.click(); });
    expect(host.querySelector('div[aria-label="실시간 실행 피드"]')!.textContent).toContain("결과 5");
  });

  it("polls the existing audit API until a queued task completes and allows dismissing tracking", async () => {
    vi.useFakeTimers();
    const audit = vi.spyOn(endpointBotsApi, "listAudit").mockResolvedValue({
      items: [{ id: "a1", companyId: "c1", deviceId: "dev-mac", botName: "작업용 Mac", taskId: "task-q", kind: "list_dir", targetPath: "/Users/me/docs", outcome: "completed", summary: "파일 3개", createdAtMs: 1 }],
      stats: { total: 1, enqueued: 0, completed: 1, failed: 0, denied: 0 },
    });
    const onDispatch = vi.fn().mockResolvedValue({ taskId: "task-q", companyId: "c1", status: "pending" });
    await render(<EndpointLocalTaskCard endpoints={[mac]} onDispatch={onDispatch} />);
    await setValue(host.querySelector<HTMLInputElement>('input[aria-label="대상 경로"]')!, "/Users/me/docs");
    await submit();
    expect(host.textContent).toContain("대기 중");
    expect(byText("취소")).toBeDefined();
    await act(async () => { await vi.advanceTimersByTimeAsync(3100); });
    expect(audit).toHaveBeenCalledWith("c1", { deviceId: "dev-mac", limit: 20 });
    expect(host.textContent).toContain("완료");
    expect(host.querySelector('pre[aria-label="실행 결과 미리보기"]')?.textContent).toBe("파일 3개");
    expect(byText("취소")).toBeUndefined();
  });
});

describe("EndpointMobileConnectPanel", () => {
  it("uses router <Link> inside a router, falls back to <a> outside, and keeps 44px touch targets", async () => {
    await render(<MemoryRouter><EndpointMobileConnectPanel origin="https://app.example.invalid" /></MemoryRouter>);
    const approvals = host.querySelector<HTMLAnchorElement>('nav[aria-label="모바일 빠른 이동"] a[href="/approvals"]')!;
    expect(approvals.textContent).toBe("오너 승인함");
    expect(approvals.className).toContain("min-h-11");
    expect(host.querySelector<HTMLButtonElement>('button[aria-label="서버 주소 복사"]')!.className).toContain("min-h-11");
    expect(host.querySelector('ol[aria-label="모바일 원격 연결 2단계"]')!.children).toHaveLength(2);
    await render(<EndpointMobileConnectPanel origin="https://app.example.invalid" />);
    expect(host.querySelector('a[href="/missions"]')?.textContent).toBe("미션 현황");
  });

  it("shows Korean push status for granted, default (with enable cue), and unsupported browsers", async () => {
    const stub = (permission: string, request = vi.fn().mockResolvedValue("granted")) =>
      Object.defineProperty(globalThis, "Notification", { configurable: true, value: Object.assign(vi.fn(), { permission, requestPermission: request }) });
    const status = () => host.querySelector('div[aria-label="모바일 푸시 알림 상태"]')!.textContent ?? "";
    stub("granted");
    await render(<MemoryRouter><EndpointMobileConnectPanel origin="https://app.example.invalid" /></MemoryRouter>);
    expect(status()).toContain("모바일 푸시 알림 켜짐");
    expect(byText("테스트 알림")?.className).toContain("min-h-11");

    const request = vi.fn().mockResolvedValue("granted");
    stub("default", request);
    await render(<MemoryRouter key="d"><EndpointMobileConnectPanel origin="https://app.example.invalid" /></MemoryRouter>);
    expect(status()).toContain("알림 권한 필요");
    await act(async () => { byText("알림 켜기")!.click(); });
    expect(request).toHaveBeenCalledTimes(1);
    expect(status()).toContain("모바일 푸시 알림 켜짐");

    Reflect.deleteProperty(globalThis, "Notification");
    await render(<MemoryRouter key="u"><EndpointMobileConnectPanel origin="https://app.example.invalid" /></MemoryRouter>);
    expect(status()).toContain("푸시 알림 미지원");
  });
});
