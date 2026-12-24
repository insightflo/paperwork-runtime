// server/src/__tests__/heartbeat-queue-event-warn.test.ts
// @vitest-environment node
//
// [S1-28] recordHeartbeatQueueTransitionEvent 삼킴 계약 — insert 가 거절되면 경고 한 줄,
//   중복 키는 조용히, 트랜잭션 안 거절은 그 트랜잭션을 여전히 중단시킨다.
//   실제 embedded PostgreSQL 위에서 증명한다(모킹 없음). 경고는 이벤트 유형·사유 코드·
//   run id·wakeup id·회사 id·SQLSTATE 만 담고, 거절된 값·오류 본문·payload·쿼리 파라미터는
//   담지 않는다(PG 22P02 메시지는 거절된 리터럴을 그대로 포함하므로 오류 객체를 절대 넣지 않는다).
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { companies, createDb, workflowTransitionEvents, type Db } from "@paperwork/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { recordHeartbeatQueueTransitionEvent } from "../services/heartbeat-queue-lifecycle.js";
import { pgSqlStateOf } from "../services/pg-error.js";
import { logger } from "../middleware/logger.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn("Skipping queue event warn tests: unsupported environment");
}

const WARN_MESSAGE = "failed to record heartbeat queue transition event";
const REFUSED_MISSION_ID = "not-a-uuid";
const PAYLOAD_MARKER = "PAYLOAD-MUST-NOT-APPEAR-IN-THE-WARNING";

describeEmbeddedPostgres("heartbeat queue transition event warning (S1-28)", () => {
  let db: Db;
  let companyId: string;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("queue-event-warn-");
    db = createDb(tempDb.connectionString);
    companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Queue Event Warn Co", issuePrefix: randomUUID() });
  }, 60_000);

  afterAll(async () => {
    await db.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  }, 60_000);

  it("warns exactly once, with the SQLSTATE and no rejected value, error text or payload, when the insert is refused on the root connection", async () => {
    const warn = vi.spyOn(logger, "warn");
    try {
      await recordHeartbeatQueueTransitionEvent(db, {
        companyId,
        missionId: REFUSED_MISSION_ID, // 22P02: invalid input syntax for type uuid
        eventType: "queue_waiting",
        layer: "queue",
        reasonCode: "agent.paused",
        idempotencyKey: `warn-refused-root:${randomUUID()}`,
        payload: { marker: PAYLOAD_MARKER },
      });

      expect(warn).toHaveBeenCalledTimes(1);
      const [mergeObject, message] = warn.mock.calls[0]!;
      expect(mergeObject).toEqual({
        companyId,
        wakeupRequestId: null,
        heartbeatRunId: null,
        eventType: "queue_waiting",
        reasonCode: "agent.paused",
        sqlState: "22P02",
      });
      expect(message).toBe(WARN_MESSAGE);
      const serialized = JSON.stringify(warn.mock.calls);
      expect(serialized).not.toContain(REFUSED_MISSION_ID); // no refused value
      expect(serialized).not.toContain(PAYLOAD_MARKER);     // no payload
      expect(serialized).not.toContain("invalid input syntax"); // no error text
      expect(serialized).not.toContain("DETAIL");           // no PG error fields

      // 호출자는 계속 진행된다: 함수는 반환했고(위 await), 루트 연결 풀도 여전히 사용 가능하다.
      await db.execute(sql`select 1`);
    } finally {
      warn.mockRestore();
    }
  });

  it("does not warn and does not insert a second row when the idempotency key is a duplicate", async () => {
    const warn = vi.spyOn(logger, "warn");
    try {
      const idempotencyKey = `warn-duplicate:${randomUUID()}`;
      const base = {
        companyId,
        eventType: "queue_waiting",
        layer: "queue",
        reasonCode: "agent.paused",
        idempotencyKey,
      };
      await recordHeartbeatQueueTransitionEvent(db, base);
      await recordHeartbeatQueueTransitionEvent(db, base);

      expect(warn).not.toHaveBeenCalled();
      const [row] = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(workflowTransitionEvents)
        .where(eq(workflowTransitionEvents.idempotencyKey, idempotencyKey));
      expect(row?.count).toBe(1);
    } finally {
      warn.mockRestore();
    }
  });

  it("warns once for a refused insert inside a transaction and the aborted transaction fails the next statement with 25P02", async () => {
    const warn = vi.spyOn(logger, "warn");
    // postgres.js 는 트랜잭션 전체의 거부로 "첫 번째" 오류(22P02)를 보고한다(scope/handler 참조).
    //   따라서 중단 사실은 select 1 프로브 문 자체의 거부(25P02)로 증명한다 — 두 저장
    //   (heartbeat-agent-cancellation/pause-invalidation)이 이 프로브에 의존하는 방식 그대로.
    let probeRejected = false;
    let probeError: unknown;
    try {
      const idempotencyKey = `warn-refused-tx:${randomUUID()}`;
      await expect(db.transaction(async (tx) => {
        await recordHeartbeatQueueTransitionEvent(tx, {
          companyId,
          missionId: REFUSED_MISSION_ID,
          eventType: "queue_run_completed",
          layer: "heartbeat",
          reasonCode: "run_terminal",
          idempotencyKey,
        });
        try {
          await tx.execute(sql`select 1`);
        } catch (err) {
          probeRejected = true;
          probeError = err;
        }
      })).rejects.toThrow(); // 거절된 insert 롤백 — 트랜잭션은 커밋되지 않는다

      expect(probeRejected).toBe(true);
      expect(pgSqlStateOf(probeError)).toBe("25P02");
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(warn.mock.calls)).not.toContain(REFUSED_MISSION_ID);
      const [row] = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(workflowTransitionEvents)
        .where(eq(workflowTransitionEvents.idempotencyKey, idempotencyKey));
      expect(row?.count).toBe(0);
    } finally {
      warn.mockRestore();
    }
  });
});
