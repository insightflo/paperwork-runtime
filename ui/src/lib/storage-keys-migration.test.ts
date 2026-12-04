// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getRecentAssigneeIds, trackRecentAssignee } from "./recent-assignees";
import {
  NAV_WIDTH_STORAGE_KEY,
  readRememberedNavWidth,
  writeNavWidthPreference,
} from "./sidebar-slide-physics";
import {
  getAgentOrderStorageKey,
  readAgentOrder,
  writeAgentOrder,
} from "./agent-order";
import {
  getProjectOrderStorageKey,
  readProjectOrder,
  writeProjectOrder,
} from "./project-order";
import {
  DISMISSED_KEY,
  INBOX_LAST_TAB_KEY,
  loadDismissedInboxItems,
  loadLastInboxTab,
  saveDismissedInboxItems,
  saveLastInboxTab,
} from "./inbox";
import { matchesPaperworkStorageEventKey } from "./storage-keys";

const storage = new Map<string, string>();
const fakeLocalStorage = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => void storage.set(key, value),
  removeItem: (key: string) => void storage.delete(key),
  clear: () => storage.clear(),
};

Object.defineProperty(window, "localStorage", { value: fakeLocalStorage, configurable: true });

beforeEach(() => storage.clear());
afterEach(() => storage.clear());

describe("UI localStorage dual-read migration", () => {
  it("migrates recent assignees from legacy paperclip key", () => {
    storage.set("paperclip:recent-assignees", JSON.stringify(["ag-1", "ag-2"]));
    expect(getRecentAssigneeIds()).toEqual(["ag-1", "ag-2"]);
    expect(storage.get("paperwork:recent-assignees")).toBe(JSON.stringify(["ag-1", "ag-2"]));

    trackRecentAssignee("ag-3");
    expect(getRecentAssigneeIds()).toEqual(["ag-3", "ag-1", "ag-2"]);
    expect(storage.has("paperclip:recent-assignees")).toBe(false);
  });

  it("migrates sidebar nav width from legacy paperclip.navWidth", () => {
    expect(NAV_WIDTH_STORAGE_KEY).toBe("paperwork.navWidth");
    storage.set("paperclip.navWidth", "168");
    expect(readRememberedNavWidth()).toBe(168);
    expect(storage.get("paperwork.navWidth")).toBe("168");

    writeNavWidthPreference(88);
    expect(storage.get("paperwork.navWidth")).toBe("88");
    expect(storage.has("paperclip.navWidth")).toBe(false);
  });

  it("migrates agent and project order keys and matches both storage event keys", () => {
    const agentKey = getAgentOrderStorageKey("co-1", "u-1");
    expect(agentKey).toBe("paperwork.agentOrder:co-1:u-1");
    storage.set("paperclip.agentOrder:co-1:u-1", JSON.stringify(["a2", "a1"]));
    expect(readAgentOrder(agentKey)).toEqual(["a2", "a1"]);
    expect(matchesPaperworkStorageEventKey("paperclip.agentOrder:co-1:u-1", agentKey)).toBe(true);
    writeAgentOrder(agentKey, ["a1", "a2"]);
    expect(storage.has("paperclip.agentOrder:co-1:u-1")).toBe(false);

    const projectKey = getProjectOrderStorageKey("co-1", "u-1");
    expect(projectKey).toBe("paperwork.projectOrder:co-1:u-1");
    storage.set("paperclip.projectOrder:co-1:u-1", JSON.stringify(["p2", "p1"]));
    expect(readProjectOrder(projectKey)).toEqual(["p2", "p1"]);
    expect(matchesPaperworkStorageEventKey("paperclip.projectOrder:co-1:u-1", projectKey)).toBe(true);
    writeProjectOrder(projectKey, ["p1", "p2"]);
    expect(storage.has("paperclip.projectOrder:co-1:u-1")).toBe(false);
  });

  it("migrates inbox dismissed items and last tab from legacy keys", () => {
    expect(DISMISSED_KEY).toBe("paperwork:inbox:dismissed");
    expect(INBOX_LAST_TAB_KEY).toBe("paperwork:inbox:last-tab");

    storage.set("paperclip:inbox:dismissed", JSON.stringify(["run:r1"]));
    storage.set("paperclip:inbox:last-tab", "unread");

    expect(Array.from(loadDismissedInboxItems())).toEqual(["run:r1"]);
    expect(loadLastInboxTab()).toBe("unread");
    expect(storage.get(DISMISSED_KEY)).toBe(JSON.stringify(["run:r1"]));
    expect(storage.get(INBOX_LAST_TAB_KEY)).toBe("unread");

    saveDismissedInboxItems(new Set(["run:r2"]));
    saveLastInboxTab("all");
    expect(storage.has("paperclip:inbox:dismissed")).toBe(false);
    expect(storage.has("paperclip:inbox:last-tab")).toBe(false);
  });
});
