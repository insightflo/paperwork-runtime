// @vitest-environment node

import { afterEach, describe, expect, it, vi } from "vitest";
import { authApi } from "./auth";

type FetchMock = ReturnType<typeof vi.fn>;

function mockResponse(status: number, payload: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: vi.fn(async () => payload),
  } as unknown as Response;
}

function setFetchMock(impl: FetchMock) {
  Object.defineProperty(globalThis, "fetch", {
    value: impl,
    configurable: true,
  });
}

describe("authApi", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns null when getSession receives 401", async () => {
    const fetchMock = vi.fn(async () => mockResponse(401, null));
    setFetchMock(fetchMock);

    await expect(authApi.getSession()).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledWith("/api/auth/get-session", {
      credentials: "include",
      headers: { Accept: "application/json" },
    });
  });

  it("returns nested session payload from getSession", async () => {
    const fetchMock = vi.fn(async () =>
      mockResponse(200, {
        data: {
          session: { id: "session-1", userId: "user-1" },
          user: { id: "user-1", email: "u@example.com", name: "User" },
        },
      }),
    );
    setFetchMock(fetchMock);

    await expect(authApi.getSession()).resolves.toEqual({
      session: { id: "session-1", userId: "user-1" },
      user: { id: "user-1", email: "u@example.com", name: "User" },
    });
  });

  it("posts sign-in credentials to the auth endpoint", async () => {
    const fetchMock = vi.fn(async () => mockResponse(200, { ok: true }));
    setFetchMock(fetchMock);

    await authApi.signInEmail({ email: "u@example.com", password: "secret" });

    expect(fetchMock).toHaveBeenCalledWith("/api/auth/sign-in/email", {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ email: "u@example.com", password: "secret" }),
    });
  });

  it("loads the configured social providers as an array even when methods are included", async () => {
    const fetchMock = vi.fn(async () => mockResponse(200, {
      providers: [{ id: "google", label: "Google" }],
      methods: { emailPassword: true, emailOtp: true, passwordResetAvailable: true },
    }));
    setFetchMock(fetchMock);

    await expect(authApi.getSocialProviders()).resolves.toEqual([{ id: "google", label: "Google" }]);
    expect(fetchMock).toHaveBeenCalledWith("/api/auth/providers", {
      credentials: "include",
      headers: { Accept: "application/json" },
    });
  });

  it("loads auth capabilities with providers and methods, falling back safely on non-OK responses", async () => {
    const fetchMock = vi.fn(async () => mockResponse(200, {
      providers: [{ id: "google", label: "Google" }],
      methods: { emailPassword: false, emailOtp: true, passwordResetAvailable: true },
    }));
    setFetchMock(fetchMock);

    await expect(authApi.getAuthCapabilities()).resolves.toEqual({
      providers: [{ id: "google", label: "Google" }],
      methods: { emailPassword: false, emailOtp: true, passwordResetAvailable: true },
    });

    setFetchMock(vi.fn(async () => mockResponse(503, null)));
    await expect(authApi.getAuthCapabilities()).resolves.toEqual({
      providers: [],
      methods: { emailPassword: true, emailOtp: false, passwordResetAvailable: false },
    });
  });

  it("posts trimmed sign-in email OTP requests and verification codes", async () => {
    const fetchMock = vi.fn(async () => mockResponse(200, { ok: true }));
    setFetchMock(fetchMock);

    await expect(authApi.sendEmailOtp("  u@example.com  ")).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenNthCalledWith(1, "/api/auth/email-otp/send-verification-otp", {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ email: "u@example.com", type: "sign-in" }),
    });

    await expect(authApi.signInEmailOtp("  u@example.com  ", " 123456 ")).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenNthCalledWith(2, "/api/auth/sign-in/email-otp", {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ email: "u@example.com", otp: "123456" }),
    });
  });

  it("starts social sign-in without letting the server redirect the fetch request", async () => {
    const fetchMock = vi.fn(async () => mockResponse(200, {
      redirect: false,
      url: "https://accounts.example.test/authorize",
    }));
    setFetchMock(fetchMock);

    await expect(authApi.startSocialSignIn({
      provider: "google",
      callbackURL: "https://papercompany.example.test/missions",
    })).resolves.toEqual({ url: "https://accounts.example.test/authorize" });
    expect(fetchMock).toHaveBeenCalledWith("/api/auth/sign-in/social", {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        provider: "google",
        callbackURL: "https://papercompany.example.test/missions",
        disableRedirect: true,
      }),
    });
  });

  it("posts password reset requests to the Better Auth endpoint", async () => {
    const fetchMock = vi.fn(async () => mockResponse(200, { ok: true }));
    setFetchMock(fetchMock);

    await expect(authApi.requestPasswordReset({
      email: "u@example.com",
      redirectTo: "https://paperwork.example.test/auth",
    })).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledWith("/api/auth/request-password-reset", {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        email: "u@example.com",
        redirectTo: "https://paperwork.example.test/auth",
      }),
    });
  });

  it("posts reset password tokens and new passwords to the Better Auth endpoint", async () => {
    const fetchMock = vi.fn(async () => mockResponse(200, { ok: true }));
    setFetchMock(fetchMock);

    await expect(authApi.resetPassword({ token: "token-1", newPassword: "new-secret-1" })).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledWith("/api/auth/reset-password", {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ token: "token-1", newPassword: "new-secret-1" }),
    });
  });

  it("throws server error message for failed auth posts", async () => {
    const fetchMock = vi.fn(async () => mockResponse(400, { error: { message: "Invalid credentials" } }));
    setFetchMock(fetchMock);

    await expect(authApi.signInEmail({ email: "u@example.com", password: "bad" })).rejects.toThrow(
      "Invalid credentials",
    );
  });
});
