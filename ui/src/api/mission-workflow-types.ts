export type MissionWorkflowToolStepPhase =
  | "pending"
  | "queued"
  | "claimed"
  | "running"
  | "completed"
  | "failed"
  | "skipped";

export interface MissionWorkflowStepToolProgress {
  toolName: string | null;
  phase: MissionWorkflowToolStepPhase;
  queueStatus: string | null;
  requestId: string | null;
  queuedAt: string | null;
  claimedAt: string | null;
  settledAt: string | null;
  completedAt: string | null;
  heartbeatRunId: string | null;
  retryCount: number;
  success: boolean | null;
  argsPreview: string | null;
  outputPreview: string | null;
  error: string | null;
  artifactPath: string | null;
}

export interface MissionWorkflowStepRun {
  id: string;
  workflowRunId: string;
  stepId: string;
  issueId: string | null;
  status: "pending" | "running" | "completed" | "failed" | "skipped";
  startedAt: string | null;
  completedAt: string | null;
}

export interface MissionWorkflowStepIssue {
  id: string;
  identifier: string | null;
  title: string;
  status: string;
  assigneeAgentId: string | null;
}

export interface MissionWorkflowStepWorkProduct {
  id: string;
  title: string;
  type: string;
  url: string | null;
  status: string;
  summary: string | null;
  isPrimary: boolean;
  metadata: Record<string, unknown> | null;
  createdAt: string;
}

/** control-flow 조건부 edge(IF 분기/rework loop). legacy dependencies[] 는 when:"success" 와 동일 의미. */
export interface MissionWorkflowConditionalDependency {
  stepId: string;
  when?:
    | "success"
    | "failure"
    | "qa_request_changes"
    | "always"
    | "condition_true"
    | "condition_false"
    | (string & {});
  isBackEdge?: boolean;
  maxIterations?: number;
}

export interface MissionWorkflowStep {
  stepId: string;
  name: string;
  type: "agent" | "tool";
  agentId: string;
  dependencies: string[];
  conditionalDependencies?: MissionWorkflowConditionalDependency[];
  description: string | null;
  toolNames: string[];
  knowledgeBaseIds: string[];
  status: "pending" | "running" | "completed" | "failed" | "skipped";
  issueId: string | null;
  issue: MissionWorkflowStepIssue | null;
  workProducts: MissionWorkflowStepWorkProduct[];
  startedAt: string | null;
  completedAt: string | null;
  stepRunId?: string | null;
  iterationIndex?: number;
  reworkCap?: number | null;
  capBoost?: number;
  toolProgress?: MissionWorkflowStepToolProgress;
}

export interface MissionWorkflowRunProgress {
  totalSteps: number;
  pendingSteps: number;
  runningSteps: number;
  completedSteps: number;
  failedSteps: number;
  skippedSteps: number;
  resolvedSteps?: number;
  progressPct?: number;
}

export interface MissionWorkflowRun {
  id: string;
  workflowId: string;
  companyId: string;
  missionId: string | null;
  status: "pending" | "running" | "completed" | "failed" | "cancelled";
  triggeredBy: string;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  workflowName: string | null;
  stepRuns: MissionWorkflowStepRun[];
  steps: MissionWorkflowStep[];
  progress: MissionWorkflowRunProgress;
}
