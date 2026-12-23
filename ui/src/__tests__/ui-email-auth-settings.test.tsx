/** @vitest-environment jsdom */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { patchInstanceGeneralSettingsSchema } from "@paperwork/shared";
import { instanceSettingsApi, type UsageLimitGateGeneralSettings } from "../api/instanceSettings";
import { SetupEmailSmtpCard } from "../components/onboarding/SetupEmailSmtpCard";
import { EmailAuthSettingsPanel } from "../components/settings/EmailAuthSettingsPanel";
import { queryKeys } from "../lib/queryKeys";
import { computeWorkspaceSetupSteps } from "../lib/workspace-setup-steps";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const SRC_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RAW_HEX_RE = /(?<![\w-])#[0-9a-fA-F]{3,8}\b/g;
const SLATE_CLASS_RE = /\bslate-[a-z0-9-/[\].]*/g;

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

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
const renderNode = (node: ReactNode) =>
  act(async () => {
    root.render(<QueryClientProvider client={queryClient}>{node}</QueryClientProvider>);
  });

async function setInput(id: string, value: string) {
  const el = host.querySelector<HTMLInputElement>(`#${id}`);
  expect(el, `missing input #${id}`).toBeTruthy();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el!, value);
    el!.dispatchEvent(new Event("input", { bubbles: true }));
    el!.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

async function clickButton(text: string) {
  const btn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.includes(text));
  expect(btn, `missing button: ${text}`).toBeTruthy();
  await act(async () => { btn!.click(); });
  await settle();
}

describe("EmailAuthSettingsPanel", () => {
  it("fills Gmail/Resend presets, sends a live test email, saves SMTP + OTP, and invalidates auth queries", async () => {
    const testSpy = vi.spyOn(instanceSettingsApi, "testEmailDelivery").mockResolvedValueOnce({ ok: true });
    const updateSpy = vi.spyOn(instanceSettingsApi, "updateGeneral").mockResolvedValueOnce({
      censorUsernameInLogs: false,
      emailDelivery: { enabled: true, host: "smtp.gmail.com", port: 465, secure: true, from: "noreply@example.com", user: "mailer", passwordConfigured: true, source: "saved" },
      authMethods: { emailPassword: { enabled: true }, emailOtp: { enabled: true } },
    });
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    const onSaved = vi.fn();

    await renderNode(<EmailAuthSettingsPanel settings={{ censorUsernameInLogs: false }} onSaved={onSaved} />);

    await clickButton("Resend");
    expect(host.querySelector<HTMLInputElement>("#smtp-host")?.value).toBe("smtp.resend.com");
    await clickButton("Gmail");
    expect(host.querySelector<HTMLInputElement>("#smtp-host")?.value).toBe("smtp.gmail.com");
    expect(host.querySelector<HTMLInputElement>("#smtp-port")?.value).toBe("465");
    expect(host.querySelector<HTMLInputElement>("#smtp-secure")?.checked).toBe(true);

    await setInput("smtp-from", "noreply@example.com");
    await setInput("smtp-user", "mailer");
    await setInput("smtp-password", "app-pass-123");
    await setInput("smtp-test-recipient", "admin@example.com");

    await clickButton("테스트 메일 보내기");
    expect(testSpy).toHaveBeenCalledWith({
      recipientEmail: "admin@example.com",
      draft: { enabled: true, host: "smtp.gmail.com", port: 465, secure: true, from: "noreply@example.com", user: "mailer", password: "app-pass-123" },
    });
    expect(host.querySelector('[role="status"]')?.textContent).toContain("테스트 메일을 발송했습니다");

    const otpCheckbox = host.querySelector<HTMLInputElement>("#auth-method-email-otp")!;
    expect(otpCheckbox.disabled).toBe(false);
    await act(async () => { otpCheckbox.click(); });

    await clickButton("이메일 · 로그인 설정 저장");
    expect(updateSpy).toHaveBeenCalledWith({
      emailDelivery: { enabled: true, host: "smtp.gmail.com", port: 465, secure: true, from: "noreply@example.com", user: "mailer", password: "app-pass-123" },
      authMethods: { emailPassword: { enabled: true }, emailOtp: { enabled: true } },
    });
    expect(patchInstanceGeneralSettingsSchema.safeParse(updateSpy.mock.calls[0]?.[0]).success).toBe(true);
    expect(onSaved).toHaveBeenCalledTimes(1);

    const invalidated = invalidateSpy.mock.calls.map(([arg]) => arg?.queryKey);
    expect(invalidated).toContainEqual(queryKeys.auth.providers);
    expect(invalidated).toContainEqual(queryKeys.auth.capabilities);
    expect(invalidated).toContainEqual(queryKeys.instance.generalSettings);
  });

  it("blocks saving with an alert when all login methods are disabled (lockout guard)", async () => {
    const updateSpy = vi.spyOn(instanceSettingsApi, "updateGeneral");
    const settings: UsageLimitGateGeneralSettings = {
      censorUsernameInLogs: false,
      authMethods: { emailPassword: { enabled: true }, emailOtp: { enabled: false } },
    };

    await renderNode(<EmailAuthSettingsPanel settings={settings} />);
    const pwdCheckbox = host.querySelector<HTMLInputElement>("#auth-method-email-password")!;
    await act(async () => { pwdCheckbox.click(); });

    const alert = host.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("최소 1개 이상의 사용 가능한 로그인 방식");
    const saveBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.includes("이메일 · 로그인 설정 저장"))!;
    expect(saveBtn.disabled).toBe(true);
    await act(async () => { saveBtn.click(); });
    expect(updateSpy).not.toHaveBeenCalled();
  });
});

