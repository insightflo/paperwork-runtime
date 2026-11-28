import { describe, expect, it } from "vitest";
import { planContextWindowAllocation } from "../services/context-window-planner.js";

describe("planContextWindowAllocation", () => {
  it("allocates every section in full when all content fits", () => {
    const plan = planContextWindowAllocation([
      { name: "system", content: "abcd", priority: 1 },
      { name: "memory", content: "efgh", priority: 5 },
    ], 10);

    expect(plan).toEqual({
      sections: [
        {
          name: "system",
          content: "abcd",
          originalChars: 4,
          allocatedChars: 4,
          truncated: false,
          dropped: false,
        },
        {
          name: "memory",
          content: "efgh",
          originalChars: 4,
          allocatedChars: 4,
          truncated: false,
          dropped: false,
        },
      ],
      totalAllocatedChars: 8,
      totalDroppedChars: 0,
      remainingChars: 2,
    });
  });

  it("uses priority order for partial truncation and drops sections after budget exhaustion", () => {
    const plan = planContextWindowAllocation([
      { name: "low", content: "0123456789", priority: 9 },
      { name: "urgent", content: "abcdef", priority: 1 },
      { name: "middle", content: "wxyz", priority: 5 },
    ], 8);

    expect(plan.sections).toEqual([
      {
        name: "low",
        content: "",
        originalChars: 10,
        allocatedChars: 0,
        truncated: false,
        dropped: true,
      },
      {
        name: "urgent",
        content: "abcdef",
        originalChars: 6,
        allocatedChars: 6,
        truncated: false,
        dropped: false,
      },
      {
        name: "middle",
        content: "wx",
        originalChars: 4,
        allocatedChars: 2,
        truncated: true,
        dropped: false,
      },
    ]);
    expect(plan.totalAllocatedChars).toBe(8);
    expect(plan.totalDroppedChars).toBe(10);
    expect(plan.remainingChars).toBe(0);
  });

  it("gives required sections precedence over lower-numbered optional priorities", () => {
    const plan = planContextWindowAllocation([
      { name: "optional-high-priority", content: "oooo", priority: 1 },
      { name: "required-low-priority", content: "rr", priority: 99, required: true },
    ], 2);

    expect(plan.sections[0]).toMatchObject({
      name: "optional-high-priority",
      content: "",
      allocatedChars: 0,
      dropped: true,
    });
    expect(plan.sections[1]).toMatchObject({
      name: "required-low-priority",
      content: "rr",
      allocatedChars: 2,
      dropped: false,
      truncated: false,
    });
    expect(plan.totalAllocatedChars).toBe(2);
    expect(plan.totalDroppedChars).toBe(4);
  });

  it("restores sections to their original input order", () => {
    const plan = planContextWindowAllocation([
      { name: "third-by-priority", content: "c", priority: 3 },
      { name: "first-by-priority", content: "a", priority: 1 },
      { name: "second-by-priority", content: "b", priority: 2 },
    ], 3);

    expect(plan.sections.map((section) => section.name)).toEqual([
      "third-by-priority",
      "first-by-priority",
      "second-by-priority",
    ]);
  });

  it("treats zero, negative, and NaN maxChars as no budget", () => {
    for (const maxChars of [0, -25, Number.NaN]) {
      const plan = planContextWindowAllocation([
        { name: "context", content: "abc", priority: 1 },
      ], maxChars);

      expect(plan.sections).toEqual([
        {
          name: "context",
          content: "",
          originalChars: 3,
          allocatedChars: 0,
          truncated: false,
          dropped: true,
        },
      ]);
      expect(plan.totalAllocatedChars).toBe(0);
      expect(plan.totalDroppedChars).toBe(3);
      expect(plan.remainingChars).toBe(0);
    }
  });

  it("floors positive fractional maxChars before allocating", () => {
    const plan = planContextWindowAllocation([
      { name: "context", content: "abcdef", priority: 1 },
    ], 3.9);

    expect(plan.sections[0]).toMatchObject({
      content: "abc",
      allocatedChars: 3,
      truncated: true,
      dropped: false,
    });
    expect(plan.remainingChars).toBe(0);
  });
});
