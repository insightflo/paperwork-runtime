import { createHash } from "node:crypto";
import path from "node:path";
import { and, eq, inArray, sql } from "drizzle-orm";
import { activityLog, effectIntents, workflowRuns, workflowStepRuns, type Db, type EffectIntent } from "@paperclipai/db";
import type { ArtifactContract } from "@paperclipai/shared";

export const CMS_PUBLISH_EFFECT_KIND = "workflow.cms_publish";
export const DEFAULT_PUBLICATION_EFFECT_KIND = "workflow.external_effect";
export function resolvePublicationEffectKind(contract?: Pick<ArtifactContract, "resultAdapter" | "publication"> | null): string {
  return contract?.publication?.effectKind ?? (contract?.resultAdapter === "legacy-publication" ? CMS_PUBLISH_EFFECT_KIND : DEFAULT_PUBLICATION_EFFECT_KIND);
}
const INTENT_SNAPSHOT_VERSION = "cms-publish-intent.v1";

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    const input = value as Record<string, unknown>, output: Record<string, unknown> = {};
    for (const key of Object.keys(input).sort()) {
      if (input[key] !== undefined) output[key] = canonicalize(input[key]);
    }
    return output;
  }
  return value ?? null;
}

export function canonicalJson(value: unknown) {
  return JSON.stringify(canonicalize(value));
}

function sha256(text: string) {
  return createHash("sha256").update(text).digest("hex");
}

export function semanticCmsPublishParameters(parameters: Record<string, unknown>, contract: ArtifactContract) {
  const machinePaths = new Set<string>([
    ...Object.values(contract.inputParams ?? {}),
    ...Object.values(contract.consumerParams ?? {}),
  ].filter((value): value is string => typeof value === "string"));
  return Object.fromEntries(Object.entries(parameters).filter(([key, value]) => !machinePaths.has(key)
    && !(typeof value === "string" && path.isAbsolute(value))));
}

function transportContentDigest(inputBytes: Buffer) {
  let raw: unknown;
  try { raw = JSON.parse(inputBytes.toString("utf8")); } catch { throw new Error("cms_publish_intent_input_invalid"); }
  const envelope = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const part = (value: unknown) => {
    const row = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
    return { sha256: row.sha256, byteSize: row.byteSize };
  };
  const parts = (value: unknown) => (Array.isArray(value) ? value.map(item => {
    const row = item && typeof item === "object" && !Array.isArray(item) ? item as Record<string, unknown> : {};
    return { fileName: row.fileName, ...part(row) };
  }).sort((a, b) => String(a.fileName).localeCompare(String(b.fileName))) : []);
  const content = part(envelope.content);
  if (typeof content.sha256 !== "string" || typeof content.byteSize !== "number") throw new Error("cms_publish_intent_input_invalid");
  return sha256(canonicalJson({ mode: envelope.mode ?? "content", content, assets: parts(envelope.assets), ancillary: parts(envelope.ancillary) }));
}

export function buildCmsPublishPayload(input: {
  toolName: string;
  contractHash: string;
  inputBytes: Buffer;
  parameters: Record<string, unknown>;
  contract: ArtifactContract;
}) {
  const parameters = semanticCmsPublishParameters(input.parameters, input.contract);
  return {
    schemaVersion: "cms-publish-payload.v1",
    toolName: input.toolName,
    contractHash: input.contractHash,
    contentPayloadSha256: transportContentDigest(input.inputBytes),
    parameters,
  };
}

export function cmsPublishIntentTtlHours() {
  const raw = process.env.PAPERCLIP_CMS_PUBLISH_INTENT_TTL_HOURS;
  if (raw === undefined || raw.trim() === "") return 24;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 24;
}

export type CmsPublishIntentClaim =
  | { kind: "execute"; row: EffectIntent; reapplied: boolean }
  | { kind: "replay"; row: EffectIntent; resultJson: string }
  | { kind: "conflict"; storedIntent: Record<string, unknown> }
  | { kind: "busy"; storedIntent: Record<string, unknown> };

function snapshotOf(row: EffectIntent) {
  const summary = row.resultSummary ?? {};
  return {
    schemaVersion: summary.schemaVersion ?? INTENT_SNAPSHOT_VERSION,
    contentId: summary.contentId ?? null,
    payloadHash: row.paramsHash,
    payload: summary.payload ?? null,
    applyAttempts: Array.isArray(summary.applyAttempts) ? summary.applyAttempts : [],
    status: row.status,
    attemptRunId: row.attemptRunId,
    createdAt: row.createdAt.toISOString(),
    appliedAt: row.appliedAt?.toISOString() ?? null,
  };
}

