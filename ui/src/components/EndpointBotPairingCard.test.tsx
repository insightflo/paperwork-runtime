/** @vitest-environment jsdom */
import { act, type ReactElement } from "react";
import { execFileSync } from "node:child_process";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EndpointBotPairingCard, type EndpointBotPairingCardProps } from "./EndpointBotPairingCard";
import { EndpointMobileConnectPanel } from "./EndpointMobileConnectPanel";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const container = document.createElement("div");
let root: Root | null = null;
const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");

const FORBIDDEN = [
  "bash scripts/install-paperwork-bot.sh",
  "paperwork-bot init",
  "paperwork.example.com",
];

async function renderCard(element: ReactElement = <EndpointBotPairingCard />) {
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root!.render(element));
}
async function click(selector: string) {
  const el = container.querySelector<HTMLElement>(selector);
  expect(el, `missing element ${selector}`).toBeTruthy();
  await act(async () => { el!.click(); });
}
async function input(label: string, value: string) {
  const field = container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
    field.dispatchEvent(new Event("change", { bubbles: true }));
  });
}
const command = () => container.querySelector("[aria-label='설치 명령']")!.textContent!;
const linuxCommand = () => container.querySelector("[aria-label='Linux 설치 명령']")!.textContent!;
const assertNoForbiddenStrings = () => {
  const html = container.innerHTML;
  for (const banned of FORBIDDEN) expect(html).not.toContain(banned);
};

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  container.remove();
  if (originalClipboard) Object.defineProperty(navigator, "clipboard", originalClipboard);
  else Reflect.deleteProperty(navigator, "clipboard");
  vi.restoreAllMocks();
});

