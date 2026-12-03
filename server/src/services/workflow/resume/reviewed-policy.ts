import { readFileSync } from "node:fs";
import { z } from "zod";
import { logger } from "../../../middleware/logger.js";

/**
 * Task6a resume preview reviewed-policy manifest boundary.
 * Tenant/deployment manifests are loaded from PAPERCLIP_REVIEWED_RESUME_POLICIES_PATH
 * and validated with Zod; missing/unconfigured/invalid manifests fail closed to [].
 */

export interface ReviewedResumePolicyToolBinding {
  id: string;
  updatedAt: string;
  configHash: string;
}

export interface ReviewedResumePolicyStep {
  effect: "none" | "read_only" | "external";
  toolBindings: ReviewedResumePolicyToolBinding[];
}

export interface ReviewedResumePolicy {
  schemaVersion: 1;
  companyId: string;
  definitionHash: string;
  stepsHash?: string;
  steps: Record<string, ReviewedResumePolicyStep>;
  requiredGateStepIds: string[];
  publicationStepIds: string[];
  generationStepIds: string[];
}

const SHA256_RE = /^[0-9a-f]{64}$/u;
const sha256Schema = z.string().regex(SHA256_RE, "Expected 64-char lowercase hex sha256");
const isoTimestampSchema = z.string().refine((value) => {
  try { return new Date(value).toISOString() === value; } catch { return false; }
}, "Expected exact UTC ISO-8601 timestamp");

const toolBindingSchema = z.object({
  id: z.string().uuid(),
  updatedAt: isoTimestampSchema,
  configHash: sha256Schema,
}).strict();

const policyStepSchema = z.object({
  effect: z.enum(["none", "read_only", "external"]),
  toolBindings: z.array(toolBindingSchema),
}).strict();

export const reviewedResumePolicySchema = z.object({
  schemaVersion: z.literal(1),
  companyId: z.string().uuid(),
  definitionHash: sha256Schema,
  stepsHash: sha256Schema.optional(),
  steps: z.record(z.string().min(1), policyStepSchema).refine(
    (steps) => Object.keys(steps).length > 0,
    "Policy must declare at least one step",
  ),
  requiredGateStepIds: z.array(z.string().min(1)),
  publicationStepIds: z.array(z.string().min(1)),
  generationStepIds: z.array(z.string().min(1)),
}).strict().superRefine((policy, ctx) => {
  const stepIds = new Set(Object.keys(policy.steps));
  const lists = [
    ["requiredGateStepIds", policy.requiredGateStepIds],
    ["publicationStepIds", policy.publicationStepIds],
    ["generationStepIds", policy.generationStepIds],
  ] as const;
  for (const [field, ids] of lists) {
    const seen = new Set<string>();
    for (const id of ids) {
      if (!stepIds.has(id)) ctx.addIssue({ code: "custom", path: [field], message: `Unknown stepId: ${id}` });
      if (seen.has(id)) ctx.addIssue({ code: "custom", path: [field], message: `Duplicate stepId: ${id}` });
      seen.add(id);
    }
  }
});

export const reviewedResumePoliciesManifestSchema = z.array(reviewedResumePolicySchema).superRefine((policies, ctx) => {
  const defKeys = new Set<string>();
  const shapeKeys = new Set<string>();
  for (const [index, policy] of policies.entries()) {
    const defKey = `${policy.companyId}:${policy.definitionHash}`;
    if (defKeys.has(defKey)) ctx.addIssue({ code: "custom", path: [index, "definitionHash"], message: "Duplicate (companyId, definitionHash)" });
    defKeys.add(defKey);
    if (policy.stepsHash !== undefined) {
      const shapeKey = `${policy.companyId}:${policy.stepsHash}`;
      if (shapeKeys.has(shapeKey)) ctx.addIssue({ code: "custom", path: [index, "stepsHash"], message: "Duplicate (companyId, stepsHash)" });
      shapeKeys.add(shapeKey);
    }
  }
});

export function loadReviewedResumePolicies(manifestPath?: string): readonly ReviewedResumePolicy[] {
  const target = (manifestPath ?? process.env.PAPERCLIP_REVIEWED_RESUME_POLICIES_PATH)?.trim() || null;
  if (!target) return Object.freeze([]);
  let raw: string;
  try {
    raw = readFileSync(target, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return Object.freeze([]);
    logger.warn({ err, manifestPath: target }, "Failed to read reviewed resume policies manifest; failing closed to []");
    return Object.freeze([]);
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch (err) {
    logger.warn({ err, manifestPath: target }, "Invalid JSON in reviewed resume policies manifest; failing closed to []");
    return Object.freeze([]);
  }
  const validated = reviewedResumePoliciesManifestSchema.safeParse(parsedJson);
  if (!validated.success) {
    logger.warn({ issues: validated.error.issues, manifestPath: target }, "Schema validation failed for reviewed resume policies manifest; failing closed to []");
    return Object.freeze([]);
  }
  return Object.freeze(validated.data);
}

export const REVIEWED_RESUME_POLICIES: readonly ReviewedResumePolicy[] = loadReviewedResumePolicies();
