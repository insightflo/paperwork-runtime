import { describe, expect, it } from "vitest";
import type { Db } from "@paperwork/db";
import { cleanMissionServiceFixture } from "./helpers/mission-service-cleanup-fixture.js";

const DELETE_COUNT_PER_ATTEMPT = 22;

function pgError(code: string) {
    return Object.assign(new Error(`pg ${code}`), { code });
}

function createCleanupDb(failures: unknown[]) {
    let attempts = 0;
    let position = 0;
    const db = {
        delete: async () => {
            if (position === 0) attempts += 1;
            const failure = position === 0 ? failures[attempts - 1] : undefined;
            if (failure) {
                position = 0;
                throw failure;
            }
            position = (position + 1) % DELETE_COUNT_PER_ATTEMPT;
        },
    } as unknown as Db;
    return { db, attempts: () => attempts };
}

describe("cleanMissionServiceFixture", () => {
    it("retries transient direct and Drizzle-wrapped 23503 failures", async () => {
        const direct = createCleanupDb([pgError("23503")]);
        await cleanMissionServiceFixture(direct.db, { delayMs: 0 });
        expect(direct.attempts()).toBe(2);

        const wrappedFailure = new Error("drizzle delete failed", { cause: { code: "23503" } });
        const wrapped = createCleanupDb([wrappedFailure]);
        await cleanMissionServiceFixture(wrapped.db, { delayMs: 0 });
        expect(wrapped.attempts()).toBe(2);
    });

    it("rethrows non-retryable failures on the first attempt", async () => {
        for (const failure of [pgError("42P01"), new Error("generic failure")]) {
            const fixture = createCleanupDb([failure]);
            await expect(cleanMissionServiceFixture(fixture.db, { delayMs: 0 })).rejects.toBe(failure);
            expect(fixture.attempts()).toBe(1);
        }
    });

    it("rethrows the final 23503 after exhausting maxAttempts", async () => {
        const failure = pgError("23503");
        const fixture = createCleanupDb([failure, failure, failure]);
        await expect(
            cleanMissionServiceFixture(fixture.db, { maxAttempts: 3, delayMs: 0 }),
        ).rejects.toBe(failure);
        expect(fixture.attempts()).toBe(3);
    });
});