describe("EndpointBotPairingCard", () => {
  it("renders macOS, Windows, Mobile tabs and collapsible Linux CLI with zero forbidden strings", async () => {
    await renderCard();
    const origin = window.location.origin;

    expect(container.querySelector('[aria-label="기기 유형 선택"]')).toBeTruthy();
    expect(container.querySelector('button[aria-label="macOS"]')?.getAttribute("aria-pressed")).toBe("true");
    expect(command()).toBe(
      `curl -fsSL https://raw.githubusercontent.com/insightflo/paperwork-runtime/main/scripts/install-paperwork-bot.sh | sh -s -- --server ${origin} --name my-mac --folder ~/Projects`,
    );
    expect(container.querySelector('a[href$="paperwork-bot-aarch64-apple-darwin.tar.gz"]')?.getAttribute("rel")).toContain("noopener");
    expect(container.querySelector('a[href$="paperwork-bot-x86_64-apple-darwin.tar.gz"]')).toBeTruthy();
    assertNoForbiddenStrings();

    await click('button[aria-label="Windows"]');
    expect(command()).toBe(
      `$env:PAPERWORK_SERVER_URL='${origin}'; $env:PAPERWORK_BOT_NAME='my-windows'; $env:PAPERWORK_BOT_FOLDER='~/Projects'; irm https://raw.githubusercontent.com/insightflo/paperwork-runtime/main/scripts/install-paperwork-bot.ps1 | iex`,
    );
    expect(container.querySelector('a[href$="paperwork-bot-x86_64-pc-windows-msvc.zip"]')).toBeTruthy();
    expect(container.querySelector('a[href$="paperwork-bot-aarch64-pc-windows-msvc.zip"]')).toBeTruthy();
    expect(container.textContent).toContain("Windows PowerShell");
    assertNoForbiddenStrings();

    const linuxToggle = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("Linux (고급 · 서버 CLI)"))!;
    expect(linuxToggle.getAttribute("aria-expanded")).toBe("false");
    await act(async () => { linuxToggle.click(); });
    expect(linuxToggle.getAttribute("aria-expanded")).toBe("true");
    expect(container.textContent).toContain("systemd --user");
    expect(container.querySelector('a[href$="paperwork-bot-x86_64-unknown-linux-gnu.tar.gz"]')).toBeTruthy();
    expect(linuxCommand()).toContain("--name my-linux --folder ~/Projects");
    assertNoForbiddenStrings();

    await click('button[aria-label="모바일 (iOS · Android)"]');
    expect(container.textContent).toContain("모바일 컨트롤러");
    expect(container.textContent).toContain("홈 화면에 추가");
    expect(container.querySelector('svg[role="img"][aria-label="모바일 접속 QR 코드"] path')?.getAttribute("d")).toBeTruthy();
    expect(container.textContent).toContain(origin);
    assertNoForbiddenStrings();
  });

  it("safely quotes shell-sensitive bash input and neutralizes PowerShell metacharacters", async () => {
    await renderCard();
    await input("단말 이름", "dev's laptop; $env:SECRET `id`");
    await input("허용 작업 폴더", "~/Projects/My Work");
    expect(command()).toContain("--name 'dev'\\''s laptop; $env:SECRET `id`' --folder ~/'Projects/My Work'");
    const folderArgument = command().match(/--folder (.+)$/)?.[1];
    expect(folderArgument).toBe("~/'Projects/My Work'");
    const expandedFolder = execFileSync("bash", ["-c", `set -- ${folderArgument}; printf '%s' "$1"`], {
      encoding: "utf8",
      env: { ...process.env, HOME: "/tmp/paperwork home" },
    });
    expect(expandedFolder).toBe("/tmp/paperwork home/Projects/My Work");

    await click('button[aria-label="Windows"]');
    expect(command()).toContain("$env:PAPERWORK_BOT_NAME='dev''s laptop; $env:SECRET `id`'");
    expect(command()).toContain("$env:PAPERWORK_BOT_FOLDER='~/Projects/My Work'");
  });

  it("auto-injects issued pairing code and rw mode across macOS, Windows, and Linux commands", async () => {
    const onIssuePairingCode = vi.fn();
    const props: EndpointBotPairingCardProps = {
      botName: "studio-mac",
      folderPath: "/Users/me/Work",
      folderMode: "rw",
      pairingCode: "ABCD23",
      pairingExpiresAtMs: Date.now() + 300_000,
      onIssuePairingCode,
    };
    await renderCard(<EndpointBotPairingCard {...props} />);
    expect(container.querySelector("[data-pairing-code-pill]")?.textContent).toBe("ABCD23");
    expect(container.querySelector("[data-pairing-code]")).toBeNull();
    expect(command()).toContain("--name studio-mac --folder /Users/me/Work:rw --code ABCD23");

    const reissueBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("새 코드 발급"))!;
    await act(async () => { reissueBtn.click(); });
    expect(onIssuePairingCode).toHaveBeenCalledTimes(1);

    await click('button[aria-label="Windows"]');
    expect(command()).toContain("$env:PAPERWORK_BOT_FOLDER='/Users/me/Work:rw'; $env:PAPERWORK_PAIR_CODE='ABCD23'");

    const linuxToggle = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("Linux (고급 · 서버 CLI)"))!;
    await act(async () => { linuxToggle.click(); });
    expect(linuxCommand()).toContain("--name studio-mac --folder /Users/me/Work:rw --code ABCD23");
  });

  it("falls back to OS name and folder defaults when uncontrolled fields are empty", async () => {
    await renderCard();
    await input("단말 이름", "custom");
    await input("단말 이름", "   ");
    await input("허용 작업 폴더", "");
    expect(command()).toContain("--name my-mac --folder ~/Projects");
    const linuxToggle = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("Linux (고급 · 서버 CLI)"))!;
    await act(async () => { linuxToggle.click(); });
    expect(linuxCommand()).toContain("--name my-linux --folder ~/Projects");
  });

  it("copies the command, clears feedback on edits, ignores stale completion, and handles clipboard errors", async () => {
    await renderCard();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    await click('button[aria-label="명령 복사"]');
    expect(writeText).toHaveBeenCalledWith(command());
    expect(container.querySelector('button[aria-label="명령 복사"]')?.textContent).toBe("복사됨");
    await input("단말 이름", "renamed");
    expect(container.querySelector('button[aria-label="명령 복사"]')?.textContent).toBe("명령 복사");

    let resolveCopy!: () => void;
    writeText.mockImplementationOnce(() => new Promise<void>((resolve) => { resolveCopy = resolve; }));
    await click('button[aria-label="명령 복사"]');
    await input("단말 이름", "newer");
    await act(async () => resolveCopy());
    expect(container.querySelector('button[aria-label="명령 복사"]')?.textContent).toBe("명령 복사");

    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: vi.fn().mockRejectedValue(new Error("denied")) } });
    await click('button[aria-label="명령 복사"]');
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("클립보드를 사용할 수 없습니다");
    await input("단말 이름", "changed");
    expect(container.querySelector('[role="alert"]')).toBeNull();
    Reflect.deleteProperty(navigator, "clipboard");
    await click('button[aria-label="명령 복사"]');
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("클립보드를 사용할 수 없습니다");
  });

  it("copies mobile server origin and shows alert when mobile clipboard fails", async () => {
    await renderCard();
    await click('button[aria-label="모바일 (iOS · Android)"]');
    const writeText = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("denied"));
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    await click('button[aria-label="서버 주소 복사"]');
    expect(writeText).toHaveBeenCalledWith(window.location.origin);
    expect(container.querySelector('button[aria-label="서버 주소 복사"]')?.textContent).toBe("복사됨");
    await click('button[aria-label="서버 주소 복사"]');
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("클립보드를 사용할 수 없습니다");
  });

  it("doubles PowerShell curly single quotes and quotes leading bash tilde in bot names", async () => {
    await renderCard();
    await input("단말 이름", "~my-mac");
    expect(command()).toContain("--name '~my-mac' --folder ~/Projects");

    await input("단말 이름", "dev\u2019s\u2018mac\u201a\u201b");
    await click('button[aria-label="Windows"]');
    expect(command()).toContain("$env:PAPERWORK_BOT_NAME='dev\u2019\u2019s\u2018\u2018mac\u201a\u201a\u201b\u201b'");
  });

  it("shows localhost helper note on mobile panel only for localhost or 127.0.0.1 origins", async () => {
    await renderCard(<EndpointMobileConnectPanel origin="http://localhost:3100" />);
    expect(container.textContent).toContain("현재 로컬 주소입니다. 모바일에서 스캔하려면 같은 네트워크의 IP 또는 공개 HTTPS 주소로 접속하세요.");

    await act(async () => root!.render(<EndpointMobileConnectPanel origin="https://example.invalid" />));
    expect(container.textContent).not.toContain("현재 로컬 주소입니다");
  });

  it("warns when botName or folderPath drifts after pairing code issuance and shows per-OS folder placeholders", async () => {
    const onIssuePairingCode = vi.fn();
    const expiresAtMs = Date.now() + 300_000;
    await renderCard(
      <EndpointBotPairingCard botName="studio-mac" folderPath="/Users/me/Work" pairingCode="ABCD23" pairingExpiresAtMs={expiresAtMs} onIssuePairingCode={onIssuePairingCode} />,
    );
    expect(container.querySelector<HTMLInputElement>('input[aria-label="허용 작업 폴더"]')?.placeholder).toBe("~/Projects");
    expect(container.textContent).not.toContain("입력값이 바뀌어 기존 코드와 다릅니다");

    await act(async () => root!.render(
      <EndpointBotPairingCard botName="renamed-mac" folderPath="/Users/me/Work" pairingCode="ABCD23" pairingExpiresAtMs={expiresAtMs} onIssuePairingCode={onIssuePairingCode} />,
    ));
    expect(container.textContent).toContain("입력값이 바뀌어 기존 코드와 다릅니다 — 새 코드를 발급해 주세요");
    await click('div[role="status"] button');
    expect(onIssuePairingCode).toHaveBeenCalledTimes(1);
    await click('button[aria-label="Windows"]');
    expect(container.querySelector<HTMLInputElement>('input[aria-label="허용 작업 폴더"]')?.placeholder).toBe("C:\\Users\\me\\Projects");
  });

  it("renders desktop deep-link on macOS and Windows only when pairing code is active and unexpired", async () => {
    const origin = window.location.origin;
    const expectedHref = `paperwork-bot://pair?server=${encodeURIComponent(origin)}&code=ABCD23`;
    const expiresAtMs = Date.now() + 300_000;

    await renderCard(
      <EndpointBotPairingCard pairingCode="ABCD23" pairingExpiresAtMs={expiresAtMs} onIssuePairingCode={vi.fn()} />,
    );
    const macLink = container.querySelector<HTMLAnchorElement>("a[data-desktop-deep-link]");
    expect(macLink?.getAttribute("href")).toBe(expectedHref);
    expect(macLink?.textContent).toContain("데스크톱 앱으로 연결");
    expect(macLink?.getAttribute("href")).not.toContain("token=");
    expect(macLink?.getAttribute("href")).not.toContain("secret=");

    await click('button[aria-label="Windows"]');
    const winLink = container.querySelector<HTMLAnchorElement>("a[data-desktop-deep-link]");
    expect(winLink?.getAttribute("href")).toBe(expectedHref);
    expect(winLink?.getAttribute("href")).not.toContain("token=");
    expect(winLink?.getAttribute("href")).not.toContain("secret=");

    await click('button[aria-label="모바일 (iOS · Android)"]');
    expect(container.querySelector("a[data-desktop-deep-link]")).toBeNull();

    await click('button[aria-label="macOS"]');
    await act(async () => root!.render(
      <EndpointBotPairingCard pairingCode="ABCD23" pairingExpiresAtMs={Date.now() - 1_000} onIssuePairingCode={vi.fn()} />,
    ));
    expect(container.querySelector("a[data-desktop-deep-link]")).toBeNull();

    await act(async () => root!.render(
      <EndpointBotPairingCard pairingCode="   " pairingExpiresAtMs={expiresAtMs} onIssuePairingCode={vi.fn()} />,
    ));
    expect(container.querySelector("a[data-desktop-deep-link]")).toBeNull();

    await act(async () => root!.render(
      <EndpointBotPairingCard pairingCode={null} pairingExpiresAtMs={expiresAtMs} onIssuePairingCode={vi.fn()} />,
    ));
    expect(container.querySelector("a[data-desktop-deep-link]")).toBeNull();
  });
});
