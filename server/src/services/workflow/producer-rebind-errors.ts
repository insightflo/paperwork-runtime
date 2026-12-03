import type { AutomaticRebindSelection } from "./producer-rebind-issuance.js";
import { HttpError } from "../../errors.js";

type RebindScope = { companyId: string; workflowRunId: string; producerStepId: string; productId: string }
  & AutomaticRebindSelection;

export type ProducerRebindDiagnostic = {
  schemaVersion: "workflow.producer-rebind-diagnostic.v1";
  outcome: "skipped-in-transaction" | "deferred-for-issuance" | "issuance-failed";
  scope: Pick<RebindScope, "companyId" | "workflowRunId" | "producerStepId" | "productId">;
  conflictReason?: string;
};

function diagnostic(scope: RebindScope, outcome: ProducerRebindDiagnostic["outcome"], conflictReason?: string): ProducerRebindDiagnostic {
  return {
    schemaVersion: "workflow.producer-rebind-diagnostic.v1",
    outcome,
    scope: {
      companyId: scope.companyId,
      workflowRunId: scope.workflowRunId,
      producerStepId: scope.producerStepId,
      productId: scope.productId,
    },
    ...(conflictReason ? { conflictReason } : {}),
  };
}

/** Machine-owned request, not an error-message parser or an execution grant. Issuer rechecks all proof. */
export class ProducerRebindRequired extends Error {
  readonly diagnostic: ProducerRebindDiagnostic;
  constructor(readonly scope: RebindScope, outcome: ProducerRebindDiagnostic["outcome"] = "skipped-in-transaction") {
    super("workproduct_selector_stale_producer");
    this.diagnostic = diagnostic(scope, outcome);
  }
}

export class ProducerRebindIssuanceFailed extends Error {
  readonly diagnostic: ProducerRebindDiagnostic;
  constructor(readonly scope: RebindScope, cause: unknown) {
    super("workproduct_selector_stale_producer");
    // Eligibility conflicts are machine-owned codes. Never persist arbitrary SQL/error payloads.
    this.diagnostic = diagnostic(
      scope,
      "issuance-failed",
      cause instanceof HttpError ? cause.message : "producer_rebind_issuer_error",
    );
  }
}
