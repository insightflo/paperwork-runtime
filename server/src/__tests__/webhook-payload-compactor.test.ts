import { describe, expect, it } from "vitest";
import { compactWebhookPayload } from "../services/webhook-payload-compactor.js";

function asRecord(value: unknown): Record<string, unknown> {
  return value as Record<string, unknown>;
}

describe("compactWebhookPayload", () => {
  it("drops GitHub-style URL noise while preserving html_url and truncating a long PR body", () => {
    const input = {
      action: "opened",
      pull_request: {
        html_url: "https://github.com/paperclipai/paperclip/pull/42",
        body: "x".repeat(500),
        user: {
          html_url: "https://github.com/octocat",
          followers_url: "https://api.github.com/users/octocat/followers",
          gists_url: "https://api.github.com/users/octocat/gists{/gist_id}",
        },
        _links: {
          html: { href: "https://github.com/paperclipai/paperclip/pull/42" },
        },
      },
    };
    const inputSnapshot = JSON.stringify(input);

    const result = compactWebhookPayload(input);
    const output = asRecord(result.value);
    const pullRequest = asRecord(output.pull_request);
    const user = asRecord(pullRequest.user);
    const body = pullRequest.body;

    expect(JSON.stringify(input)).toBe(inputSnapshot);
    expect(pullRequest.html_url).toBe("https://github.com/paperclipai/paperclip/pull/42");
    expect(user.html_url).toBe("https://github.com/octocat");
    expect("followers_url" in user).toBe(false);
    expect("gists_url" in user).toBe(false);
    expect("_links" in pullRequest).toBe(false);
    expect(body).toBe(`${"x".repeat(386)}...[truncated]`);
    expect(body).toHaveLength(400);
    expect(asRecord(result.value)).not.toBe(input);
    expect(result).toMatchObject({
      droppedKeys: 3,
      truncatedStrings: 1,
    });
    expect(result.charsSaved).toBeGreaterThan(0);
  });

  it("caps objects and arrays deeper than maxDepth", () => {
    const input = {
      level1: {
        level2: {
          level3: { value: "deep" },
        },
      },
      list: [[["deep"]]],
    };

    const result = compactWebhookPayload(input, { maxDepth: 2 });

    expect(result.value).toEqual({
      level1: {
        level2: "[max-depth]",
      },
      list: ["[max-depth]"],
    });
  });

  it("replaces circular references without recursing forever and reports zero charsSaved", () => {
    const input: { name: string; self?: unknown } = { name: "root" };
    input.self = input;

    const result = compactWebhookPayload(input);

    expect(result.value).toEqual({
      name: "root",
      self: "[circular]",
    });
    expect(result.charsSaved).toBe(0);
  });

  it("retains URL-suffixed keys and _links when dropUrlSuffixKeys is false", () => {
    const input = {
      followers_url: "https://api.github.com/users/octocat/followers",
      _links: { self: "https://api.github.com/repos/paperclipai/paperclip" },
      nested: { gists_url: "https://api.github.com/users/octocat/gists{/gist_id}" },
    };

    const result = compactWebhookPayload(input, { dropUrlSuffixKeys: false });

    expect(result.value).toEqual(input);
    expect(result.value).not.toBe(input);
    expect(result.droppedKeys).toBe(0);
    expect(result.charsSaved).toBe(0);
  });

  it("uses custom keepUrlKeys case-insensitively instead of the defaults", () => {
    const result = compactWebhookPayload(
      {
        Avatar_URL: "https://github.com/images/octocat.png",
        html_url: "https://github.com/octocat",
      },
      { keepUrlKeys: ["avatar_url"] },
    );

    expect(result.value).toEqual({
      Avatar_URL: "https://github.com/images/octocat.png",
    });
    expect(result.droppedKeys).toBe(1);
  });

  it("hard slices long strings when maxStringChars is shorter than the truncation suffix", () => {
    const result = compactWebhookPayload("abcdefghijklmnopqrstuvwxyz", { maxStringChars: 7 });

    expect(result.value).toBe("abcdefg");
    expect(result.truncatedStrings).toBe(1);
    expect(result.charsSaved).toBe(19);
  });

  it("passes primitives through unchanged", () => {
    const primitives: unknown[] = [null, false, true, 0, 42.5, Number.NaN, "short", undefined];

    for (const primitive of primitives) {
      const result = compactWebhookPayload(primitive);

      expect(result.value).toBe(primitive);
      expect(result).toMatchObject({
        droppedKeys: 0,
        truncatedStrings: 0,
        charsSaved: 0,
      });
    }
  });

  it("sanitizes negative, NaN, and infinite limits cleanly", () => {
    const negative = compactWebhookPayload({ text: "abcdef" }, { maxStringChars: -2 });

    expect(negative.value).toEqual({ text: "" });
    expect(negative.truncatedStrings).toBe(1);

    const fallback = compactWebhookPayload(
      {
        text: "abcdef",
        nested: { child: { leaf: "ok" } },
      },
      { maxStringChars: Number.NaN, maxDepth: Number.POSITIVE_INFINITY },
    );

    expect(fallback.value).toEqual({
      text: "abcdef",
      nested: { child: { leaf: "ok" } },
    });
    expect(fallback.truncatedStrings).toBe(0);
  });
});
