// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildSocialCallbackUrl,
  instanceSettingsApi,
  type UsageLimitGateGeneralSettings,
} from "../api/instanceSettings";
import { SocialAuthSettingsPanel } from "../components/settings/SocialAuthSettingsPanel";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const SRC_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RAW_HEX_PATTERN = /(?<![\w-])#[0-9a-fA-F]{3,8}\b/g;
const SLATE_CLASS_PATTERN = /\bslate-[a-z0-9-/[\].]*/g;
const TOKEN_REF_PATTERN = /var\((--pw-token-[a-z0-9-]+)\)/g;

let host: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;

beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  queryClient.clear();
  vi.restoreAllMocks();
});

const renderPanel = (node: ReactNode) =>
  act(async () => {
    root.render(<QueryClientProvider client={queryClient}>{node}</QueryClientProvider>);
  });

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

const setInputValue = async (el: HTMLInputElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
};

describe("buildSocialCallbackUrl", () => {
  it("builds callback URLs from explicit origin and strips trailing slashes", () => {
    expect(buildSocialCallbackUrl("google", "https://paperwork.example.com/")).toBe(
      "https://paperwork.example.com/api/auth/callback/google",
    );
    expect(buildSocialCallbackUrl("microsoft", "http://localhost:3100")).toBe(
      "http://localhost:3100/api/auth/callback/microsoft",
    );
  });
});

