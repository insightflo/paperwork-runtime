/** @vitest-environment jsdom */
// [purpose] EndpointLocalTaskCard: 온라인 봇이 없으면 제출이 막히고 안내가 보이며, `..` 경로는
//   클라이언트에서 차단되고, list_dir 접수는 deviceId/targetPath를 그대로 전달해 taskId를 표시하며,
//   shell_exec는 명령이 필수이고 입력한 명령이 전달되며, 접수 실패 시 오류 배너가 보이는 것을 검증한다.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EndpointLocalTaskCard, type EndpointLocalTaskTarget } from "./EndpointLocalTaskCard";
import { EndpointFolderGrantsEditor } from "./EndpointFolderGrantsEditor";
import { EndpointAuditFeed, type EndpointAuditItem } from "./EndpointAuditFeed";
import { EndpointMobileConnectPanel } from "./EndpointMobileConnectPanel";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function endpoint(overrides: Partial<EndpointLocalTaskTarget> = {}): EndpointLocalTaskTarget {
  return { deviceId: "dev-1", botName: "내 노트북", online: true, ...overrides };
}

let host: HTMLDivElement | null = null;
let root: Root | null = null;

async function mount(node: ReactNode) {
  host = document.createElement("div");
  document.body.appendChild(host);
  await act(async () => {
    root = createRoot(host!);
    root.render(node);
  });
}

afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  host?.remove();
  host = null;
  root = null;
});

function control(selectors: string): HTMLInputElement | HTMLSelectElement {
  const found = host!.querySelector<HTMLInputElement | HTMLSelectElement>(selectors);
  if (!found) throw new Error(`control not found: ${selectors}`);
  return found;
}

