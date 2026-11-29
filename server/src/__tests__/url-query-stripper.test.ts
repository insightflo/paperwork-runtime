import { describe, expect, it } from "vitest";
import {
  DEFAULT_TRACKING_PARAMS,
  stripTrackingParamsFromUrls,
} from "../services/url-query-stripper.js";

describe("stripTrackingParamsFromUrls", () => {
  it("returns text without URLs unchanged", () => {
    const input = "There are no links in this text.";
    const result = stripTrackingParamsFromUrls(input);

    expect(result).toEqual({
      text: input,
      urlsScanned: 0,
      urlsModified: 0,
      paramsRemoved: 0,
      charsSaved: 0,
    });
  });

  it("exposes the default tracking parameter list", () => {
    expect(DEFAULT_TRACKING_PARAMS).toEqual([
      "utm_source",
      "utm_medium",
      "utm_campaign",
      "utm_term",
      "utm_content",
      "utm_id",
      "fbclid",
      "gclid",
      "mc_cid",
      "mc_eid",
      "igshid",
      "si",
    ]);
  });

  it("strips utm parameters and fbclid while keeping semantic query parameters", () => {
    const input = "Open https://example.com/search?q=test&utm_source=news&page=2&fbclid=abc now";
    const expectedText = "Open https://example.com/search?q=test&page=2 now";
    const result = stripTrackingParamsFromUrls(input);

    expect(result).toEqual({
      text: expectedText,
      urlsScanned: 1,
      urlsModified: 1,
      paramsRemoved: 2,
      charsSaved: input.length - expectedText.length,
    });
  });

  it("keeps trailing punctuation outside the URL", () => {
    const input = "See https://example.com/?utm_source=x.";
    const expectedText = "See https://example.com/.";
    const result = stripTrackingParamsFromUrls(input);

    expect(result).toEqual({
      text: expectedText,
      urlsScanned: 1,
      urlsModified: 1,
      paramsRemoved: 1,
      charsSaved: input.length - expectedText.length,
    });
  });

  it("applies extraParams and preserveParams case-insensitively", () => {
    const input = "https://example.com/?utm_source=x&sid=abc&utm_medium=email";
    const expectedText = "https://example.com/?utm_medium=email";
    const result = stripTrackingParamsFromUrls(input, {
      extraParams: ["SID"],
      preserveParams: ["UTM_MEDIUM"],
    });

    expect(result).toEqual({
      text: expectedText,
      urlsScanned: 1,
      urlsModified: 1,
      paramsRemoved: 2,
      charsSaved: input.length - expectedText.length,
    });
  });

  it("preserves URL fragments while removing tracking parameters", () => {
    const input = "https://example.com/path?utm_campaign=launch&q=x#section";
    const expectedText = "https://example.com/path?q=x#section";
    const result = stripTrackingParamsFromUrls(input);

    expect(result).toEqual({
      text: expectedText,
      urlsScanned: 1,
      urlsModified: 1,
      paramsRemoved: 1,
      charsSaved: input.length - expectedText.length,
    });
  });

  it("leaves malformed URL candidates untouched", () => {
    const input = "Broken https://% candidate";
    const result = stripTrackingParamsFromUrls(input);

    expect(result).toEqual({
      text: input,
      urlsScanned: 1,
      urlsModified: 0,
      paramsRemoved: 0,
      charsSaved: 0,
    });
  });

  it("does not modify URLs that have no removable tracking parameters", () => {
    const input = "https://example.com/search?q=test&page=2";
    const result = stripTrackingParamsFromUrls(input);

    expect(result).toEqual({
      text: input,
      urlsScanned: 1,
      urlsModified: 0,
      paramsRemoved: 0,
      charsSaved: 0,
    });
  });
});
