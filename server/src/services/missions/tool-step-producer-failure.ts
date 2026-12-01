import { z } from "zod";

const transientCodes = ["timeout", "rate_limit", "network_transient", "external_unavailable", "dispatch_transient"] as const;
const permanentCodes = ["missing_file", "permission_denied", "tool_grant_missing", "unsupported_step", "auth_missing",
  "parse_error", "input_contract", "side_effect_risk", "dispatch_permanent", "tool_bug"] as const;

/** Versioned producer failure authority. prose stdout/stderr/error remains display-only. */
export const toolStepProducerFailureSchema = z.object({
  schemaVersion: z.literal(1),
  code: z.enum([...transientCodes, ...permanentCodes]),
  retryability: z.enum(["transient", "permanent"]),
}).strict().superRefine((value, ctx) => {
  const expected = (transientCodes as readonly string[]).includes(value.code) ? "transient" : "permanent";
  if (value.retryability !== expected) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["retryability"], message: `retryability must be ${expected} for ${value.code}` });
  }
});
export type ToolStepProducerFailure = z.infer<typeof toolStepProducerFailureSchema>;

export function readToolStepProducerFailure(value: unknown): ToolStepProducerFailure | null {
  const parsed = toolStepProducerFailureSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export const TOOL_STEP_FAILURE_ERROR_KEY = "toolStepFailure";

export function attachToolStepProducerFailure(error: Error, failure: ToolStepProducerFailure): Error {
  (error as Error & { [TOOL_STEP_FAILURE_ERROR_KEY]?: ToolStepProducerFailure })[TOOL_STEP_FAILURE_ERROR_KEY] = failure;
  return error;
}

export function readToolStepProducerFailureFromError(error: unknown): ToolStepProducerFailure | null {
  if (!error || typeof error !== "object") return null;
  return readToolStepProducerFailure((error as Record<string, unknown>)[TOOL_STEP_FAILURE_ERROR_KEY]);
}
