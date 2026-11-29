import { describe, expect, it } from "vitest";
import {
  DEFAULT_KEEP_LATEST_DRAFTS,
  pruneSupersededDraftRevisions,
  type ArtifactDraftRevision,
} from "../services/stale-draft-pruner.js";

function draft(
  input: Partial<ArtifactDraftRevision> & Pick<ArtifactDraftRevision, "id" | "groupKey" | "revision">,
): ArtifactDraftRevision {
  return { chars: 10, ...input };
}

describe("pruneSupersededDraftRevisions", () => {
  it("uses two latest drafts per group as the default keep count", () => {
    expect(DEFAULT_KEEP_LATEST_DRAFTS).toBe(2);
  });

  it("keeps the highest revisions in a single group and returns ids in original input order", () => {
    const result = pruneSupersededDraftRevisions([
      draft({ id: "c-third", groupKey: "group", revision: 3 }),
      draft({ id: "a-first", groupKey: "group", revision: 1 }),
      draft({ id: "b-second", groupKey: "group", revision: 2 }),
    ]);

    expect(result).toEqual({
      keptIds: ["c-third", "b-second"],
      prunedIds: ["a-first"],
      savedChars: 10,
    });
  });

  it("prunes each group independently when groups are interleaved", () => {
    const result = pruneSupersededDraftRevisions([
      draft({ id: "a-first", groupKey: "a", revision: 1 }),
      draft({ id: "b-third", groupKey: "b", revision: 3 }),
      draft({ id: "a-third", groupKey: "a", revision: 3 }),
      draft({ id: "b-first", groupKey: "b", revision: 1 }),
      draft({ id: "a-second", groupKey: "a", revision: 2 }),
      draft({ id: "b-second", groupKey: "b", revision: 2 }),
    ]);

    expect(result).toEqual({
      keptIds: ["b-third", "a-third", "a-second", "b-second"],
      prunedIds: ["a-first", "b-first"],
      savedChars: 20,
    });
  });

  it("preserves pinned drafts in addition to the latest non-pinned drafts", () => {
    const result = pruneSupersededDraftRevisions([
      draft({ id: "nonpinned-old", groupKey: "group", revision: 2 }),
      draft({ id: "newest", groupKey: "group", revision: 4 }),
      draft({ id: "pinned-old", groupKey: "group", revision: 1, pinned: true }),
      draft({ id: "middle", groupKey: "group", revision: 3 }),
    ]);

    expect(result).toEqual({
      keptIds: ["newest", "pinned-old", "middle"],
      prunedIds: ["nonpinned-old"],
      savedChars: 10,
    });
  });

  it("honors keepLatestPerGroup = 1", () => {
    const result = pruneSupersededDraftRevisions([
      draft({ id: "oldest", groupKey: "group", revision: 1 }),
      draft({ id: "newest", groupKey: "group", revision: 3 }),
      draft({ id: "middle", groupKey: "group", revision: 2 }),
    ], 1);

    expect(result).toEqual({
      keptIds: ["newest"],
      prunedIds: ["oldest", "middle"],
      savedChars: 20,
    });
  });

  it("breaks revision ties by ascending id before choosing what to keep", () => {
    const result = pruneSupersededDraftRevisions([
      draft({ id: "z-tie", groupKey: "group", revision: 2 }),
      draft({ id: "a-tie", groupKey: "group", revision: 2 }),
      draft({ id: "older", groupKey: "group", revision: 1 }),
    ], 1);

    expect(result).toEqual({
      keptIds: ["a-tie"],
      prunedIds: ["z-tie", "older"],
      savedChars: 20,
    });
  });

  it("sums only sanitized non-negative chars for pruned drafts", () => {
    const result = pruneSupersededDraftRevisions([
      draft({ id: "counted", groupKey: "group", revision: 4, chars: 12 }),
      draft({ id: "negative", groupKey: "group", revision: 3, chars: -4 }),
      draft({ id: "nan", groupKey: "group", revision: 2, chars: Number.NaN }),
      draft({ id: "infinite", groupKey: "group", revision: 1, chars: Number.POSITIVE_INFINITY }),
      draft({ id: "pinned", groupKey: "group", revision: 0, chars: 100, pinned: true }),
    ], 0);

    expect(result).toEqual({
      keptIds: ["pinned"],
      prunedIds: ["counted", "negative", "nan", "infinite"],
      savedChars: 12,
    });
  });

  it("returns an empty result for empty input", () => {
    expect(pruneSupersededDraftRevisions([])).toEqual({
      keptIds: [],
      prunedIds: [],
      savedChars: 0,
    });
  });
});
