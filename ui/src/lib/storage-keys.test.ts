// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  legacyPaperclipStorageKey,
  matchesPaperworkStorageEventKey,
  readMigratedStorageItem,
  readPaperworkStorageItem,
  removeMigratedStorageItem,
  removePaperworkStorageItem,
  writeMigratedStorageItem,
  writePaperworkStorageItem,
} from "./storage-keys";

const PRIMARY = "paperwork.test";
const LEGACY = "paperclip.test";
const storage = new Map<string, string>();
const fakeLocalStorage = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => storage.set(key, value),
  removeItem: (key: string) => storage.delete(key),
  clear: () => storage.clear(),
};

function withLocalStorage(value: unknown, run: () => void) {
  const original = window.localStorage;
  Object.defineProperty(window, "localStorage", { value, configurable: true });
  try {
    run();
  } finally {
    Object.defineProperty(window, "localStorage", { value: original, configurable: true });
  }
}

function denied() {
  throw new Error("storage denied");
}

Object.defineProperty(window, "localStorage", { value: fakeLocalStorage, configurable: true });

beforeEach(() => storage.clear());
afterEach(() => storage.clear());

describe("storage-keys migration helpers", () => {
  it("returns the primary value without disturbing legacy", () => {
    storage.set(PRIMARY, "primary-value");
    storage.set(LEGACY, "legacy-value");

    expect(readMigratedStorageItem(PRIMARY, LEGACY)).toBe("primary-value");
    expect(storage.get(LEGACY)).toBe("legacy-value");
  });

  it("falls back to legacy, copies it to primary, and returns it", () => {
    storage.set(LEGACY, "legacy-value");

    expect(readMigratedStorageItem(PRIMARY, LEGACY)).toBe("legacy-value");
    expect(storage.get(PRIMARY)).toBe("legacy-value");
  });

  it("returns null when neither key is stored", () => {
    expect(readMigratedStorageItem(PRIMARY, LEGACY)).toBeNull();
  });

  it("writes the primary key and cleans up the legacy key", () => {
    storage.set(LEGACY, "stale");

    writeMigratedStorageItem(PRIMARY, LEGACY, "fresh");

    expect(storage.get(PRIMARY)).toBe("fresh");
    expect(storage.has(LEGACY)).toBe(false);
  });

  it("removes both keys", () => {
    storage.set(PRIMARY, "a");
    storage.set(LEGACY, "b");

    removeMigratedStorageItem(PRIMARY, LEGACY);

    expect(storage.has(PRIMARY)).toBe(false);
    expect(storage.has(LEGACY)).toBe(false);
  });

  it("stays safe when localStorage throws", () => {
    withLocalStorage({ getItem: denied, setItem: denied, removeItem: denied }, () => {
      expect(readMigratedStorageItem(PRIMARY, LEGACY)).toBeNull();
      expect(() => writeMigratedStorageItem(PRIMARY, LEGACY, "v")).not.toThrow();
      expect(() => removeMigratedStorageItem(PRIMARY, LEGACY)).not.toThrow();
    });
  });

  it("stays safe when localStorage itself is unavailable", () => {
    withLocalStorage(undefined, () => {
      expect(readMigratedStorageItem(PRIMARY, LEGACY)).toBeNull();
      expect(() => writeMigratedStorageItem(PRIMARY, LEGACY, "v")).not.toThrow();
      expect(() => removeMigratedStorageItem(PRIMARY, LEGACY)).not.toThrow();
    });
  });

  it("derives legacy keys and dual-reads/writes dot and colon paperwork prefixes", () => {
    expect(legacyPaperclipStorageKey("paperwork.navWidth")).toBe("paperclip.navWidth");
    expect(legacyPaperclipStorageKey("paperwork:inbox:dismissed")).toBe("paperclip:inbox:dismissed");
    expect(legacyPaperclipStorageKey("custom-key")).toBe("custom-key");

    storage.set("paperclip.navWidth", "168");
    expect(readPaperworkStorageItem("paperwork.navWidth")).toBe("168");
    expect(storage.get("paperwork.navWidth")).toBe("168");

    storage.set("paperclip:inbox:dismissed", "[\"a\"]");
    expect(readPaperworkStorageItem("paperwork:inbox:dismissed")).toBe("[\"a\"]");
    expect(storage.get("paperwork:inbox:dismissed")).toBe("[\"a\"]");

    writePaperworkStorageItem("paperwork:inbox:dismissed", "[\"b\"]");
    expect(storage.get("paperwork:inbox:dismissed")).toBe("[\"b\"]");
    expect(storage.has("paperclip:inbox:dismissed")).toBe(false);

    storage.set("paperclip.navWidth", "100");
    removePaperworkStorageItem("paperwork.navWidth");
    expect(storage.has("paperwork.navWidth")).toBe(false);
    expect(storage.has("paperclip.navWidth")).toBe(false);
  });

  it("does not delete non-paperwork keys on write and matches storage event keys", () => {
    writePaperworkStorageItem("custom-view:co-1", "saved");
    expect(storage.get("custom-view:co-1")).toBe("saved");

    expect(matchesPaperworkStorageEventKey("paperwork.agentOrder:c1:u1", "paperwork.agentOrder:c1:u1")).toBe(true);
    expect(matchesPaperworkStorageEventKey("paperclip.agentOrder:c1:u1", "paperwork.agentOrder:c1:u1")).toBe(true);
    expect(matchesPaperworkStorageEventKey("paperwork:inbox:dismissed", "paperwork:inbox:dismissed")).toBe(true);
    expect(matchesPaperworkStorageEventKey("paperclip:inbox:dismissed", "paperwork:inbox:dismissed")).toBe(true);
    expect(matchesPaperworkStorageEventKey("other.key", "paperwork.agentOrder:c1:u1")).toBe(false);
    expect(matchesPaperworkStorageEventKey(null, "paperwork.agentOrder:c1:u1")).toBe(false);
  });
});
