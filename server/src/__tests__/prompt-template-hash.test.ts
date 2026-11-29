import { describe, expect, it } from "vitest";

import { fingerprintPromptTemplate } from "../services/prompt-template-hash.js";

describe("fingerprintPromptTemplate", () => {
  it("returns identical fingerprints for CRLF and LF line endings", () => {
    const lf = fingerprintPromptTemplate("alpha {{agent.name}}\nbeta\nfinal");
    const crlf = fingerprintPromptTemplate("alpha {{agent.name}}\r\nbeta\r\nfinal");

    expect(crlf).toEqual(lf);
  });

  it("returns identical fingerprints when only trailing whitespace differs", () => {
    const clean = fingerprintPromptTemplate("alpha {{agent.name}}\nbeta\nfinal");
    const padded = fingerprintPromptTemplate("alpha {{agent.name}}  \t\nbeta\t\t\nfinal   ");

    expect(padded).toEqual(clean);
  });

  it("collapses runs of three or more blank-line newline separators to two", () => {
    const compact = fingerprintPromptTemplate("alpha\n\nbeta");
    const expansive = fingerprintPromptTemplate("alpha\n\n\n\n\nbeta");

    expect(expansive).toEqual(compact);
    expect(compact.normalizedChars).toBe("alpha\n\nbeta".length);
  });

  it("collapses whitespace-only lines before applying blank-line collapsing", () => {
    const compact = fingerprintPromptTemplate("alpha\n\nbeta");
    const whitespacePadded = fingerprintPromptTemplate("alpha\n   \n\t\n   \nbeta");

    expect(whitespacePadded).toEqual(compact);
  });

  it("counts repeated and whitespace-padded template placeholders", () => {
    const result = fingerprintPromptTemplate(
      "hello {{agent.name}}\nuse {{taskId}} twice {{ taskId }} and {{context.note}}",
    );

    expect(result.placeholderCount).toBe(4);
  });

  it("changes the hash when durable template content changes", () => {
    const base = fingerprintPromptTemplate("follow the alpha workflow {{taskId}}");
    const changed = fingerprintPromptTemplate("follow the omega workflow {{taskId}}");

    expect(changed.hash).not.toBe(base.hash);
    expect(changed.normalizedChars).toBe(base.normalizedChars);
  });

  it("returns a deterministic sixteen-character sha256 prefix and normalized character count", () => {
    const input = "alpha  \r\n{{agent.name}}\r\n\r\nbeta";
    const first = fingerprintPromptTemplate(input);
    const second = fingerprintPromptTemplate(input);

    expect(first).toEqual(second);
    expect(first.hash).toBe("ae55f1d538e90d0f");
    expect(first.normalizedChars).toBe("alpha\n{{agent.name}}\n\nbeta".length);
    expect(first.placeholderCount).toBe(1);
  });
});
