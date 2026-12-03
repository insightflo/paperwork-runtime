import { and, eq } from "drizzle-orm";
import { workflowRuns, workflowStepRuns, type Db } from "@paperclipai/db";
import { type WorkProductSelectors } from "@paperclipai/shared/validators/workflow-artifact";
import { type CorrectionSelectedProduct } from "./control-flow/qa-correction-selection.js";
import { selectCheckpointStepOwnedWorkProduct } from "./checkpoint-artifact-adoption.js";

/** Ordinary same-run selector: cross-run approval must never weaken these checks. */
type SameRunScope = {
  companyId: string;
  workflowRunId: string;
  stepId: string;
  selector: WorkProductSelectors[string];
  pinnedId?: string;
};

const SELECTOR_DIAGNOSTIC_SCHEMA_VERSION = "workflow.workproduct-selector-diagnostic.v1" as const;
const WORKPRODUCT_SELECTOR_DIAGNOSTIC_KEY = "workProductSelectorDiagnostic";
const CANDIDATE_TITLE_LIMIT = 8;
const CANDIDATE_TITLE_LENGTH = 160;

export type WorkProductSelectorDiagnostic = {
  schemaVersion: typeof SELECTOR_DIAGNOSTIC_SCHEMA_VERSION;
  kind: "cardinality";
  reason: "zero_active" | "multiple_active";
  candidateCount: number;
  candidateTitles: string[];
  typesProbed: string[];
} | {
  schemaVersion: typeof SELECTOR_DIAGNOSTIC_SCHEMA_VERSION;
  kind: "bytes_mismatch";
  sha256Mismatch: boolean;
  byteSizeMismatch: boolean;
  observedSha256: string;
  sealedSha256: string;
  observedByteSize: number;
  sealedByteSize: number;
};

export function workProductSelectorCardinalityDiagnostic(
  products: ReadonlyArray<{ title: string }>,
  typesProbed: readonly string[],
): WorkProductSelectorDiagnostic {
  return {
    schemaVersion: SELECTOR_DIAGNOSTIC_SCHEMA_VERSION,
    kind: "cardinality",
    reason: products.length === 0 ? "zero_active" : "multiple_active",
    candidateCount: products.length,
    candidateTitles: products.slice(0, CANDIDATE_TITLE_LIMIT).map((product) => product.title.slice(0, CANDIDATE_TITLE_LENGTH)),
    typesProbed: [...typesProbed],
  };
}

export function readWorkProductSelectorDiagnostic(error: unknown): WorkProductSelectorDiagnostic | null {
  if (!error || typeof error !== "object") return null;
  const diagnostic = (error as Record<string, unknown>)[WORKPRODUCT_SELECTOR_DIAGNOSTIC_KEY];
  if (!diagnostic || typeof diagnostic !== "object"
    || (diagnostic as { schemaVersion?: unknown }).schemaVersion !== SELECTOR_DIAGNOSTIC_SCHEMA_VERSION) return null;
  return diagnostic as WorkProductSelectorDiagnostic;
}

export async function selectSameRunWorkProduct(db: Db, scope: SameRunScope): Promise<CorrectionSelectedProduct> {
  const [source] = await db.select({ run: workflowRuns, step: workflowStepRuns }).from(workflowRuns)
    .innerJoin(workflowStepRuns, eq(workflowStepRuns.workflowRunId, workflowRuns.id))
    .where(and(eq(workflowRuns.id, scope.workflowRunId), eq(workflowRuns.companyId, scope.companyId), eq(workflowStepRuns.stepId, scope.stepId)));
  if (!source?.step.issueId || source.step.status !== "completed") throw new Error("workproduct_selector_producer_unavailable");
  return selectCheckpointStepOwnedWorkProduct(db, { scope, run: source.run, step: source.step });
}
