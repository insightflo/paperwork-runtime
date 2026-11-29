export type ModelTier = "economy" | "standard" | "frontier";

export interface ModelTierRequest {
  complexity: "low" | "medium" | "high";
  risk: "low" | "medium" | "high";
  remainingBudgetRatio: number;
  consecutiveFailures?: number;
  forceMinimumTier?: ModelTier;
}

export interface ModelTierSelection {
  tier: ModelTier;
  reason: string;
  downgradedByBudget: boolean;
  escalatedByFailures: boolean;
}

const TIER_RANK: Record<ModelTier, number> = {
  economy: 0,
  standard: 1,
  frontier: 2,
};

const PROMOTED_TIER: Record<ModelTier, ModelTier> = {
  economy: "standard",
  standard: "frontier",
  frontier: "frontier",
};

function compareTiers(left: ModelTier, right: ModelTier): number {
  return TIER_RANK[left] - TIER_RANK[right];
}

function selectBaseTier(req: ModelTierRequest): ModelTier {
  if (req.risk === "high" || req.complexity === "high") return "frontier";
  if (req.risk === "medium" || req.complexity === "medium") return "standard";
  return "economy";
}

function sanitizeBudgetRatio(value: number): number {
  return Math.min(1, Math.max(0, Number.isFinite(value) ? value : 0));
}

export function selectModelTier(req: ModelTierRequest): ModelTierSelection {
  const baseTier = selectBaseTier(req);
  let tier = baseTier;
  const escalatedByFailures = (req.consecutiveFailures ?? 0) >= 2;
  if (escalatedByFailures) {
    tier = PROMOTED_TIER[tier];
  }

  const preBudgetTier = tier;
  const ratio = sanitizeBudgetRatio(req.remainingBudgetRatio);
  let budgetCappedAt: ModelTier | null = null;
  if (ratio < 0.15 && req.risk !== "high") {
    budgetCappedAt = "economy";
  } else if (ratio < 0.35 && req.risk !== "high" && tier === "frontier") {
    budgetCappedAt = "standard";
  }

  if (budgetCappedAt !== null && compareTiers(tier, budgetCappedAt) > 0) {
    tier = budgetCappedAt;
  } else {
    budgetCappedAt = null;
  }

  let minimumFloorApplied: ModelTier | null = null;
  if (req.forceMinimumTier !== undefined && compareTiers(tier, req.forceMinimumTier) < 0) {
    tier = req.forceMinimumTier;
    minimumFloorApplied = req.forceMinimumTier;
  }

  const downgradedByBudget = budgetCappedAt !== null && compareTiers(tier, preBudgetTier) < 0;
  const reasonParts = [`base=${baseTier}`];
  if (escalatedByFailures) reasonParts.push(`failure-escalation=${preBudgetTier}`);
  if (budgetCappedAt !== null) reasonParts.push(`budget-cap=${budgetCappedAt}@ratio-${ratio.toFixed(2)}`);
  if (minimumFloorApplied !== null) reasonParts.push(`minimum-floor=${minimumFloorApplied}`);

  return {
    tier,
    reason: reasonParts.join(";"),
    downgradedByBudget,
    escalatedByFailures,
  };
}
