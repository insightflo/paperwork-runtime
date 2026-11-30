import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { issues } from "@paperclipai/db";
import { withMissionIssueWriteTransaction } from "./mission-issue-write-fence.js";

type MissionIssueWriteTx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** Link workflow/ancestor issues to a mission only inside that mission's closeout fence. */
export async function linkIssuesToMissionWithFence(
  dbOrTx: Db | MissionIssueWriteTx,
  input: { companyId: string; missionId: string; issueIds: string[] },
) {
  if (input.issueIds.length === 0) return;
  await withMissionIssueWriteTransaction(dbOrTx, input.companyId, [input.missionId], async (tx) => {
    await tx
      .update(issues)
      .set({ missionId: input.missionId, updatedAt: new Date() })
      .where(and(eq(issues.companyId, input.companyId), inArray(issues.id, input.issueIds)));
  });
}
