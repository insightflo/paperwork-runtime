import { describe, expect, it } from "vitest";
import { compactMarkdownTables } from "../services/markdown-table-compactor.js";

describe("compactMarkdownTables", () => {
  it("compacts heavily padded GFM table rows", () => {
    const input = [
      "|   Name    |        Role        |",
      "| --------- | ------------------ |",
      "|   Alice   |      Administrator |",
    ].join("\n");

    const result = compactMarkdownTables(input);

    expect(result.text).toBe(
      ["| Name | Role |", "|---|---|", "| Alice | Administrator |"].join("\n"),
    );
    expect(result.compactedRows).toBe(3);
    expect(result.charsSaved).toBe(input.length - result.text.length);
  });

  it("preserves separator alignment while minimizing marker runs", () => {
    const input = "| :--------- | ----------: | :--------: | ------- |";

    const result = compactMarkdownTables(input);

    expect(result.text).toBe("|:---|---:|:---:|---|");
    expect(result.compactedRows).toBe(1);
  });

  it("leaves tables inside fenced code blocks untouched", () => {
    const fencedTable = ["|  alpha  |  beta  |", "| ------- | ------- |"].join("\n");
    const input = ["```markdown", fencedTable, "```", "|  live  |  table  |"].join("\n");

    const result = compactMarkdownTables(input);

    expect(result.text).toBe(["```markdown", fencedTable, "```", "| live | table |"].join("\n"));
    expect(result.compactedRows).toBe(1);
  });

  it("does not split cells on escaped pipes", () => {
    const input = "|  a \\| b  |  c  |";

    const result = compactMarkdownTables(input);

    expect(result.text).toBe("| a \\| b | c |");
    expect(result.compactedRows).toBe(1);
  });

  it("normalizes CRLF line endings before compacting", () => {
    const input = "before\r\n|  a  |  b  |\r\n| ----- | ----- |\r\nafter\r\n";

    const result = compactMarkdownTables(input);

    expect(result.text).toBe("before\n| a | b |\n|---|---|\nafter\n");
    expect(result.compactedRows).toBe(2);
    expect(result.charsSaved).toBe(Math.max(0, input.length - result.text.length));
  });

  it("passes non-table prose through unchanged", () => {
    const input = [
      "Prose with | pipes but no outer table.",
      "| not closed",
      "not a table |",
      "",
      "End.",
    ].join("\n");

    const result = compactMarkdownTables(input);

    expect(result).toEqual({
      text: input,
      compactedRows: 0,
      charsSaved: 0,
    });
  });
});
