import { describe, expect, it } from "vitest";
import {
  dedupPromptSections,
  type PromptSection,
} from "../services/prompt-section-deduper.js";

function section(id: string, heading: string, body: string): PromptSection {
  return { id, heading, body };
}

describe("dedupPromptSections", () => {
  it("returns an empty result for empty input", () => {
    expect(dedupPromptSections([])).toEqual({
      kept: [],
      droppedIds: [],
      duplicateCount: 0,
      savedChars: 0,
    });
  });

  it("passes unique sections through in their original order", () => {
    const sections = [
      section("intro", "Intro", "Welcome"),
      section("rules", "Rules", "Follow the contract"),
      section("context", "Context", "Company state"),
    ];

    expect(dedupPromptSections(sections)).toEqual({
      kept: sections,
      droppedIds: [],
      duplicateCount: 0,
      savedChars: 0,
    });
  });

  it("keeps the first occurrence by default and with an explicit first policy", () => {
    const sections = [
      section("first-copy", "Rules", "Use the shared contract"),
      section("unique", "Context", "Company state"),
      section("second-copy", "Rules", "Use the shared contract"),
    ];
    const expected = {
      kept: [sections[0], sections[1]],
      droppedIds: ["second-copy"],
      duplicateCount: 1,
      savedChars: "Rules".length + "Use the shared contract".length,
    };

    expect(dedupPromptSections(sections)).toEqual(expected);
    expect(dedupPromptSections(sections, { keepPolicy: "first" })).toEqual(expected);
  });

  it("keeps the latest occurrence in original relative order when keepPolicy is last", () => {
    const sections = [
      section("first-copy", "Rules", "Use the shared contract"),
      section("unique", "Context", "Company state"),
      section("second-copy", "Rules", "Use the shared contract"),
    ];

    expect(dedupPromptSections(sections, { keepPolicy: "last" })).toEqual({
      kept: [sections[1], sections[2]],
      droppedIds: ["first-copy"],
      duplicateCount: 1,
      savedChars: "Rules".length + "Use the shared contract".length,
    });
  });

  it("matches headings case-insensitively by default and case-sensitively when disabled", () => {
    const sections = [
      section("upper", "Context", "Company state"),
      section("lower", "context", "Company state"),
    ];

    expect(dedupPromptSections(sections)).toEqual({
      kept: [sections[0]],
      droppedIds: ["lower"],
      duplicateCount: 1,
      savedChars: "context".length + "Company state".length,
    });
    expect(dedupPromptSections(sections, { caseInsensitiveHeading: true })).toEqual(
      dedupPromptSections(sections),
    );
    expect(dedupPromptSections(sections, { caseInsensitiveHeading: false })).toEqual({
      kept: sections,
      droppedIds: [],
      duplicateCount: 0,
      savedChars: 0,
    });
  });

  it("normalizes heading and body whitespace before matching duplicates", () => {
    const sections = [
      section("spaced", "  System   Rules  ", "  line   one\n\tline two  "),
      section("compact", "System Rules", "line one line two"),
    ];

    expect(dedupPromptSections(sections)).toEqual({
      kept: [sections[0]],
      droppedIds: ["compact"],
      duplicateCount: 1,
      savedChars: "System Rules".length + "line one line two".length,
    });
  });

  it("reports duplicateCount and savedChars from every dropped original section", () => {
    const sections = [
      section("alpha-kept", "Alpha", "one"),
      section("beta-kept", "Beta", "two"),
      section("alpha-drop-1", "alpha", "one"),
      section("beta-drop", "Beta", "two"),
      section("alpha-drop-2", "ALPHA", "one"),
    ];
    const result = dedupPromptSections(sections);

    expect(result.kept).toEqual([sections[0], sections[1]]);
    expect(result.droppedIds).toEqual(["alpha-drop-1", "beta-drop", "alpha-drop-2"]);
    expect(result.duplicateCount).toBe(3);
    expect(result.savedChars).toBe(
      ("alpha".length + "one".length)
        + ("Beta".length + "two".length)
        + ("ALPHA".length + "one".length),
    );
  });
});