describe("SetupEmailSmtpCard", () => {
  it("supports preset fill, saved badge, test email, OTP toggle, and invalidates auth + general caches", async () => {
    const testSpy = vi.spyOn(instanceSettingsApi, "testEmailDelivery").mockResolvedValueOnce({ ok: true });
    const updateSpy = vi.spyOn(instanceSettingsApi, "updateGeneral").mockResolvedValueOnce({
      censorUsernameInLogs: false,
      emailDelivery: { enabled: true, host: "smtp.resend.com", port: 465, secure: true, from: "noreply@example.com", user: "resend", passwordConfigured: true, source: "saved" },
      authMethods: { emailPassword: { enabled: true }, emailOtp: { enabled: true } },
    });
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
    const initial: UsageLimitGateGeneralSettings = {
      censorUsernameInLogs: false,
      emailDelivery: { enabled: true, host: "smtp.resend.com", port: 465, secure: true, from: "noreply@example.com", user: "resend", passwordConfigured: true, source: "saved" },
      authMethods: { emailPassword: { enabled: true }, emailOtp: { enabled: false } },
    };

    await renderNode(<SetupEmailSmtpCard settings={initial} />);
    expect(host.textContent).toContain("저장됨");

    await setInput("setup-smtp-test-recipient", "admin@example.com");
    await clickButton("테스트 메일 보내기");
    expect(testSpy).toHaveBeenCalledWith({ recipientEmail: "admin@example.com" });

    await clickButton("Resend");
    await act(async () => { host.querySelector<HTMLInputElement>("#setup-smtp-otp-enabled")!.click(); });
    await clickButton("저장하고 메일 발송 켜기");

    expect(updateSpy).toHaveBeenCalledWith({
      emailDelivery: { enabled: true, host: "smtp.resend.com", port: 465, secure: true, from: "noreply@example.com", user: "resend" },
      authMethods: { emailPassword: { enabled: true }, emailOtp: { enabled: true } },
    });
    expect(patchInstanceGeneralSettingsSchema.safeParse(updateSpy.mock.calls[0]?.[0]).success).toBe(true);
    const invalidated = invalidateSpy.mock.calls.map(([arg]) => arg?.queryKey);
    expect(invalidated).toContainEqual(queryKeys.instance.generalSettings);
    expect(invalidated).toContainEqual(queryKeys.auth.providers);
    expect(invalidated).toContainEqual(queryKeys.auth.capabilities);
  });

  it("marks onboarding auth step completed when SMTP email delivery or OTP is active", () => {
    const smtpOnly = computeWorkspaceSetupSteps({
      hasCompany: true, companyName: "Acme", socialProviders: [], emailDeliveryReady: true,
      agentCount: 0, workItemCount: 0, memberCount: 1,
    });
    expect(smtpOnly.steps.find((s) => s.id === "auth")?.completed).toBe(true);
    expect(smtpOnly.steps.find((s) => s.id === "auth")?.subtitle).toContain("SMTP");

    const smtpAndOtp = computeWorkspaceSetupSteps({
      hasCompany: true, companyName: "Acme", socialProviders: [], emailDeliveryReady: true, emailOtpEnabled: true,
      agentCount: 0, workItemCount: 0, memberCount: 1,
    });
    expect(smtpAndOtp.steps.find((s) => s.id === "auth")?.subtitle).toContain("OTP");
  });
});

describe("Email auth & onboarding settings Warm Paper hygiene", () => {
  const FILES = [
    "components/settings/EmailAuthSettingsPanel.tsx",
    "components/settings/AuthSettingsTabContainer.tsx",
    "components/onboarding/SetupEmailSmtpCard.tsx",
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
