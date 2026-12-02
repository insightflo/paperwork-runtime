import { eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { issueComments, issues } from "@paperclipai/db";
import { withMissionIssueWriteTransaction } from "./missions/mission-issue-write-fence.js";

type MissionIssueWriteTx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** Insert a comment and touch its issue under the mission closeout fence. */
export async function insertMissionFencedIssueComment(
  dbOrTx: Db | MissionIssueWriteTx,
  input: {
    issue: { id: string; companyId: string; missionId: string | null };
    body: string;
    authorAgentId?: string | null;
    authorUserId?: string | null;
    allowTerminalClose?: boolean;
  },
) {
  return withMissionIssueWriteTransaction(dbOrTx, input.issue.companyId, [input.issue.missionId], async (tx) => {
    const [comment] = await tx
      .insert(issueComments)
      .values({
        companyId: input.issue.companyId,
        issueId: input.issue.id,
        authorAgentId: input.authorAgentId ?? null,
        authorUserId: input.authorUserId ?? null,
        body: input.body,
      })
      .returning();
    await tx.update(issues).set({ updatedAt: new Date() }).where(eq(issues.id, input.issue.id));
    return comment;
  }, { allowTerminalClose: input.allowTerminalClose === true });
}
