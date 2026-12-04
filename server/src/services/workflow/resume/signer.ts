import { readPaperworkEnv } from "@paperclipai/shared/env-compat";
import { HttpError } from "../../../errors.js";
import type { ResumeSnapshotSigner } from "./preview.js";

/** 서명 키는 매 호출 env 에서 읽는다(PAPERWORK_* 우선, PAPERCLIP_* 폴백). 누락/오작형은 고정 503 — fallback/난수 키 없음.
 *   [승인=재개 2026-10-23] route(workflow-resume.ts) 로더와 동일 계약의 공용 로더로 추출. */
const SIGNING_KEY_PATTERN = /^[0-9a-f]{64}$/u;

export function loadResumeSignerFromEnv(): ResumeSnapshotSigner {
  const raw = readPaperworkEnv("PAPERWORK_WORKFLOW_RESUME_SIGNING_KEY", "PAPERCLIP_WORKFLOW_RESUME_SIGNING_KEY");
  if (typeof raw !== "string" || !SIGNING_KEY_PATTERN.test(raw)) {
    throw new HttpError(503, "resume_unavailable");
  }
  return { key: Buffer.from(raw, "hex"), now: () => new Date() };
}
