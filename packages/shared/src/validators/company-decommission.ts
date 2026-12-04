import { z } from "zod";

export const companyDecommissionModeSchema = z.enum(["archive", "purge"]);

export const companyDecommissionRequestSchema = z
  .object({
    mode: companyDecommissionModeSchema.default("archive"),
    confirmCompanyName: z.string().trim().min(1).max(200),
    dryRun: z.boolean().default(false),
    cancelInFlightRuns: z.boolean().default(false),
    reason: z.string().trim().min(1).max(500).optional(),
  })
  .strict();

export type CompanyDecommissionRequestInput = z.infer<typeof companyDecommissionRequestSchema>;
