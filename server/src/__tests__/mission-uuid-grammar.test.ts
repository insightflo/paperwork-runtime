import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { operatorDecisions } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { expectNoCloseout, seedCloseoutMission, writeCard } from "./mission-superseded-plan-closeout.fixture.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skipping UUID grammar tests: ${support.reason ?? "unsupported host"}`);
let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
beforeAll(async () => { tempDb = await startEmbeddedPostgresTestDatabase("mission-uuid-grammar-"); }, 60_000);
afterAll(async () => { await tempDb?.cleanup(); });

function nonstandardHyphens(uuid: string) {
  const compact = uuid.replace(/-/g, "");
  return `${compact.slice(0, 2)}-${compact.slice(2)}`;
}

describeDb("one mission UUID grammar", () => {
  it("canonicalizes a nonstandard-hyphen producer link and the closeout veto sees it", async () => {
    const seed = await seedCloseoutMission(tempDb!.connectionString);
    const spelling = nonstandardHyphens(seed.missionId);
    const requestKey = `uuid-grammar-${seed.missionId}`;
    await writeCard(seed.db, seed.companyId, spelling, seed.ownerAgentId, requestKey);
    const [row] = await seed.db.select().from(operatorDecisions).where(eq(operatorDecisions.requestKey, requestKey));
    expect(row.sourceContext).toMatchObject({ missionId: seed.missionId });
    await expectNoCloseout(seed);
  });
});
