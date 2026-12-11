// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EndpointBotStatusList, type EndpointBotSummary } from "./EndpointBotStatusList";
import { EndpointLocalTaskCard } from "./EndpointLocalTaskCard";

let host: HTMLDivElement;
let root: Root;
const mac: EndpointBotSummary = {
  deviceId: "device-mac-exact-01", botName: "작업용 Mac", os: "macOS", arch: "arm64",
  online: true, lastSeenAt: "2026-11-28T10:00:00Z", detectedClis: ["pi", "claude", "codex"],
  allowedFolders: [{ path: "/docs", mode: "ro" }, { path: "/work", mode: "rw" }],
  pendingOutboxCount: 3,
};
const windows: EndpointBotSummary = {
  deviceId: "device-windows-02", botName: "개인 PC", os: "Windows", arch: "x86_64",
  online: false, lastSeenAt: "2026-11-27T09:00:00Z", detectedClis: [], allowedFolders: [],
};
async function render(node: ReactNode) {
  await act(async () => { root.render(node); });
}
function button(name: string) {
  const el = host.querySelector<HTMLButtonElement>(`button[aria-label="${name} 연결 해제"]`);
  expect(el).not.toBeNull();
  return el!;
}
function setInputValue(input: HTMLInputElement | HTMLSelectElement, value: string) {
  const proto = input instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  if (originalClipboard) {
    Object.defineProperty(navigator, "clipboard", originalClipboard);
  } else {
    Reflect.deleteProperty(navigator, "clipboard");
  }
});

