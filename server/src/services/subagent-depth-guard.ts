export interface SubagentSpawnRequest {
  currentDepth: number;
  activeChildren: number;
  totalDescendants: number;
  estimatedCostUsd: number;
  remainingBudgetUsd: number;
}

export interface SubagentGuardPolicy {
  maxDepth: number;
  maxConcurrentChildren: number;
  maxTotalDescendants: number;
  minRemainingBudgetUsd?: number;
}

export type SubagentGuardViolation =
  | "max_depth_exceeded"
  | "max_concurrent_children_exceeded"
  | "max_descendants_exceeded"
  | "insufficient_budget";

export interface SubagentGuardDecision {
  allowed: boolean;
  violations: SubagentGuardViolation[];
  nextDepth: number;
  remainingChildrenCapacity: number;
}

function toNonNegativeInteger(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.floor(value));
}

export function evaluateSubagentSpawn(
  req: SubagentSpawnRequest,
  policy: SubagentGuardPolicy,
): SubagentGuardDecision {
  const currentDepth = toNonNegativeInteger(req.currentDepth);
  const activeChildren = toNonNegativeInteger(req.activeChildren);
  const totalDescendants = toNonNegativeInteger(req.totalDescendants);
  const maxDepth = toNonNegativeInteger(policy.maxDepth);
  const maxConcurrentChildren = toNonNegativeInteger(policy.maxConcurrentChildren);
  const maxTotalDescendants = toNonNegativeInteger(policy.maxTotalDescendants);

  const nextDepth = currentDepth + 1;
  const violations: SubagentGuardViolation[] = [];

  if (nextDepth > maxDepth) {
    violations.push("max_depth_exceeded");
  }
  if (activeChildren >= maxConcurrentChildren) {
    violations.push("max_concurrent_children_exceeded");
  }
  if (totalDescendants >= maxTotalDescendants) {
    violations.push("max_descendants_exceeded");
  }

  const minRemainingBudgetUsd = policy.minRemainingBudgetUsd ?? 0;
  if (
    req.remainingBudgetUsd - req.estimatedCostUsd < minRemainingBudgetUsd
    || req.remainingBudgetUsd < req.estimatedCostUsd
  ) {
    violations.push("insufficient_budget");
  }

  return {
    allowed: violations.length === 0,
    violations,
    nextDepth,
    remainingChildrenCapacity: Math.max(0, maxConcurrentChildren - activeChildren),
  };
}
