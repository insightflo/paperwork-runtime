import { describe, expect, it } from "vitest";
import { redactLargeBase64Blobs } from "../services/base64-blob-redactor.js";

describe("redactLargeBase64Blobs", () => {
  it("leaves short base64-like text untouched", () => {
    const input = "token abc123+/= short";

    const result = redactLargeBase64Blobs(input);

    expect(result).toEqual({
      text: input,
      dataUrisRedacted: 0,
      rawBlobsRedacted: 0,
      charsSaved: 0,
    });
  });

  it("redacts a large data URI while preserving its mime type", () => {
    const payload = "A".repeat(160);
    const input = `before data:image/png;base64,${payload} after`;

    const result = redactLargeBase64Blobs(input);

    expect(result.text).toBe("before data:image/png;base64,[omitted:160chars] after");
    expect(result.dataUrisRedacted).toBe(1);
    expect(result.rawBlobsRedacted).toBe(0);
  });

  it("redacts a large standalone base64 blob", () => {
    const blob = "aB3+/".repeat(30);
    const input = `before ${blob} after`;

    const result = redactLargeBase64Blobs(input);

    expect(blob).toHaveLength(150);
    expect(result.text).toBe("before [base64-omitted:150chars] after");
    expect(result.dataUrisRedacted).toBe(0);
    expect(result.rawBlobsRedacted).toBe(1);
  });

  it("does not redact a long alphabetic-only string", () => {
    const input = `before ${"a".repeat(256)} after`;

    const result = redactLargeBase64Blobs(input);

    expect(result.text).toBe(input);
    expect(result.dataUrisRedacted).toBe(0);
    expect(result.rawBlobsRedacted).toBe(0);
    expect(result.charsSaved).toBe(0);
  });

  it("leaves data URIs untouched when redactDataUris is false", () => {
    const payload = "A".repeat(160);
    const input = `before data:image/png;base64,${payload} after`;

    const result = redactLargeBase64Blobs(input, { redactDataUris: false });

    expect(result.text).toBe(input);
    expect(result.dataUrisRedacted).toBe(0);
    expect(result.rawBlobsRedacted).toBe(0);
    expect(result.charsSaved).toBe(0);
  });

  it("uses a custom minBlobChars threshold", () => {
    const blob = "ab12".repeat(10);
    const input = `before ${blob} after`;

    const defaultResult = redactLargeBase64Blobs(input);
    const result = redactLargeBase64Blobs(input, { minBlobChars: 40 });

    expect(blob).toHaveLength(40);
    expect(defaultResult.text).toBe(input);
    expect(result.text).toBe("before [base64-omitted:40chars] after");
    expect(result.rawBlobsRedacted).toBe(1);
  });

  it("reports charsSaved as the exact input length reduction", () => {
    const payload = "A".repeat(160);
    const input = `before data:image/png;base64,${payload} after`;

    const result = redactLargeBase64Blobs(input);

    expect(result.text).toBe("before data:image/png;base64,[omitted:160chars] after");
    expect(result.charsSaved).toBe(142);
    expect(result.charsSaved).toBe(input.length - result.text.length);
  });
});
