import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@paperclipai/db";
import { approvals } from "@paperclipai/db";
import { conflict, notFound } from "../errors.js";
import { computeLineDiff } from "./agent-memory-review.js";
import {
  companyInstructionsService,
  computeInstructionSha256,
  normalizeCompanyInstructionPath,
  withInstructionFileLock,
} from "./company-instructions.js";
import { logActivity } from "./activity-log.js";

export const ORG_MEMORY_PROPOSAL_TYPE = "org_memory_proposal" as const;
const MAX_DIFF_LINES = 500;

export const createOrgMemoryProposalSchema = z.object({
  targetPath: z.string().trim().min(1).max(240),
  proposedContent: z.string().max(200_000),
  rationale: z.string().trim().min(1).max(2000),
  baseSha256: z.string().regex(/^[a-f0-9]{64}$/i, "baseSha256 must be a 64-char hex SHA-256").optional(),
});

export const decideOrgMemoryProposalSchema = z.object({
  decisionNote: z.string().max(2000).optional().nullable(),
});

export const orgMemoryProposalPayloadSchema = z.object({
  schemaVersion: z.literal(1),
  targetPath: z.string(),
  baseSha256: z.string(),
  beforeContent: z.string(),
  proposedContent: z.string(),
  rationale: z.string(),
  diffLines: z.array(z.string()),
  appliedAt: z.string().nullable().optional(),
  appliedSha256: z.string().nullable().optional(),
});

export type CreateOrgMemoryProposalInput = z.infer<typeof createOrgMemoryProposalSchema>;
export type DecideOrgMemoryProposalInput = z.infer<typeof decideOrgMemoryProposalSchema>;
export type OrgMemoryProposalPayload = z.infer<typeof orgMemoryProposalPayloadSchema>;

export interface OrgMemoryProposalActor {
  actorType: "user" | "agent";
  actorId: string;
  agentId: string | null;
  runId: string | null;
}

function computeBoundedLineDiff(before: string, after: string): string[] {
  const beforeLines = before.split("\n").length;
  const afterLines = after.split("\n").length;
  if (beforeLines > MAX_DIFF_LINES || afterLines > MAX_DIFF_LINES) {
    return [`- ${beforeLines} lines`, `+ ${afterLines} lines`];
  }
  return computeLineDiff(before, after);
}

function proposalScope(companyId: string, proposalId: string) {
  return and(eq(approvals.id, proposalId), eq(approvals.companyId, companyId), eq(approvals.type, ORG_MEMORY_PROPOSAL_TYPE));
}

