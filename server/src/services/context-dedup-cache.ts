import { createHash } from "node:crypto";

export interface ContextBlock {
  key: string;
  content: string;
  pinned?: boolean;
}

export interface DedupedContextBlock {
  key: string;
  content: string;
  sha256: string;
  deduplicated: boolean;
  savedChars: number;
}

export interface ContextDedupResult {
  blocks: DedupedContextBlock[];
  nextSeenHashes: Record<string, string>;
  totalSavedChars: number;
}

const DEDUP_MIN_CHARS = 80;

function hashContent(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

export function deduplicateContextBlocks(
  blocks: ContextBlock[],
  previousSeenHashes: Readonly<Record<string, string>>,
): ContextDedupResult {
  const nextSeenHashes: Record<string, string> = {};
  let totalSavedChars = 0;

  const dedupedBlocks = blocks.map((block): DedupedContextBlock => {
    const sha256 = hashContent(block.content);
    nextSeenHashes[block.key] = sha256;

    const canDeduplicate =
      !block.pinned &&
      previousSeenHashes[block.key] === sha256 &&
      block.content.length > DEDUP_MIN_CHARS;

    if (!canDeduplicate) {
      return {
        key: block.key,
        content: block.content,
        sha256,
        deduplicated: false,
        savedChars: 0,
      };
    }

    const replacement = `[unchanged: ${block.key} sha256=${sha256} (${block.content.length} chars)]`;
    if (replacement.length >= block.content.length) {
      return {
        key: block.key,
        content: block.content,
        sha256,
        deduplicated: false,
        savedChars: 0,
      };
    }

    const savedChars = block.content.length - replacement.length;
    totalSavedChars += savedChars;

    return {
      key: block.key,
      content: replacement,
      sha256,
      deduplicated: true,
      savedChars,
    };
  });

  return {
    blocks: dedupedBlocks,
    nextSeenHashes,
    totalSavedChars,
  };
}
