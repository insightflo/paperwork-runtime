import { z } from "zod";

// The key identifies a request, not permission. Preserve its bytes for later exact-key comparison.
export const ownerHumanRequestSchema = z.object({
  schemaVersion: z.literal(1),
  requestKey: z.string().min(1).refine((value) => value.trim().length > 0, {
    message: "requestKey must not be blank",
  }),
  expectedCurrentLifetimeId: z.string().uuid().nullable(),
}).strict();

export const ownerHumanOptionEvidenceRefSchema = z.object({
  label: z.string().trim().min(1).max(120),
  href: z.string().trim().min(1).max(2_000).refine(
    (v) => v.startsWith("/") || /^https?:\/\//i.test(v),
    "Expected app path or HTTP(S) URL",
  ),
}).strict();

export const ownerHumanStructuredOptionSchema = z.object({
  id: z.string().trim().min(1).max(80).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/).optional(),
  label: z.string().trim().min(1).max(160),
  action: z.string().trim().min(1).max(80),
  outcomeSummary: z.string().trim().min(1).max(400),
  description: z.string().trim().max(1_000).nullable().optional(),
  recommended: z.boolean().optional(),
  recommendationReason: z.string().trim().max(1_000).nullable().optional(),
  evidenceRefs: z.array(ownerHumanOptionEvidenceRefSchema).max(10).optional(),
}).strict();

export const ownerHumanStructuredOptionsSchema = z.array(ownerHumanStructuredOptionSchema).min(2).max(12);
export type OwnerHumanStructuredOption = z.infer<typeof ownerHumanStructuredOptionSchema>;