/** Durable company-scoped proposal workflow over `approvals` with baseSha256 CAS. */
export function orgMemoryProposalService(db: Db, instructionsSvc = companyInstructionsService()) {
  async function getById(companyId: string, proposalId: string) {
    const rows = await db.select().from(approvals).where(proposalScope(companyId, proposalId));
    return rows[0] ?? null;
  }

  async function list(companyId: string, status?: string) {
    const conditions = [eq(approvals.companyId, companyId), eq(approvals.type, ORG_MEMORY_PROPOSAL_TYPE)];
    if (status) conditions.push(eq(approvals.status, status));
    return db.select().from(approvals).where(and(...conditions)).orderBy(desc(approvals.createdAt), desc(approvals.id));
  }

  async function propose(companyId: string, actor: OrgMemoryProposalActor, input: CreateOrgMemoryProposalInput) {
    const targetPath = normalizeCompanyInstructionPath(input.targetPath);
    const existing = await instructionsSvc.readFile(companyId, targetPath);
    const beforeContent = existing?.content ?? "";
    const currentSha256 = computeInstructionSha256(beforeContent);

    if (input.baseSha256 && input.baseSha256.toLowerCase() !== currentSha256) {
      throw conflict("org_memory_base_conflict", { targetPath, expectedSha256: input.baseSha256, currentSha256 });
    }

    const payload = orgMemoryProposalPayloadSchema.parse({
      schemaVersion: 1,
      targetPath,
      baseSha256: currentSha256,
      beforeContent,
      proposedContent: input.proposedContent,
      rationale: input.rationale,
      diffLines: computeBoundedLineDiff(beforeContent, input.proposedContent),
    });

    const [created] = await db.insert(approvals).values({
      companyId,
      type: ORG_MEMORY_PROPOSAL_TYPE,
      status: "pending",
      requestedByUserId: actor.actorType === "user" ? actor.actorId : null,
      requestedByAgentId: actor.agentId,
      payload,
    }).returning();

    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      action: "org_memory.proposed",
      entityType: "approval",
      entityId: created.id,
      details: { targetPath, baseSha256: currentSha256 },
    });
    return created;
  }

  async function approve(companyId: string, proposalId: string, decidedByUserId: string, decisionNote?: string | null) {
    const preloaded = await getById(companyId, proposalId);
    if (!preloaded) throw notFound("Org memory proposal not found");
    const preParsed = orgMemoryProposalPayloadSchema.safeParse(preloaded.payload);
    if (!preParsed.success) throw conflict("org_memory_proposal_invalid");

    const committed = await withInstructionFileLock(companyId, preParsed.data.targetPath, async () =>
      db.transaction(async (tx) => {
        const [locked] = await tx.select().from(approvals).where(proposalScope(companyId, proposalId)).for("update");
        if (!locked) throw notFound("Org memory proposal not found");
        if (locked.status !== "pending") throw conflict("org_memory_proposal_not_pending", { status: locked.status });
        const parsed = orgMemoryProposalPayloadSchema.safeParse(locked.payload);
        if (!parsed.success) throw conflict("org_memory_proposal_invalid");
        const payload = parsed.data;

        const current = await instructionsSvc.readFile(companyId, payload.targetPath);
        const currentSha256 = computeInstructionSha256(current?.content ?? "");
        if (currentSha256 !== payload.baseSha256) {
          throw conflict("org_memory_base_conflict", { targetPath: payload.targetPath, expectedSha256: payload.baseSha256, currentSha256 });
        }

        const appliedSha256 = computeInstructionSha256(payload.proposedContent);
        const now = new Date();
        const [updated] = await tx.update(approvals).set({
          status: "approved",
          decidedByUserId,
          decisionNote: decisionNote ?? null,
          decidedAt: now,
          updatedAt: now,
          payload: { ...payload, appliedAt: now.toISOString(), appliedSha256 },
        }).where(and(eq(approvals.id, proposalId), eq(approvals.status, "pending"))).returning();
        if (!updated) throw conflict("org_memory_proposal_not_pending");

        const file = await instructionsSvc.writeFile(
          companyId,
          payload.targetPath,
          payload.proposedContent,
          { expectedSha256: payload.baseSha256, skipLock: true },
        );
        return { approval: updated, file, payload, appliedSha256 };
      }),
    );

    await logActivity(db, {
      companyId,
      actorType: "user",
      actorId: decidedByUserId,
      action: "org_memory.approved",
      entityType: "approval",
      entityId: committed.approval.id,
      details: { targetPath: committed.payload.targetPath, baseSha256: committed.payload.baseSha256, appliedSha256: committed.appliedSha256 },
    });
    return { approval: committed.approval, file: committed.file };
  }

  async function reject(companyId: string, proposalId: string, decidedByUserId: string, decisionNote?: string | null) {
    const committed = await db.transaction(async (tx) => {
      const [locked] = await tx.select().from(approvals).where(proposalScope(companyId, proposalId)).for("update");
      if (!locked) throw notFound("Org memory proposal not found");
      if (locked.status !== "pending") throw conflict("org_memory_proposal_not_pending", { status: locked.status });
      const parsed = orgMemoryProposalPayloadSchema.safeParse(locked.payload);
      const targetPath = parsed.success ? parsed.data.targetPath : null;
      const now = new Date();
      const [updated] = await tx.update(approvals).set({
        status: "rejected",
        decidedByUserId,
        decisionNote: decisionNote ?? null,
        decidedAt: now,
        updatedAt: now,
      }).where(and(eq(approvals.id, proposalId), eq(approvals.status, "pending"))).returning();
      if (!updated) throw conflict("org_memory_proposal_not_pending");
      return { updated, targetPath };
    });

    await logActivity(db, {
      companyId,
      actorType: "user",
      actorId: decidedByUserId,
      action: "org_memory.rejected",
      entityType: "approval",
      entityId: committed.updated.id,
      details: { targetPath: committed.targetPath },
    });
    return committed.updated;
  }

  return { propose, list, getById, approve, reject };
}