describe("SocialAuthSettingsPanel", () => {
  const origin = "https://paperwork.example.com";

  it("renders Google featured card with copyable origin and callback URL", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });

    await renderPanel(<SocialAuthSettingsPanel settings={{ censorUsernameInLogs: false }} origin={origin} />);
    expect(host.textContent).toContain("Google 소셜 로그인");
    expect(host.textContent).toContain("단계별 발급 가이드 (3단계)");
    expect(host.textContent).toContain(origin);
    expect(host.textContent).toContain(`${origin}/api/auth/callback/google`);

    const copyBtn = host.querySelector<HTMLButtonElement>('button[aria-label="승인된 리디렉션 URI 복사"]')!;
    await act(async () => { copyBtn.click(); });
    expect(writeText).toHaveBeenCalledWith(`${origin}/api/auth/callback/google`);
  });

  it("saves Google Client ID + Client Secret and displays instant-reload confirmation", async () => {
    const updated: UsageLimitGateGeneralSettings = {
      censorUsernameInLogs: false,
      socialAuth: {
        google: { enabled: true, clientId: "goog-client-1", clientSecretConfigured: true, source: "saved" },
      },
    };
    const updateSpy = vi.spyOn(instanceSettingsApi, "updateGeneral").mockResolvedValueOnce(updated);
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    const onSaved = vi.fn();

    await renderPanel(
      <SocialAuthSettingsPanel settings={{ censorUsernameInLogs: false }} origin={origin} onSaved={onSaved} />,
    );

    const toggle = host.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="Google 소셜 로그인 활성화"]')!;
    const clientIdInput = host.querySelector<HTMLInputElement>("#social-auth-google-client-id")!;
    const secretInput = host.querySelector<HTMLInputElement>("#social-auth-google-client-secret")!;

    await act(async () => { toggle.click(); });
    await setInputValue(clientIdInput, "goog-client-1");
    await setInputValue(secretInput, "goog-secret-xyz");

    const saveBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.includes("저장하고 즉시 반영"))!;
    await act(async () => { saveBtn.click(); });
    await settle();

    expect(updateSpy).toHaveBeenCalledWith({
      socialAuth: { google: { enabled: true, clientId: "goog-client-1", clientSecret: "goog-secret-xyz" } },
    });
    expect(host.querySelector('[role="status"]')?.textContent).toContain("저장 완료 — 재시작 없이 로그인 화면에 즉시 반영됐습니다.");
    expect(onSaved).toHaveBeenCalledTimes(1);
    const invalidatedKeys = invalidateSpy.mock.calls.map(([arg]) => arg?.queryKey);
    expect(invalidatedKeys).toContainEqual(["auth", "providers"]);
    expect(invalidatedKeys).toContainEqual(["instance-settings", "general"]);
  });

  it("omits clientSecret when toggling enabled with saved secret, and sends null only on explicit reset", async () => {
    const initial: UsageLimitGateGeneralSettings = {
      censorUsernameInLogs: false,
      socialAuth: {
        google: { enabled: true, clientId: "goog-existing", clientSecretConfigured: true, source: "saved" },
      },
    };
    const updateSpy = vi.spyOn(instanceSettingsApi, "updateGeneral")
      .mockResolvedValueOnce({
        censorUsernameInLogs: false,
        socialAuth: { google: { enabled: false, clientId: "goog-existing", clientSecretConfigured: true, source: "saved" } },
      })
      .mockResolvedValueOnce({
        censorUsernameInLogs: false,
        socialAuth: { google: { enabled: false, clientId: "goog-existing", clientSecretConfigured: false, source: "saved" } },
      });

    await renderPanel(<SocialAuthSettingsPanel settings={initial} origin={origin} />);

    const secretInput = host.querySelector<HTMLInputElement>("#social-auth-google-client-secret")!;
    expect(secretInput.placeholder).toBe("저장됨 — 변경할 때만 새로 입력");

    const toggle = host.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="Google 소셜 로그인 활성화"]')!;
    await act(async () => { toggle.click(); });
    const saveBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.includes("저장하고 즉시 반영"))!;
    await act(async () => { saveBtn.click(); });
    await settle();

    const firstPatch = updateSpy.mock.calls[0]?.[0]?.socialAuth?.google;
    expect(firstPatch).toEqual({ enabled: false, clientId: "goog-existing" });
    expect("clientSecret" in (firstPatch ?? {})).toBe(false);

    const resetBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.includes("시크릿 초기화"))!;
    await act(async () => { resetBtn.click(); });
    await settle();

    expect(updateSpy).toHaveBeenNthCalledWith(2, { socialAuth: { google: { clientSecret: null } } });
  });

  it("expands Microsoft Entra ID card with Tenant ID and shows inline alert on save error", async () => {
    vi.spyOn(instanceSettingsApi, "updateGeneral").mockRejectedValueOnce(new Error("권한이 없습니다."));
    await renderPanel(<SocialAuthSettingsPanel settings={{ censorUsernameInLogs: false }} origin={origin} />);

    const msBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.includes("Microsoft Entra ID"))!;
    await act(async () => { msBtn.click(); });
    expect(host.querySelector("#social-auth-microsoft-tenant-id")).not.toBeNull();
    expect(host.textContent).toContain(`${origin}/api/auth/callback/microsoft`);

    const saveMs = Array.from(host.querySelectorAll<HTMLButtonElement>("#social-auth-card-microsoft button")).find((b) => b.textContent?.trim() === "저장")!;
    await act(async () => { saveMs.click(); });
    await settle();

    expect(host.querySelector('#social-auth-card-microsoft [role="alert"]')?.textContent).toContain("권한이 없습니다.");
  });
});

describe("SocialAuthSettingsPanel Warm Paper token hygiene", () => {
  const source = readFileSync(resolve(SRC_ROOT, "components/settings/SocialAuthSettingsPanel.tsx"), "utf8");
  const tokensCss = readFileSync(resolve(SRC_ROOT, "styles/paperwork-tokens.css"), "utf8");
  const declaredTokens = new Set([...tokensCss.matchAll(/(--pw-token-[a-z0-9-]+)\s*:/g)].map((m) => m[1]));

  it("contains zero raw hex literals, zero slate-* classes, valid tokens, and stays under 285 lines", () => {
    expect(source.match(RAW_HEX_PATTERN) ?? []).toEqual([]);
    expect(source.match(SLATE_CLASS_PATTERN) ?? []).toEqual([]);
    const undeclared = [...source.matchAll(TOKEN_REF_PATTERN)].map((m) => m[1]).filter((t) => !declaredTokens.has(t));
    expect(undeclared).toEqual([]);
    const lineCount = source.split("\n").length - (source.endsWith("\n") ? 1 : 0);
    expect(lineCount).toBeLessThan(285);
  });
});
