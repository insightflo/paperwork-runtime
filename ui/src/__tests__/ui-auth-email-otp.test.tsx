/** @vitest-environment jsdom */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authApi } from "../api/auth";
import { AuthPage } from "../pages/Auth";

const routerMock = vi.hoisted(() => ({
  navigate: vi.fn(),
  searchParams: new URLSearchParams(),
}));
const apiMock = vi.hoisted(() => ({
  getSession: vi.fn(),
  getSocialProviders: vi.fn(),
  getAuthCapabilities: vi.fn(),
  sendEmailOtp: vi.fn(),
  signInEmailOtp: vi.fn(),
  signInEmail: vi.fn(),
  signUpEmail: vi.fn(),
  requestPasswordReset: vi.fn(),
  resetPassword: vi.fn(),
  startSocialSignIn: vi.fn(),
  signOut: vi.fn(),
}));

vi.mock("@/lib/router", () => ({
  useNavigate: () => routerMock.navigate,
  useSearchParams: () => [routerMock.searchParams],
}));
vi.mock("../api/auth", async (importOriginal) => ({
  ...await importOriginal<typeof import("../api/auth")>(),
  authApi: apiMock,
}));

const SRC_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RAW_HEX_RE = /(?<![\w-])#[0-9a-fA-F]{3,8}\b/g;
const SLATE_CLASS_RE = /\bslate-[a-z0-9-/[\].]*/g;

let host: HTMLDivElement;
let root: Root;
let client: QueryClient;

const flush = () => new Promise((r) => setTimeout(r, 20));

async function renderPage() {
  await act(async () => {
    root.render(<QueryClientProvider client={client}><AuthPage /></QueryClientProvider>);
    await flush();
  });
  await act(async () => flush());
}

async function setInput(id: string, value: string) {
  const node = host.querySelector<HTMLInputElement>(`#${id}`);
  expect(node, `missing input #${id}`).toBeTruthy();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(node!, value);
    node!.dispatchEvent(new Event("input", { bubbles: true }));
    node!.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

async function clickBySelector(selector: string) {
  const node = host.querySelector<HTMLButtonElement>(selector);
  expect(node, `missing button ${selector}`).toBeTruthy();
  await act(async () => {
    node!.click();
    await flush();
  });
}

async function submitForm() {
  const form = host.querySelector("form");
  expect(form, "missing form").toBeTruthy();
  await act(async () => {
    form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await flush();
  });
}

describe("AuthPage dynamic email OTP & login methods", () => {
  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    vi.clearAllMocks();
    routerMock.searchParams = new URLSearchParams("next=/missions");
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    vi.mocked(authApi.getSession).mockResolvedValue(null);
    vi.mocked(authApi.getSocialProviders).mockResolvedValue([]);
    vi.mocked(authApi.sendEmailOtp).mockResolvedValue(undefined);
    vi.mocked(authApi.signInEmailOtp).mockResolvedValue(undefined);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    client.clear();
    host.remove();
  });

  it("renders method switcher when emailPassword + emailOtp are both enabled and completes OTP sign-in", async () => {
    vi.mocked(authApi.getAuthCapabilities).mockResolvedValue({
      providers: [{ id: "google", label: "Google" }],
      methods: { emailPassword: true, emailOtp: true, passwordResetAvailable: true },
    });

    await renderPage();
    expect(host.querySelector('[data-auth-method="password"]')?.getAttribute("aria-pressed")).toBe("true");
    expect(host.querySelector('[data-auth-method="otp"]')?.getAttribute("aria-pressed")).toBe("false");
    expect(host.querySelector("#auth-password")).not.toBeNull();

    await clickBySelector('[data-auth-method="otp"]');
    expect(host.querySelector('[data-auth-method="otp"]')?.getAttribute("aria-pressed")).toBe("true");
    expect(host.querySelector("#auth-password")).toBeNull();

    await setInput("auth-otp-email", "  user@example.com  ");
    await submitForm();
    expect(authApi.sendEmailOtp).toHaveBeenCalledWith("user@example.com");
    expect(host.querySelector('[role="status"]')?.textContent).toContain("user@example.com");

    await setInput("auth-otp-code", "123456");
    await submitForm();
    expect(authApi.signInEmailOtp).toHaveBeenCalledWith("user@example.com", "123456");
    expect(routerMock.navigate).toHaveBeenCalledWith("/missions", { replace: true });
  });

  it("hides password inputs, sign-up toggle, and forgot-password link in OTP-only mode", async () => {
    vi.mocked(authApi.getAuthCapabilities).mockResolvedValue({
      providers: [],
      methods: { emailPassword: false, emailOtp: true, passwordResetAvailable: true },
    });

    await renderPage();
    expect(host.querySelector('[data-auth-method="otp"]')).toBeNull();
    expect(host.querySelector("#auth-password")).toBeNull();
    expect(host.querySelector("#auth-otp-email")).not.toBeNull();
    expect(host.textContent).not.toContain("Forgot password?");
    expect(host.textContent).not.toContain("Create one");
  });

  it("hides password and OTP forms and renders social buttons in social-only mode", async () => {
    vi.mocked(authApi.getAuthCapabilities).mockResolvedValue({
      providers: [
        { id: "google", label: "Google" },
        { id: "github", label: "GitHub" },
      ],
      methods: { emailPassword: false, emailOtp: false, passwordResetAvailable: false },
    });

    await renderPage();
    expect(host.querySelector("#auth-password")).toBeNull();
    expect(host.querySelector("#auth-otp-email")).toBeNull();
    expect(host.querySelector("form")).toBeNull();
    expect(host.querySelector('[data-auth-provider="google"]')).not.toBeNull();
    expect(host.querySelector('[data-auth-provider="github"]')).not.toBeNull();
    expect(host.textContent).toContain("소셜 로그인 전용");
  });
});

describe("Email OTP auth components Warm Paper hygiene", () => {
  const FILES = [
    "components/auth/EmailOtpSignInForm.tsx",
    "components/auth/AuthMethodSwitcher.tsx",
  ];

  it("enforces zero raw hex, zero slate-* classes, and <1000 lines", () => {
    for (const rel of FILES) {
      const src = readFileSync(resolve(SRC_ROOT, rel), "utf8");
      const lines = src.split("\n").length - (src.endsWith("\n") ? 1 : 0);
      expect(src.match(RAW_HEX_RE) ?? [], `${rel} raw hex`).toEqual([]);
      expect(src.match(SLATE_CLASS_RE) ?? [], `${rel} slate-*`).toEqual([]);
      expect(lines, `${rel} line count`).toBeLessThan(1000);
    }
  });
});
