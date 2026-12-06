import { describe, expect, it } from "vitest";
import {
  applyCompanyPrefix,
  extractCompanyPrefixFromPath,
  isBoardPathWithoutPrefix,
  isGlobalPath,
  toCompanyRelativePath,
} from "./company-routes";

describe("company mission routes", () => {
  it("treats missions as a board route without a company prefix", () => {
    expect(isBoardPathWithoutPrefix("/missions")).toBe(true);
    expect(extractCompanyPrefixFromPath("/missions")).toBeNull();
  });

  it("does not classify retired /goals paths as board routes", () => {
    expect(isBoardPathWithoutPrefix("/goals")).toBe(false);
    expect(isBoardPathWithoutPrefix("/goals/goal-1")).toBe(false);
  });

  it("applies a company prefix to quality board navigation", () => {
    expect(isBoardPathWithoutPrefix("/quality")).toBe(true);
    expect(extractCompanyPrefixFromPath("/quality")).toBeNull();
    expect(applyCompanyPrefix("/quality", "RES")).toBe("/RES/quality");
  });

  it("converts company-prefixed plugin routes into company-relative paths", () => {
    expect(toCompanyRelativePath("/CMPA/tool-registry")).toBe("/tool-registry");
  });

  it("keeps global utility pages out of company-prefix extraction", () => {
    for (const path of ["/channel-config", "/channels", "/scheduler", "/worktree/rules", "/worktree/proposals"]) {
      expect(isGlobalPath(path)).toBe(true);
      expect(extractCompanyPrefixFromPath(path)).toBeNull();
      expect(applyCompanyPrefix(path, "CMPAA")).toBe(path);
    }
  });

  it("treats /channel-config as global without polluting board prefixes", () => {
    expect(extractCompanyPrefixFromPath("/channel-config")).toBeNull();
    expect(applyCompanyPrefix("/channel-config", "RES")).toBe("/channel-config");
    expect(toCompanyRelativePath("/channel-config")).toBe("/channel-config");
    expect(applyCompanyPrefix("/missions", "RES")).toBe("/RES/missions");
  });

  it("prefixes all newly registered board routes and extracts company prefix when prefixed", () => {
    for (const route of [
      "execution-workspaces/ws-1",
      "learning-review",
      "personal-endpoints",
      "workspace-primitives",
      "human-operator",
      "bots",
      "instructions",
      "workflows",
    ]) {
      expect(isGlobalPath(`/${route}`)).toBe(false);
      expect(isBoardPathWithoutPrefix(`/${route}`)).toBe(true);
      expect(extractCompanyPrefixFromPath(`/${route}`)).toBeNull();
      expect(applyCompanyPrefix(`/${route}`, "RES")).toBe(`/RES/${route}`);
      expect(extractCompanyPrefixFromPath(`/RES/${route}`)).toBe("RES");
    }
  });
});
