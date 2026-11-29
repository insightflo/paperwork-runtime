import { describe, expect, it } from "vitest";
import { compactJsonPayload } from "../services/json-payload-compactor.js";

describe("compactJsonPayload", () => {
  it("minifies pretty-printed JSON without removing fields by default", () => {
    const raw = `{
  "name": "paperclip",
  "enabled": true,
  "nested": {
    "count": 2,
    "nullable": null,
    "emptyText": "",
    "emptyObject": {},
    "emptyArray": []
  }
}`;
    const expectedText =
      '{"name":"paperclip","enabled":true,"nested":{"count":2,"nullable":null,"emptyText":"","emptyObject":{},"emptyArray":[]}}';

    const result = compactJsonPayload(raw);

    expect(result).toEqual({
      text: expectedText,
      validJson: true,
      compacted: true,
      removedFields: 0,
      charsSaved: raw.length - expectedText.length,
    });
  });

  it("passes invalid JSON through unchanged", () => {
    const raw = "not valid json {";

    const result = compactJsonPayload(raw, {
      stripNulls: true,
      stripEmptyStrings: true,
      stripEmptyContainers: true,
    });

    expect(result).toEqual({
      text: raw,
      validJson: false,
      compacted: false,
      removedFields: 0,
      charsSaved: 0,
    });
  });

  it("strips null object properties recursively while preserving null array elements", () => {
    const raw =
      '{"keep":1,"drop":null,"nested":{"drop":null,"keep":true},"items":[{"drop":null,"keep":"x"},null]}';

    const result = compactJsonPayload(raw, { stripNulls: true });

    expect(result.text).toBe('{"keep":1,"nested":{"keep":true},"items":[{"keep":"x"},null]}');
    expect(result.validJson).toBe(true);
    expect(result.removedFields).toBe(3);
  });

  it("strips empty-string object properties recursively while preserving empty-string array elements", () => {
    const raw =
      '{"keep":"text","drop":"","nested":{"drop":"","keep":"value"},"items":[{"drop":"","keep":"x"},""]}';

    const result = compactJsonPayload(raw, { stripEmptyStrings: true });

    expect(result.text).toBe('{"keep":"text","nested":{"keep":"value"},"items":[{"keep":"x"},""]}');
    expect(result.validJson).toBe(true);
    expect(result.removedFields).toBe(3);
  });

  it("strips empty containers, including parents emptied by child stripping", () => {
    const raw =
      '{"dropEmptyObject":{},"dropEmptyArray":[],"nested":{"child":null},"keep":{"value":1},"arrayOfEmpties":[{}]}';

    const result = compactJsonPayload(raw, {
      stripNulls: true,
      stripEmptyContainers: true,
    });

    expect(result.text).toBe('{"keep":{"value":1},"arrayOfEmpties":[{}]}');
    expect(result.removedFields).toBe(4);
  });

  it("preserves array positions and container elements while pruning objects inside arrays", () => {
    const raw = '{"items":[null,"",{},[],{"drop":null,"keep":1}]}';

    const result = compactJsonPayload(raw, {
      stripNulls: true,
      stripEmptyStrings: true,
      stripEmptyContainers: true,
    });

    expect(result.text).toBe('{"items":[null,"",{},[],{"keep":1}]}');
    expect(result.removedFields).toBe(1);
  });

  it("reports charsSaved and removedFields for pruned minified output", () => {
    const raw = '{ "dropNull": null, "dropEmpty": "", "keep": 1 }';
    const expectedText = '{"keep":1}';

    const result = compactJsonPayload(raw, {
      stripNulls: true,
      stripEmptyStrings: true,
    });

    expect(result.text).toBe(expectedText);
    expect(result.compacted).toBe(true);
    expect(result.removedFields).toBe(2);
    expect(result.charsSaved).toBe(raw.length - expectedText.length);
  });

  it("reports zero charsSaved and uncompacted when minified JSON is unchanged", () => {
    const raw = '{"keep":1}';

    const result = compactJsonPayload(raw);

    expect(result).toEqual({
      text: raw,
      validJson: true,
      compacted: false,
      removedFields: 0,
      charsSaved: 0,
    });
  });
});
