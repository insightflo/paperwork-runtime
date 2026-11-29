export type CompactableMessage = {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  name?: string;
};

export type MessageRoleCompactionResult = {
  messages: CompactableMessage[];
  originalCount: number;
  compactedCount: number;
  mergedCount: number;
  estimatedOverheadTokensSaved: number;
};

const DEFAULT_SEPARATOR = "\n\n";
const DEFAULT_MERGE_ROLES: readonly CompactableMessage["role"][] = ["system", "user"];
const DEFAULT_PER_MESSAGE_OVERHEAD_TOKENS = 4;

function sanitizePerMessageOverheadTokens(value: number | undefined): number {
  if (value === undefined) return DEFAULT_PER_MESSAGE_OVERHEAD_TOKENS;
  if (!Number.isFinite(value) || value <= 0) return 0;
  return value;
}

function isEmptyContent(content: string): boolean {
  return content.trim().length === 0;
}

function joinMessageContents(previous: string, current: string, separator: string): string {
  if (isEmptyContent(previous)) return current;
  if (isEmptyContent(current)) return previous;
  return `${previous}${separator}${current}`;
}

export function compactConsecutiveRoleMessages(
  messages: readonly CompactableMessage[],
  options: {
    separator?: string;
    mergeRoles?: readonly CompactableMessage["role"][];
    perMessageOverheadTokens?: number;
  } = {},
): MessageRoleCompactionResult {
  const separator = options.separator ?? DEFAULT_SEPARATOR;
  const mergeRoles = new Set<CompactableMessage["role"]>(options.mergeRoles ?? DEFAULT_MERGE_ROLES);
  const sanitizedOverhead = sanitizePerMessageOverheadTokens(options.perMessageOverheadTokens);
  const compactedMessages: CompactableMessage[] = [];

  for (const message of messages) {
    const previous = compactedMessages[compactedMessages.length - 1];
    const canMerge =
      previous !== undefined &&
      previous.role === message.role &&
      mergeRoles.has(message.role) &&
      (previous.name ?? "") === (message.name ?? "");

    if (!canMerge) {
      compactedMessages.push({ ...message });
      continue;
    }

    compactedMessages[compactedMessages.length - 1] = {
      ...previous,
      content: joinMessageContents(previous.content, message.content, separator),
    };
  }

  const originalCount = messages.length;
  const compactedCount = compactedMessages.length;
  const mergedCount = originalCount - compactedCount;

  return {
    messages: compactedMessages,
    originalCount,
    compactedCount,
    mergedCount,
    estimatedOverheadTokensSaved: mergedCount * sanitizedOverhead,
  };
}
