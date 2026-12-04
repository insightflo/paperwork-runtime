import { describe, expect, it } from "vitest";
import {
  readPaperworkBoolEnv,
  readPaperworkEnv,
  resolvePaperworkEnvKey,
  toLegacyPaperclipEnvKey,
  toPaperworkEnvKey,
} from "./env-compat.js";

describe("env-compat", () => {
  it("converts between PAPERWORK_* and PAPERCLIP_* keys idempotently", () => {
    expect(toPaperworkEnvKey("PAPERCLIP_HOME")).toBe("PAPERWORK_HOME");
    expect(toPaperworkEnvKey("PAPERWORK_HOME")).toBe("PAPERWORK_HOME");
    expect(toPaperworkEnvKey("DATABASE_URL")).toBe("DATABASE_URL");

    expect(toLegacyPaperclipEnvKey("PAPERWORK_HOME")).toBe("PAPERCLIP_HOME");
    expect(toLegacyPaperclipEnvKey("PAPERCLIP_HOME")).toBe("PAPERCLIP_HOME");
    expect(toLegacyPaperclipEnvKey("DATABASE_URL")).toBe("DATABASE_URL");
  });

  it("prefers PAPERWORK_* over PAPERCLIP_* and records usedLegacy accurately", () => {
    const env = {
      PAPERWORK_PUBLIC_URL: "https://paperwork.example.com",
      PAPERCLIP_PUBLIC_URL: "https://paperclip.example.com",
    };

    expect(resolvePaperworkEnvKey("PAPERWORK_PUBLIC_URL", undefined, env)).toEqual({
      key: "PAPERWORK_PUBLIC_URL",
      value: "https://paperwork.example.com",
      usedLegacy: false,
    });
    expect(readPaperworkEnv("PAPERWORK_PUBLIC_URL", undefined, env)).toBe("https://paperwork.example.com");
    expect(readPaperworkEnv("PAPERCLIP_PUBLIC_URL", undefined, env)).toBe("https://paperwork.example.com");
  });

  it("falls back to PAPERCLIP_* when PAPERWORK_* is unset or whitespace-only", () => {
    expect(
      resolvePaperworkEnvKey("PAPERWORK_HOME", undefined, {
        PAPERCLIP_HOME: "/srv/paperclip",
      }),
    ).toEqual({
      key: "PAPERCLIP_HOME",
      value: "/srv/paperclip",
      usedLegacy: true,
    });

    expect(
      resolvePaperworkEnvKey("PAPERWORK_HOME", undefined, {
        PAPERWORK_HOME: "   ",
        PAPERCLIP_HOME: "/srv/paperclip",
      }),
    ).toEqual({
      key: "PAPERCLIP_HOME",
      value: "/srv/paperclip",
      usedLegacy: true,
    });
  });

  it("returns undefined and usedLegacy=false when both keys are unset or blank", () => {
    expect(
      resolvePaperworkEnvKey("PAPERWORK_HOME", undefined, {
        PAPERWORK_HOME: "",
        PAPERCLIP_HOME: "  ",
      }),
    ).toEqual({
      key: "PAPERWORK_HOME",
      value: undefined,
      usedLegacy: false,
    });
    expect(readPaperworkEnv("PAPERWORK_MISSING", undefined, {})).toBeUndefined();
  });

  it("supports explicit legacyKey overrides without auto-deriving", () => {
    const env = {
      CUSTOM_LEGACY_URL: "https://legacy.internal",
    };

    expect(resolvePaperworkEnvKey("PAPERWORK_CUSTOM_URL", "CUSTOM_LEGACY_URL", env)).toEqual({
      key: "CUSTOM_LEGACY_URL",
      value: "https://legacy.internal",
      usedLegacy: true,
    });
    expect(
      resolvePaperworkEnvKey("CUSTOM_NEW", "CUSTOM_OLD", {
        CUSTOM_NEW: "new-val",
        CUSTOM_OLD: "old-val",
      }),
    ).toEqual({
      key: "CUSTOM_NEW",
      value: "new-val",
      usedLegacy: false,
    });
  });

  it("does not report usedLegacy=true for non-prefixed keys without an explicit legacyKey", () => {
    expect(resolvePaperworkEnvKey("DATABASE_URL", undefined, {})).toEqual({
      key: "DATABASE_URL",
      value: undefined,
      usedLegacy: false,
    });
  });

  it("parses boolean env values with PAPERWORK_* precedence over PAPERCLIP_*", () => {
    expect(readPaperworkBoolEnv("PAPERWORK_FLAG", undefined, {})).toBeUndefined();
    expect(readPaperworkBoolEnv("PAPERWORK_FLAG", undefined, { PAPERWORK_FLAG: "1" })).toBe(true);
    expect(readPaperworkBoolEnv("PAPERWORK_FLAG", undefined, { PAPERWORK_FLAG: " TRUE " })).toBe(true);
    expect(readPaperworkBoolEnv("PAPERWORK_FLAG", undefined, { PAPERWORK_FLAG: "yes" })).toBe(true);
    expect(readPaperworkBoolEnv("PAPERWORK_FLAG", undefined, { PAPERWORK_FLAG: "on" })).toBe(true);
    expect(readPaperworkBoolEnv("PAPERWORK_FLAG", undefined, { PAPERWORK_FLAG: "0" })).toBe(false);
    expect(
      readPaperworkBoolEnv("PAPERWORK_FLAG", undefined, {
        PAPERWORK_FLAG: "false",
        PAPERCLIP_FLAG: "true",
      }),
    ).toBe(false);
    expect(
      readPaperworkBoolEnv("PAPERWORK_FLAG", undefined, {
        PAPERWORK_FLAG: "  ",
        PAPERCLIP_FLAG: "true",
      }),
    ).toBe(true);
  });
});