async function audit(db: Db, row: EffectIntent, action: string, details: Record<string, unknown>) {
  await db.insert(activityLog).values({
    companyId: row.companyId,
    actorType: "system",
    actorId: "cms-publish-intent",
    action,
    entityType: "effect_intent",
    entityId: row.effectId,
    details,
  });
}

function keys(input: { companyId: string; contentId: string; payload: unknown; effectKind?: string }, generationKey = canonicalJson({ schemaVersion: 1 })) {
  const anchorKey = canonicalJson({ contentId: input.contentId }), paramsHash = sha256(canonicalJson(input.payload));
  const effectId = sha256(canonicalJson({
    companyId: input.companyId, effectKind: input.effectKind ?? CMS_PUBLISH_EFFECT_KIND, anchorKey, generationKey, paramsHash,
  }));
  return { anchorKey, generationKey, paramsHash, effectId };
}

async function expireStale(db: Db, companyId: string, ttlHours: number, now: Date, effectKind = CMS_PUBLISH_EFFECT_KIND) {
  if (ttlHours <= 0) return;
  const cutoff = now.getTime() - ttlHours * 60 * 60 * 1000;
  const rows = await db.select().from(effectIntents).where(and(
    eq(effectIntents.companyId, companyId),
    eq(effectIntents.effectKind, effectKind),
    eq(effectIntents.status, "intent"),
  ));
  for (const row of rows) {
    const attempts = row.resultSummary?.applyAttempts;
    if (row.createdAt.getTime() > cutoff || (Array.isArray(attempts) && attempts.length > 0)) continue;
    const summary = { ...(row.resultSummary ?? {}), expiredAt: now.toISOString(), expiryReason: "ttl_without_apply_attempt" };
    const updated = await db.update(effectIntents).set({ status: "expired", resultSummary: summary, updatedAt: now })
      .where(and(eq(effectIntents.effectId, row.effectId), eq(effectIntents.status, "intent")))
      .returning({ effectId: effectIntents.effectId });
    if (updated.length) await audit(db, row, "cms_publish_intent.expired", { ttlHours, snapshot: snapshotOf(row) });
  }
}

async function workflowAttemptActive(db: Db, companyId: string, attemptRunId: string | null) {
  if (!attemptRunId) return false;
  const rows = await db.select({ id: workflowStepRuns.id }).from(workflowStepRuns)
    .innerJoin(workflowRuns, eq(workflowRuns.id, workflowStepRuns.workflowRunId))
    .where(and(
      eq(workflowRuns.companyId, companyId),
      eq(workflowStepRuns.lastDispatchRequestId, attemptRunId),
      inArray(workflowStepRuns.status, ["pending", "running"]),
    ))
    .limit(1);
  return rows.length > 0;
}

function initialSummary(input: { contentId: string; payload: unknown; attemptRunId: string; now: Date }) {
  return {
    schemaVersion: INTENT_SNAPSHOT_VERSION,
    contentId: input.contentId,
    payload: input.payload,
    applyAttempts: [{ attemptRunId: input.attemptRunId, startedAt: input.now.toISOString() }],
  };
}

function summaryWithAttempt(row: EffectIntent, attemptRunId: string, now: Date) {
  const summary = { ...(row.resultSummary ?? {}) };
  const prior = Array.isArray(summary.applyAttempts) ? summary.applyAttempts : [];
  if (!prior.some(attempt => (attempt as { attemptRunId?: unknown })?.attemptRunId === attemptRunId)) {
    summary.applyAttempts = [...prior, { attemptRunId, startedAt: now.toISOString() }];
  }
  return summary;
}