async function setValue(selectors: string, value: string) {
  const element = control(selectors);
  // React value tracker 우회: 프로토타입의 native setter로 값을 넣어야 onChange가 반응한다.
  const proto = element instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")!.set!;
  await act(async () => {
    setter.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

async function submitForm() {
  await act(async () => {
    const form = host!.querySelector("form");
    if (!form) throw new Error("form not found");
    form.requestSubmit();
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe("EndpointLocalTaskCard", () => {
  it("온라인 봇이 없으면 제출을 막고 안내 문구를 보여준다", async () => {
    await mount(<EndpointLocalTaskCard endpoints={[endpoint({ online: false })]} onDispatch={vi.fn()} />);
    const button = host!.querySelector<HTMLButtonElement>("button[type='submit']");
    expect(button?.disabled).toBe(true);
    expect(host!.textContent).toContain("온라인 상태인 개인 단말 봇이 없습니다");
  });

  it("`..` 경로는 onDispatch를 호출하지 않고 검증 오류를 보여준다", async () => {
    const onDispatch = vi.fn();
    await mount(<EndpointLocalTaskCard endpoints={[endpoint()]} onDispatch={onDispatch} />);
    await setValue("input[aria-label='대상 경로']", "../secret/keys.txt");
    await submitForm();
    expect(onDispatch).not.toHaveBeenCalled();
    expect(host!.textContent).toContain("허용되지 않습니다");
  });

  it("list_dir 작업에 deviceId와 targetPath를 전달하고 taskId를 표시한다", async () => {
    const onDispatch = vi.fn().mockResolvedValue({ taskId: "task-42" });
    await mount(
      <EndpointLocalTaskCard
        endpoints={[
          endpoint({ deviceId: "dev-9", botName: "회사 맥" }),
          endpoint({ deviceId: "dev-off", botName: "절전 맥", online: false }),
        ]}
        onDispatch={onDispatch}
      />,
    );
    await setValue("input[aria-label='대상 경로']", "~/Projects/paperclip");
    await submitForm();
    expect(onDispatch).toHaveBeenCalledTimes(1);
    expect(onDispatch).toHaveBeenCalledWith("dev-9", {
      kind: "list_dir",
      targetPath: "~/Projects/paperclip",
    });
    expect(host!.textContent).toContain("task-42");
  });

  it("shell_exec는 명령이 필수이고 입력한 명령을 onDispatch에 전달한다", async () => {
    const onDispatch = vi.fn().mockResolvedValue(undefined);
    await mount(<EndpointLocalTaskCard endpoints={[endpoint()]} onDispatch={onDispatch} />);
    await setValue("select[aria-label='로컬 작업 종류']", "shell_exec");
    await setValue("input[aria-label='대상 경로']", "~/Projects");
    await submitForm();
    expect(onDispatch).not.toHaveBeenCalled();
    expect(host!.textContent).toContain("실행할 명령을 입력하세요");
    await setValue("input[aria-label='실행할 명령']", "git status --short");
    await submitForm();
    expect(onDispatch).toHaveBeenCalledTimes(1);
    expect(onDispatch).toHaveBeenCalledWith("dev-1", {
      kind: "shell_exec",
      targetPath: "~/Projects",
      command: "git status --short",
    });
  });

  it("onDispatch가 실패하면 오류 배너를 보여준다", async () => {
    const onDispatch = vi.fn().mockRejectedValue(new Error("봇에 도달할 수 없습니다"));
    await mount(<EndpointLocalTaskCard endpoints={[endpoint()]} onDispatch={onDispatch} />);
    await setValue("input[aria-label='대상 경로']", "~/Projects");
    await submitForm();
    expect(host!.textContent).toContain("작업 접수에 실패했습니다");
    expect(host!.textContent).toContain("봇에 도달할 수 없습니다");
  });

  it("빠른 프리셋 칩이 입력값을 채우고 오프라인 단말 선택 시 전송을 차단한다", async () => {
    const onDispatch = vi.fn().mockResolvedValue({ taskId: "task-preset" });
    await mount(
      <EndpointLocalTaskCard
        endpoints={[endpoint({ deviceId: "dev-on", botName: "온라인 맥" }), endpoint({ deviceId: "dev-off", botName: "절전 맥", online: false })]}
        onDispatch={onDispatch}
      />,
    );
    const statusChip = [...host!.querySelectorAll("button")].find((b) => b.textContent === "상태 확인")!;
    await act(async () => { statusChip.click(); });
    expect((control("select[aria-label='로컬 작업 종류']") as HTMLSelectElement).value).toBe("shell_exec");
    expect((control("input[aria-label='대상 경로']") as HTMLInputElement).value).toBe("~/Projects");
    expect((control("input[aria-label='실행할 명령']") as HTMLInputElement).value).toBe("git status --short");

    const readmeChip = [...host!.querySelectorAll("button")].find((b) => b.textContent === "README 요약")!;
    await act(async () => { readmeChip.click(); });
    expect((control("input[aria-label='대상 경로']") as HTMLInputElement).value).toBe("~/Projects/README.md");

    await setValue("select[aria-label='작업을 보낼 봇']", "dev-off");
    expect(host!.querySelector<HTMLButtonElement>("button[type='submit']")?.disabled).toBe(true);
    expect(host!.textContent).toContain("단말이 오프라인 상태라 작업을 보낼 수 없습니다");
  });
});

describe("R04 endpoint controls (folder grants, audit filters, mobile panel)", () => {
  it("중복 폴더 추가를 차단하고 읽기·쓰기 권한 주의 배지와 경고를 표시한다", async () => {
    await mount(
      <EndpointFolderGrantsEditor botName="my-mac" initialFolders={[{ path: "/Users/me/Work", mode: "ro" }]} onSave={vi.fn()} onCancel={vi.fn()} />,
    );
    expect(host!.textContent).toContain("읽기 전용");
    await setValue("input[aria-label='추가할 폴더 절대 경로']", "/Users/me/Work/");
    const addBtn = host!.querySelector<HTMLButtonElement>('button[aria-label="폴더 추가"]')!;
    await act(async () => { addBtn.click(); });
    expect(host!.textContent).toContain("이미 추가된 폴더입니다.");
    await setValue("select[aria-label='/Users/me/Work 권한']", "rw");
    expect(host!.textContent).toContain("읽기·쓰기 주의");
    expect(host!.textContent).toContain("로컬 파일이 수정·삭제될 수 있습니다");
  });

  it("감사 피드의 결과 필터와 검색 입력이 목록과 건수를 갱신한다", async () => {
    const items: EndpointAuditItem[] = [
      { id: "a1", botName: "mac-a", kind: "read_file", targetPath: "/Users/me/README.md", outcome: "completed", summary: "README 읽음", createdAt: "2026-11-28T03:04:05Z" },
      { id: "a2", botName: "win-b", kind: "shell_exec", targetPath: "/Users/me/secret", outcome: "denied", summary: "경로 거부", createdAt: "2026-11-28T04:04:05Z" },
    ];
    await mount(<EndpointAuditFeed items={items} />);
    expect(host!.textContent).toContain("2/2건");
    const deniedBtn = [...host!.querySelectorAll("button")].find((b) => b.textContent === "거부")!;
    await act(async () => { deniedBtn.click(); });
    expect(deniedBtn.getAttribute("aria-pressed")).toBe("true");
    expect(host!.querySelectorAll('[role="listitem"]')).toHaveLength(1);
    expect(host!.textContent).toContain("1/2건");
    await setValue("input[aria-label='감사 기록 검색']", "없는키워드");
    expect(host!.textContent).toContain("조건에 맞는 로컬 작업 기록이 없습니다");
  });

  it("모바일 컨트롤러 패널이 빠른 이동 링크와 QR 준비 체크리스트를 표시한다", async () => {
    await mount(<EndpointMobileConnectPanel origin="https://app.example.invalid" />);
    expect(host!.querySelector('a[href="/approvals"]')?.textContent).toBe("오너 승인함");
    expect(host!.querySelector('a[href="/missions"]')?.textContent).toBe("미션 현황");
    expect(host!.querySelector('ul[aria-label="QR 연결 준비 체크리스트"]')?.textContent).toContain("HTTPS 준비됨");
  });
});
