import { eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { issueComments, issues } from "@paperclipai/db";
import { withMissionIssueWriteTransaction } from "./mission-issue-write-fence.js";

type MissionIssueWriteTx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** Restore oversight work only while the mission survives the closeout-fence revalidation. */
export async function reopenMissionOversightIssueWithFence(
  dbOrTx: Db | MissionIssueWriteTx,
  input: {
    mission: { id: string; companyId: string; ownerAgentId: string | null; status: string };
    existing: { id: string; status: string };
  },
) {
  const now = new Date();
  return withMissionIssueWriteTransaction(dbOrTx, input.mission.companyId, [input.mission.id], async (tx) => {
    await tx.update(issues).set({
      status: "todo", assigneeAgentId: input.mission.ownerAgentId, checkoutRunId: null,
      executionRunId: null, executionAgentNameKey: null, executionLockedAt: null,
      completedAt: null, cancelledAt: null, updatedAt: now,
    }).where(eq(issues.id, input.existing.id));
    await tx.insert(issueComments).values({
      companyId: input.mission.companyId,
      issueId: input.existing.id,
      authorAgentId: input.mission.ownerAgentId,
      body: [
        "## Mission oversight restored",
        `- mission status: \`${input.mission.status}\``,
        "- policy: mission oversight remains open until the mission is completed or cancelled.",
        `- previous issue status: \`${input.existing.status}\``,
      ].join("\n"),
    });
    return now;
  });
}