describe("EndpointBotStatusList", () => {
  it("renders a clean empty state", async () => {
    await render(<EndpointBotStatusList endpoints={[]} onRevoke={vi.fn()} />);
    expect(host.textContent).toContain("연결된 개인 단말 봇이 아직 없습니다");
    expect(host.querySelector("button, li")).toBeNull();
    expect(host.textContent).not.toMatch(/paperclip/i);
  });

  it("shows each bot's connection, platform, CLIs, folder permissions and pending count", async () => {
    await render(<EndpointBotStatusList endpoints={[mac, windows]} />);
    const list = host.querySelector('ul[aria-label="개인 단말 봇"]')!;
    expect(list.children).toHaveLength(2);
    const [online, offline] = Array.from(list.children);
    expect(online.querySelector('[role="status"]')?.textContent).toBe("온라인");
    expect(offline.querySelector('[role="status"]')?.textContent).toBe("오프라인");
    expect(online.textContent).toContain("작업용 Mac");
    expect(online.textContent).toContain("macOS / arm64");
    expect(offline.textContent).toContain("Windows / x86_64");
    expect(Array.from(online.querySelectorAll('ul[aria-label="감지된 CLI"] li'))
      .map((el) => el.textContent)).toEqual(["pi", "claude", "codex"]);
    expect(Array.from(online.querySelectorAll('ul[aria-label="허용된 폴더"] li'))
      .map((el) => el.textContent)).toEqual(["/docs읽기 전용", "/work읽기·쓰기"]);
    expect(online.textContent).toContain("전송 대기 3건");
    expect(offline.textContent).not.toContain("전송 대기");
    expect(online.querySelector("time")?.getAttribute("datetime")).toBe(mac.lastSeenAt);
    expect(host.querySelector("button")).toBeNull();
    expect(host.textContent).not.toMatch(/paperclip/i);
  });

  it.each([0, -1, undefined])("hides a non-positive or absent outbox count (%s)", async (count) => {
    await render(<EndpointBotStatusList endpoints={[{ ...mac, pendingOutboxCount: count }]} />);
    expect(host.textContent).not.toContain("전송 대기");
  });

  it("revokes the exact device and disables only the bot being revoked", async () => {
    const onRevoke = vi.fn();
    await render(<EndpointBotStatusList endpoints={[mac, windows]} onRevoke={onRevoke} />);
    expect(button(mac.botName).textContent).toBe("연결 해제");
    await act(async () => { button(mac.botName).click(); });
    expect(onRevoke.mock.calls).toEqual([[mac.deviceId]]);

    await render(<EndpointBotStatusList endpoints={[mac, windows]} onRevoke={onRevoke}
      revokingId={mac.deviceId} />);
    expect(button(mac.botName).disabled).toBe(true);
    expect(button(windows.botName).disabled).toBe(false);
    await act(async () => { button(mac.botName).click(); button(windows.botName).click(); });
    expect(onRevoke.mock.calls).toEqual([[mac.deviceId], [windows.deviceId]]);

    await render(<EndpointBotStatusList endpoints={[mac]} onRevoke={onRevoke} revokingId={null} />);
    expect(button(mac.botName).disabled).toBe(false);
  });

  it("supports an asynchronous revoke callback", async () => {
    const onRevoke = vi.fn(async (_deviceId: string) => {});
    await render(<EndpointBotStatusList endpoints={[mac]} onRevoke={onRevoke} />);
    await act(async () => { button(mac.botName).click(); });
    expect(onRevoke.mock.calls).toEqual([[mac.deviceId]]);
  });

  it("filters endpoints with 전체/온라인/오프라인 chips and shows empty state when none match", async () => {
    await render(<EndpointBotStatusList endpoints={[mac, windows]} onRevoke={vi.fn()} />);
    const chips = () => Array.from(host.querySelectorAll<HTMLButtonElement>('div[aria-label="단말 상태 필터"] button'));
    expect(chips().map((chip) => chip.textContent)).toEqual(["전체2", "온라인1", "오프라인1"]);
    expect(chips()[0].getAttribute("aria-pressed")).toBe("true");

    await act(async () => { chips()[1].click(); });
    expect(chips()[1].getAttribute("aria-pressed")).toBe("true");
    expect(host.querySelectorAll('ul[aria-label="개인 단말 봇"] > li')).toHaveLength(1);
    expect(host.textContent).toContain("작업용 Mac");
    expect(host.textContent).not.toContain("개인 PC");

    await act(async () => { chips()[2].click(); });
    expect(chips()[2].getAttribute("aria-pressed")).toBe("true");
    expect(host.querySelectorAll('ul[aria-label="개인 단말 봇"] > li')).toHaveLength(1);
    expect(host.textContent).toContain("개인 PC");
    expect(host.textContent).not.toContain("작업용 Mac");

    await render(<EndpointBotStatusList endpoints={[mac]} onRevoke={vi.fn()} />);
    expect(host.textContent).toContain("선택한 상태의 단말 봇이 없습니다");
  });

  it("shows a visible role=alert error when endpoint-doctor clipboard copy fails and clears on retry", async () => {
    const writeText = vi.fn()
      .mockRejectedValueOnce(new Error("permission denied"))
      .mockResolvedValueOnce(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });

    await render(<EndpointBotStatusList endpoints={[mac]} onRevoke={vi.fn()} />);
    await act(async () => { host.querySelector<HTMLButtonElement>(`button[aria-label="${mac.botName} 연결 점검"]`)!.click(); });
    const copyBtn = host.querySelector<HTMLButtonElement>(`button[aria-label="${mac.botName} 진단 명령 복사"]`)!;
    await act(async () => { copyBtn.click(); });
    expect(writeText).toHaveBeenCalledWith("paperwork-bot endpoint-doctor");
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("클립보드 복사에 실패했습니다");
    expect(copyBtn.textContent).toBe("진단 복사");

    await act(async () => { copyBtn.click(); });
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(copyBtn.textContent).toBe("복사됨");
  });

  it("hides the endpoint-doctor strip on healthy online devices until 연결 점검 is clicked, but always shows it when offline", async () => {
    await render(<EndpointBotStatusList endpoints={[mac, windows]} onRevoke={vi.fn()} />);
    const [online, offline] = Array.from(host.querySelectorAll('ul[aria-label="개인 단말 봇"] > li'));
    expect(online.textContent).not.toContain("paperwork-bot endpoint-doctor");
    expect(offline.textContent).toContain("paperwork-bot endpoint-doctor");
    expect(offline.querySelector(`button[aria-label="${windows.botName} 연결 점검"]`)).toBeNull();
    const check = online.querySelector<HTMLButtonElement>(`button[aria-label="${mac.botName} 연결 점검"]`)!;
    await act(async () => { check.click(); });
    expect(online.textContent).toContain("paperwork-bot endpoint-doctor");
    await act(async () => { check.click(); });
    expect(online.textContent).not.toContain("paperwork-bot endpoint-doctor");
  });

  it("shows a 작업 실행 button only on online rows and targets the local task card", async () => {
    const onSelectForTask = vi.fn();
    const heard = vi.fn();
    window.addEventListener("paperwork:endpoint-task-target", heard);
    await render(<EndpointBotStatusList endpoints={[mac, windows]} onRevoke={vi.fn()} onSelectForTask={onSelectForTask} />);
    expect(host.querySelector(`button[aria-label="${windows.botName} 작업 실행"]`)).toBeNull();
    await act(async () => { host.querySelector<HTMLButtonElement>(`button[aria-label="${mac.botName} 작업 실행"]`)!.click(); });
    window.removeEventListener("paperwork:endpoint-task-target", heard);
    expect(onSelectForTask).toHaveBeenCalledWith(mac.deviceId);
    expect((heard.mock.calls[0][0] as CustomEvent).detail).toMatchObject({ deviceId: mac.deviceId, allowedFolders: mac.allowedFolders });
  });

  it("renders compact ledger rows with folder count and a Korean wake webhook button", async () => {
    await render(<EndpointBotStatusList endpoints={[mac]} companyId="company-1" onRevoke={vi.fn()} />);
    const row = host.querySelector('ul[aria-label="개인 단말 봇"] > li')!;
    expect(row.textContent).toContain("폴더 2개");
    expect(row.textContent).toContain("깨우기 웹훅");
    expect(row.textContent).not.toContain("Wake Webhook");
    expect(row.querySelector('ul[aria-label="허용된 폴더"]')).toBeNull();
    await act(async () => { row.querySelector<HTMLButtonElement>(`button[aria-label="${mac.botName} 상세 보기"]`)!.click(); });
    expect(row.querySelector('ul[aria-label="허용된 폴더"]')).not.toBeNull();
  });

  it("dedupes Windows drive folder paths case-insensitively in the folder editor", async () => {
    const winWithGrant: EndpointBotSummary = { ...windows, allowedFolders: [{ path: "C:\\Foo", mode: "ro" }] };
    await render(<EndpointBotStatusList endpoints={[winWithGrant]} onUpdateFolders={vi.fn()} />);
    await act(async () => {
      host.querySelector<HTMLButtonElement>(`button[aria-label="${windows.botName} 폴더 편집"]`)!.click();
    });
    const input = host.querySelector<HTMLInputElement>('input[aria-label="추가할 폴더 절대 경로"]')!;
    const addBtn = host.querySelector<HTMLButtonElement>('button[aria-label="폴더 추가"]')!;
    await act(async () => { setInputValue(input, "c:\\foo"); });
    await act(async () => { addBtn.click(); });
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("이미 추가된 폴더입니다.");
  });

  it("blocks form submit (Enter key) on EndpointLocalTaskCard when an offline endpoint is selected", async () => {
    const onDispatch = vi.fn();
    await render(
      <EndpointLocalTaskCard
        endpoints={[
          { deviceId: mac.deviceId, botName: mac.botName, online: true },
          { deviceId: windows.deviceId, botName: windows.botName, online: false },
        ]}
        onDispatch={onDispatch}
      />,
    );
    await act(async () => {
      setInputValue(host.querySelector<HTMLInputElement>('input[aria-label="대상 경로"]')!, "~/Projects");
      setInputValue(host.querySelector<HTMLSelectElement>('select[aria-label="작업을 보낼 봇"]')!, windows.deviceId);
    });
    await act(async () => {
      host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(onDispatch).not.toHaveBeenCalled();
  });
});
