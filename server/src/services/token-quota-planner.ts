export interface QuotaLaneDemand {
  laneId: string;
  demandTokens: number;
  priority: number;
  floorTokens?: number;
}

export interface QuotaLaneGrant {
  laneId: string;
  grantedTokens: number;
  unmetTokens: number;
  satisfied: boolean;
}

export interface TokenQuotaPlan {
  totalPoolTokens: number;
  grantedTotal: number;
  unallocatedTokens: number;
  grants: QuotaLaneGrant[];
}

interface NormalizedQuotaLaneDemand {
  inputIndex: number;
  laneId: string;
  demandTokens: number;
  priority: number;
  floorTokens: number;
}

function sanitizeNonNegativeInteger(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

function sanitizePriority(value: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function compareAllocationPriority(
  left: NormalizedQuotaLaneDemand,
  right: NormalizedQuotaLaneDemand,
): number {
  if (left.priority > right.priority) return -1;
  if (left.priority < right.priority) return 1;
  if (left.laneId < right.laneId) return -1;
  if (left.laneId > right.laneId) return 1;
  return left.inputIndex - right.inputIndex;
}

export function planTokenQuotaGrants(
  totalPoolTokens: number,
  demands: readonly QuotaLaneDemand[],
): TokenQuotaPlan {
  const pool = sanitizeNonNegativeInteger(totalPoolTokens);
  const seenLaneIds = new Set<string>();
  const lanes = demands.map<NormalizedQuotaLaneDemand>((demand, inputIndex) => {
    if (typeof demand.laneId !== "string" || demand.laneId.trim().length === 0 || seenLaneIds.has(demand.laneId)) {
      throw new TypeError(`demands[${inputIndex}].laneId must be a non-empty, unique string`);
    }
    seenLaneIds.add(demand.laneId);
    const demandTokens = sanitizeNonNegativeInteger(demand.demandTokens);
    const floorTokens = Math.min(
      sanitizeNonNegativeInteger(demand.floorTokens),
      demandTokens,
    );

    return {
      inputIndex,
      laneId: demand.laneId,
      demandTokens,
      priority: sanitizePriority(demand.priority),
      floorTokens,
    };
  });
  const allocationOrder = [...lanes].sort(compareAllocationPriority);
  const grantedByInputIndex = lanes.map(() => 0);
  let remainingPool = pool;

  for (const lane of allocationOrder) {
    if (remainingPool === 0) break;
    const floorGrant = Math.min(lane.floorTokens, remainingPool);
    if (floorGrant === 0) continue;

    grantedByInputIndex[lane.inputIndex] += floorGrant;
    remainingPool -= floorGrant;
  }

  for (const lane of allocationOrder) {
    if (remainingPool === 0) break;
    const remainingDemand = lane.demandTokens - grantedByInputIndex[lane.inputIndex];
    const extraGrant = Math.min(remainingDemand, remainingPool);
    if (extraGrant === 0) continue;

    grantedByInputIndex[lane.inputIndex] += extraGrant;
    remainingPool -= extraGrant;
  }

  const grants = lanes.map<QuotaLaneGrant>((lane) => {
    const grantedTokens = grantedByInputIndex[lane.inputIndex];
    const unmetTokens = Math.max(0, lane.demandTokens - grantedTokens);

    return {
      laneId: lane.laneId,
      grantedTokens,
      unmetTokens,
      satisfied: unmetTokens === 0,
    };
  });
  const grantedTotal = grants.reduce((sum, grant) => sum + grant.grantedTokens, 0);

  return {
    totalPoolTokens: pool,
    grantedTotal,
    unallocatedTokens: pool - grantedTotal,
    grants,
  };
}
