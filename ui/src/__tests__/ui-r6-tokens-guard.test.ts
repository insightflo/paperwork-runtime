import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const UI_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const TOKENS_CSS_PATH = "src/styles/paperwork-tokens.css";

const GUARDED_PAGES = [
  { relPath: "src/pages/Auth.tsx", maxLines: 294 },
  { relPath: "src/pages/InviteLanding.tsx", maxLines: 376 },
  { relPath: "src/pages/CliAuth.tsx", maxLines: 294 },
  { relPath: "src/pages/BoardClaim.tsx", maxLines: 219 },
] as const;

const ENTERPRISE_BOTS_GUARDED = [
  { relPath: "src/pages/EnterpriseBots.tsx", maxLines: 450, requireFullSurface: true },
  { relPath: "src/components/enterprise-bots/BotDetailPanel.tsx", maxLines: 250, requireFullSurface: false },
  { relPath: "src/components/enterprise-bots/TerminalDetailPanel.tsx", maxLines: 185, requireFullSurface: false },
  { relPath: "src/components/enterprise-bots/ChannelDetailPanel.tsx", maxLines: 150, requireFullSurface: false },
  { relPath: "src/components/enterprise-bots/EnterpriseBotModals.tsx", maxLines: 285, requireFullSurface: false },
  { relPath: "src/components/enterprise-bots/BotAuditAndTelemetryBar.tsx", maxLines: 195, requireFullSurface: true },
] as const;

const RAW_HEX_PATTERN = /(?<![\w-])#[0-9a-fA-F]{3,8}\b/g;
const SLATE_CLASS_PATTERN = /\bslate-[a-z0-9-/[\].]*/g;
const TOKEN_REF_PATTERN = /var\((--pw-token-[a-z0-9-]+)\)/g;
const REQUIRED_SEMANTIC_CLASSES = [
  "bg-card",
  "border-border",
  "text-foreground",
  "text-muted-foreground",
  "bg-primary",
] as const;

function readUiSource(relPath: string): string {
  return readFileSync(resolve(UI_ROOT, relPath), "utf8");
}

function collectDeclaredTokens(): Set<string> {
  const css = readUiSource(TOKENS_CSS_PATH);
  const declared = new Set<string>();
  for (const match of css.matchAll(/(--pw-token-[a-z0-9-]+)\s*:/g)) {
    declared.add(match[1]);
  }
  return declared;
}

function countLines(source: string): number {
  return source.split("\n").length - (source.endsWith("\n") ? 1 : 0);
}

describe("UI Round 6 warm-paper semantic token guard (Auth, InviteLanding, CliAuth, BoardClaim)", () => {
  const declaredTokens = collectDeclaredTokens();

  it("loads declared --pw-token-* tokens from paperwork-tokens.css", () => {
    expect(declaredTokens.size).toBeGreaterThan(0);
  });

  describe.each(GUARDED_PAGES)("$relPath", ({ relPath, maxLines }) => {
    const source = readUiSource(relPath);

    it("contains zero raw hex color literals", () => {
      const hexMatches = source.match(RAW_HEX_PATTERN) ?? [];
      expect(hexMatches).toEqual([]);
    });

    it("contains zero slate-* utility classes", () => {
      const slateMatches = source.match(SLATE_CLASS_PATTERN) ?? [];
      expect(slateMatches).toEqual([]);
    });

    it("references only declared --pw-token-* custom properties", () => {
      const undeclared = [...source.matchAll(TOKEN_REF_PATTERN)]
        .map((match) => match[1])
        .filter((token) => !declaredTokens.has(token));
      expect(undeclared).toEqual([]);
    });

    it("uses Paperwork warm-paper semantic Tailwind surface and text tokens", () => {
      for (const tokenClass of REQUIRED_SEMANTIC_CLASSES) {
        expect(source).toContain(tokenClass);
      }
    });

    it(`stays within the ${maxLines}-line hygiene cap`, () => {
      expect(countLines(source)).toBeLessThanOrEqual(maxLines);
    });
  });

  describe.each(ENTERPRISE_BOTS_GUARDED)("EnterpriseBots Warm Paper guard: $relPath", ({ relPath, maxLines, requireFullSurface }) => {
    const source = readUiSource(relPath);

    it("contains zero raw hex color literals", () => {
      expect(source.match(RAW_HEX_PATTERN) ?? []).toEqual([]);
    });

    it("contains zero slate-* utility classes", () => {
      expect(source.match(SLATE_CLASS_PATTERN) ?? []).toEqual([]);
    });

    it("references only declared --pw-token-* custom properties", () => {
      const undeclared = [...source.matchAll(TOKEN_REF_PATTERN)]
        .map((match) => match[1])
        .filter((token) => !declaredTokens.has(token));
      expect(undeclared).toEqual([]);
    });

    it("uses Paperwork warm-paper semantic Tailwind tokens", () => {
      const required = requireFullSurface
        ? REQUIRED_SEMANTIC_CLASSES
        : (["border-border", "text-foreground"] as const);
      for (const tokenClass of required) expect(source).toContain(tokenClass);
    });

    it(`stays within the ${maxLines}-line hygiene cap`, () => {
      expect(countLines(source)).toBeLessThanOrEqual(maxLines);
    });
  });
});