export async function prepareCmsPublishIntent(db: Db, input: {
  companyId: string;
  contentId: string;
  payload: unknown;
  attemptRunId: string;
  effectKind?: string;
  publicationScope?: unknown;
  ttlHours?: number;
  now?: Date;
}): Promise<CmsPublishIntentClaim> {
  const now = input.now ?? new Date(), effectKind = input.effectKind ?? CMS_PUBLISH_EFFECT_KIND;
  await expireStale(db, input.companyId, input.ttlHours ?? cmsPublishIntentTtlHours(), now, effectKind);
  const anchorKey = canonicalJson({ contentId: input.contentId }), payloadHash = sha256(canonicalJson(input.payload));
  for (let round = 0; round < 2; round += 1) {
    const rows = (await db.select().from(effectIntents).where(and(
      eq(effectIntents.companyId, input.companyId),
      eq(effectIntents.effectKind, effectKind),
      eq(effectIntents.anchorKey, anchorKey),
    ))).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    const expiredReplacements = rows.filter(row => row.paramsHash === payloadHash && row.status === "expired").length;
    const key = keys({ ...input, effectKind }, expiredReplacements ? canonicalJson({ schemaVersion: 1, expiredReplacements }) : undefined);
    const exact = rows.find(row => row.paramsHash === key.paramsHash && (row.status === "intent" || row.status === "applied"));
    if (!exact) {
      const blocking = rows.find(row => row.status === "intent" && row.paramsHash !== key.paramsHash);
      if (blocking) return { kind: "conflict", storedIntent: snapshotOf(blocking) };
      const values = {
        companyId: input.companyId,
        effectKind,
        effectId: key.effectId,
        anchorKey: key.anchorKey,
        generationKey: key.generationKey,
        paramsHash: key.paramsHash,
        status: "intent",
        attemptRunId: input.attemptRunId,
        resultSummary: initialSummary({ contentId: input.contentId, payload: input.payload, attemptRunId: input.attemptRunId, now }),
        createdAt: now,
        updatedAt: now,
      };
      const inserted = await db.insert(effectIntents).values(values).onConflictDoNothing().returning();
      if (inserted.length) {
        await audit(db, inserted[0], "cms_publish_intent.recorded", { contentId: input.contentId, payloadHash: key.paramsHash });
        return { kind: "execute", row: inserted[0], reapplied: false };
      }
      continue;
    }
    if (exact.status === "applied") {
      const summary = exact.resultSummary ?? {};
      if (typeof summary.resultJson === "string") return { kind: "replay", row: exact, resultJson: summary.resultJson };
      await audit(db, exact, "cms_publish_intent.reapply", {
        contentId: input.contentId, payloadHash: key.paramsHash, priorStatus: exact.status, reason: "applied_result_unavailable",
      });
      return { kind: "conflict", storedIntent: snapshotOf(exact) };
    }
    if (exact.attemptRunId !== input.attemptRunId) {
      if (await workflowAttemptActive(db, input.companyId, exact.attemptRunId)) {
        return { kind: "busy", storedIntent: snapshotOf(exact) };
      }
      const updated = await db.update(effectIntents).set({
        attemptRunId: input.attemptRunId,
        resultSummary: summaryWithAttempt(exact, input.attemptRunId, now),
        updatedAt: now,
      }).where(and(
        eq(effectIntents.effectId, exact.effectId),
        eq(effectIntents.status, "intent"),
        sql`${effectIntents.attemptRunId} IS NOT DISTINCT FROM ${exact.attemptRunId}`,
      )).returning();
      if (!updated.length) return { kind: "busy", storedIntent: snapshotOf(exact) };
      await audit(db, updated[0], "cms_publish_intent.reapply", {
        contentId: input.contentId,
        payloadHash: key.paramsHash,
        priorAttemptRunId: exact.attemptRunId,
        attemptRunId: input.attemptRunId,
      });
      return { kind: "execute", row: updated[0], reapplied: true };
    }
    const updated = await db.update(effectIntents).set({
      resultSummary: summaryWithAttempt(exact, input.attemptRunId, now), updatedAt: now,
    }).where(and(eq(effectIntents.effectId, exact.effectId), eq(effectIntents.status, "intent"))).returning();
    await audit(db, updated[0] ?? exact, "cms_publish_intent.reapply", {
      contentId: input.contentId, payloadHash: key.paramsHash, attemptRunId: input.attemptRunId,
    });
    return { kind: "execute", row: updated[0] ?? exact, reapplied: true };
  }
  return { kind: "busy", storedIntent: { contentId: input.contentId, payloadHash } };
}

export async function completeCmsPublishIntent(db: Db, input: {
  row: EffectIntent;
  attemptRunId: string;
  resultJson: string;
  publicationScope: unknown;
  now?: Date;
}) {
  const now = input.now ?? new Date();
  const summary: Record<string, unknown> = {
    ...(input.row.resultSummary ?? {}),
    resultJson: input.resultJson,
    appliedAttemptRunId: input.attemptRunId,
  };
  const updated = await db.update(effectIntents).set({
    status: "applied",
    appliedAt: now,
    updatedAt: now,
    resultSummary: summary,
  }).where(and(
    eq(effectIntents.effectId, input.row.effectId),
    eq(effectIntents.status, "intent"),
    eq(effectIntents.attemptRunId, input.attemptRunId),
  )).returning();
  if (updated.length) {
    await audit(db, updated[0], "cms_publish_intent.applied", {
      contentId: summary.contentId ?? null,
      payloadHash: updated[0].paramsHash,
      attemptRunId: input.attemptRunId,
    });
  }
  return updated.length > 0;
}
