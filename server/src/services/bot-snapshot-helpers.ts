import type { BotPendingApprovalRecord } from "./bot-terminal-channel.js";

export type BotSnapshotApproval = BotPendingApprovalRecord & { toOwnerUserId: string | null };

type SnapshotBotRow = { id: string; ownerUserId: string | null };

export function projectSnapshotApprovals(
  pendingApprovals: readonly BotPendingApprovalRecord[],
  botRows: readonly SnapshotBotRow[],
): BotSnapshotApproval[] {
  const ownersByBotId = new Map(botRows.map((bot) => [bot.id, bot.ownerUserId ?? null]));
  return pendingApprovals.map((approval) => {
    const explicitOwnerUserId = approval.payload.toOwnerUserId;
    const botId = approval.payload.botId;
    return {
      ...approval.payload,
      ...approval,
      toOwnerUserId: typeof explicitOwnerUserId === "string"
        ? explicitOwnerUserId
        : typeof botId === "string"
          ? ownersByBotId.get(botId) ?? null
          : null,
    };
  });
}
