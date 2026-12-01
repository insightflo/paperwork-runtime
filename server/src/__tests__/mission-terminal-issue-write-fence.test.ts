import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { issueComments, issues, missions } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { issueService } from "../services/issues.js";
import { linkIssuesToMissionWithFence } from "../services/missions/mission-issue-link-write.js";
import {
  installSleepTrigger, isFenceBlockingPair, isFenceHeldBy, missionFenceKey, reconcile,
  seedCloseoutMission, sessionDb, waitForFenceLock, type CloseoutDb, type Seed,
} from "./mission-superseded-plan-closeout.fixture.js";

const CLOSEOUT_SESSION = "p020-issue-closeout";
const WRITER_SESSION = "p020-issue-writer";
const TERMINAL_REJECTION = { status: 409, message: "mission_terminal_issue_write_rejected" };

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skipping issue write fence tests: ${support.reason ?? "unsupported host"}`);
let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
beforeAll(async () => { tempDb = await startEmbeddedPostgresTestDatabase("mission-terminal-issue-write-fence-"); }, 60_000);
afterAll(async () => { await tempDb?.cleanup(); });

type WriterKind = "create" | "move" | "comment";

async function installWriterSleep(db: CloseoutDb, kind: WriterKind, key: string, seconds: number) {
  const fn = `p020_sleep_issue_writer_${kind}`;
  const table = kind === "comment" ? "issue_comments" : "issues";
  const event = kind === "move" ? "update" : "insert";
  const pred = kind === "create" ? `NEW.title = '${key}'`
    : kind === "move" ? `NEW.id = '${key}'::uuid and NEW.mission_id is not null`
    : `NEW.body = '${key}'`;
  await db.$client.unsafe(`create or replace function ${fn}() returns trigger language plpgsql as $$
    begin if ${pred} then perform pg_sleep(${seconds}); end if; return NEW; end $$;
    drop trigger if exists ${fn} on ${table};
    create trigger ${fn} before ${event} on ${table} for each row execute function ${fn}();`);
  return async () => db.$client.unsafe(`drop trigger if exists ${fn} on ${table}; drop function if exists ${fn}()`);
}

async function seedMovableIssue(db: CloseoutDb, seed: Seed) {
  const [row] = await db.insert(issues).values({
    id: randomUUID(), companyId: seed.companyId, title: "move race", status: "todo",
  }).returning();
  return row;
}

async function runWriter(db: CloseoutDb, seed: Seed, kind: WriterKind, key: string, movableIssueId?: string) {
  const service = issueService(db);
  if (kind === "create") {
    return service.create(seed.companyId, { missionId: seed.missionId, title: key, status: "todo" }).then(() => "created");
  }
  if (kind === "move") {
    return service.update(movableIssueId!, { missionId: seed.missionId }).then(() => "moved");
  }
  return service.addComment(seed.replacementIssueId, key, { userId: "board" }).then(() => "commented");
}

async function expectNoWriterRows(seed: Seed, kind: WriterKind, key: string, movableIssueId?: string) {
  if (kind === "create") {
    expect(await seed.db.select().from(issues).where(and(eq(issues.companyId, seed.companyId), eq(issues.title, key)))).toHaveLength(0);
  } else if (kind === "move") {
    const [row] = await seed.db.select().from(issues).where(eq(issues.id, movableIssueId!));
    expect(row.missionId).toBeNull();
  } else {
    expect(await seed.db.select().from(issueComments).where(and(eq(issueComments.issueId, seed.replacementIssueId), eq(issueComments.body, key)))).toHaveLength(0);
  }
}

async function raceSessions(kind: WriterKind) {
  const writerDb = sessionDb(tempDb!.connectionString, `${WRITER_SESSION}-${kind}`);
  const closeoutDb = sessionDb(tempDb!.connectionString, `${CLOSEOUT_SESSION}-${kind}`);
  const seed = await seedCloseoutMission(tempDb!.connectionString, false, closeoutDb);
  const movable = kind === "move" ? await seedMovableIssue(seed.db, seed) : null;
  return { writerDb, closeoutDb, seed, movable, fenceKey: missionFenceKey(seed.companyId, seed.missionId) };
}

describeDb("mission terminal issue/comment write fence", () => {
  it.each(["create", "move", "comment"] as const)("rejects %s on a just-settled mission", async (kind) => {
    const seed = await seedCloseoutMission(tempDb!.connectionString);
    const movable = kind === "move" ? await seedMovableIssue(seed.db, seed) : null;
    expect((await reconcile(seed)).status).toBe("completed");
    const key = `settled-${kind}-${randomUUID()}`;
    const outcome = await runWriter(seed.db, seed, kind, key, movable?.id).then(() => null, (error) => error);
    expect(outcome).toMatchObject(TERMINAL_REJECTION);
    await expectNoWriterRows(seed, kind, key, movable?.id);
  });

  it.each(["create", "move", "comment"] as const)("producer-first %s commits first and vetoes closeout", async (kind) => {
    const { writerDb, closeoutDb, seed, movable, fenceKey } = await raceSessions(kind);
    const key = `producer-${kind}-${randomUUID()}`;
    const remove = await installWriterSleep(seed.db, kind, kind === "move" ? movable!.id : key, 0.5);
    try {
      const writer = runWriter(writerDb, seed, kind, key, movable?.id).then((result) => result, (error) => error);
      await waitForFenceLock(seed.db, fenceKey, isFenceHeldBy(`${WRITER_SESSION}-${kind}`), `${kind} writer holds the mission fence`);
      const closing = reconcile(seed);
      await waitForFenceLock(seed.db, fenceKey, isFenceBlockingPair(`${WRITER_SESSION}-${kind}`, `${CLOSEOUT_SESSION}-${kind}`),
        `closeout waits behind ${kind} writer`);
      expect(await writer).toBe(kind === "create" ? "created" : kind === "move" ? "moved" : "commented");
      await closing;
      const [mission] = await seed.db.select().from(missions).where(eq(missions.id, seed.missionId));
      expect(mission.status).toBe("active");
    } finally {
      await remove(); await writerDb.$client.end({ timeout: 5 }); await closeoutDb.$client.end({ timeout: 5 });
    }
  }, 15_000);

  it.each(["create", "move", "comment"] as const)("settlement-first %s waits at the lock and is rejected", async (kind) => {
    const { writerDb, closeoutDb, seed, movable, fenceKey } = await raceSessions(kind);
    const key = `settlement-${kind}-${randomUUID()}`;
    const remove = await installSleepTrigger(closeoutDb, "issues", seed.candidateIssueId, 0.5);
    try {
      const closing = reconcile(seed);
      await waitForFenceLock(seed.db, fenceKey, isFenceHeldBy(`${CLOSEOUT_SESSION}-${kind}`), "settlement holds the mission fence");
      const writer = runWriter(writerDb, seed, kind, key, movable?.id).then((result) => result, (error) => error);
      await waitForFenceLock(seed.db, fenceKey, isFenceBlockingPair(`${CLOSEOUT_SESSION}-${kind}`, `${WRITER_SESSION}-${kind}`),
        `${kind} writer waits behind settlement`);
      expect((await closing).status).toBe("completed");
      expect(await writer).toMatchObject(TERMINAL_REJECTION);
      await expectNoWriterRows(seed, kind, key, movable?.id);
    } finally {
      await remove(); await writerDb.$client.end({ timeout: 5 }); await closeoutDb.$client.end({ timeout: 5 });
    }
  }, 15_000);

  it("rejects the direct workflow-issue linker on a settled mission", async () => {
    const seed = await seedCloseoutMission(tempDb!.connectionString);
    const movable = await seedMovableIssue(seed.db, seed);
    expect((await reconcile(seed)).status).toBe("completed");
    await expect(linkIssuesToMissionWithFence(seed.db, { companyId: seed.companyId, missionId: seed.missionId, issueIds: [movable.id] }))
      .rejects.toMatchObject(TERMINAL_REJECTION);
    const [row] = await seed.db.select().from(issues).where(eq(issues.id, movable.id));
    expect(row.missionId).toBeNull();
  });

  it("does not reject or block an unrelated active mission", async () => {
    const seed = await seedCloseoutMission(tempDb!.connectionString);
    expect((await reconcile(seed)).status).toBe("completed");
    const otherMissionId = randomUUID();
    await seed.db.insert(missions).values({
      id: otherMissionId, companyId: seed.companyId, ownerAgentId: seed.ownerAgentId, title: "Unrelated active", status: "active",
    });
    const created = await issueService(seed.db).create(seed.companyId, {
      missionId: otherMissionId, title: `unrelated-${randomUUID()}`, status: "todo",
    });
    expect(created.missionId).toBe(otherMissionId);
  });
});
