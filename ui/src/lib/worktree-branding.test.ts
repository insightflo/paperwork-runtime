// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getWorktreeUiBranding } from "./worktree-branding";

function setMeta(name: string, content: string) {
  const meta = document.createElement("meta");
  meta.setAttribute("name", name);
  meta.setAttribute("content", content);
  document.head.append(meta);
}

beforeEach(() => {
  document.head.innerHTML = "";
});

afterEach(() => {
  document.head.innerHTML = "";
});

describe("getWorktreeUiBranding", () => {
  it("reads paperwork-worktree-* meta tags first", () => {
    setMeta("paperwork-worktree-enabled", "true");
    setMeta("paperwork-worktree-name", "feat-alpha");
    setMeta("paperwork-worktree-color", "#abc");
    setMeta("paperclip-worktree-name", "legacy-name");
    setMeta("paperclip-worktree-color", "#123456");

    expect(getWorktreeUiBranding()).toEqual({
      enabled: true,
      name: "feat-alpha",
      color: "#aabbcc",
      textColor: "#111827",
    });
  });

  it("falls back to legacy paperclip-worktree-* meta tags when primary tags are absent", () => {
    setMeta("paperclip-worktree-enabled", "true");
    setMeta("paperclip-worktree-name", "legacy-wt");
    setMeta("paperclip-worktree-color", "#0f172a");
    setMeta("paperclip-worktree-text-color", "#e2e8f0");

    expect(getWorktreeUiBranding()).toEqual({
      enabled: true,
      name: "legacy-wt",
      color: "#0f172a",
      textColor: "#e2e8f0",
    });
  });

  it("honors explicit false on paperwork-worktree-enabled over legacy true", () => {
    setMeta("paperwork-worktree-enabled", "false");
    setMeta("paperclip-worktree-enabled", "true");
    setMeta("paperclip-worktree-name", "legacy-wt");
    setMeta("paperclip-worktree-color", "#0f172a");

    expect(getWorktreeUiBranding()).toBeNull();
  });
});
