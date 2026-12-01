import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startEmbeddedPostgresTestDatabase } from "@paperclipai/db";

export type EmbeddedPostgresInstance = {
  stop(): Promise<void>;
};

/**
 * [목적] heartbeat 컨텍스트 예산 스위트용 임시 DB.
 * [배경] PG 데이터 디렉터리는 마이그레이션이 끝난 템플릿 복제본을 쓰고
 *        (2026-12-01 test-database-template-clone), 기존 호출부(heartbeat-context-budget-preflight)가
 *        `dataDir` 을 PAPERCLIP_HOME·워크스페이스 루트로, `instance.stop()` 을 종료 훅으로 쓰므로
 *        두 표면은 그대로 유지한다.
 * [주의] 여기서 만드는 dataDir 은 PG 데이터가 아니라 호출부 스크래치 공간이다.
 */
export async function startTempDatabase() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-heartbeat-budget-"));
  const database = await startEmbeddedPostgresTestDatabase("paperclip-heartbeat-budget-");
  return {
    connectionString: database.connectionString,
    dataDir,
    instance: { stop: () => database.cleanup() } satisfies EmbeddedPostgresInstance,
  };
}
