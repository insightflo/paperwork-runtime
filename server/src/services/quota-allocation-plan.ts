export interface QuotaConsumer {
  id: string;
  weight: number;
  minGuaranteedTokens?: number;
}

export interface QuotaShareResult {
  id: string;
  allocatedTokens: number;
  sharePct: number;
}

interface NormalizedQuotaConsumer {
  index: number;
  id: string;
  weight: number;
  minGuaranteedTokens: number;
}

function sanitizeNonNegativeInteger(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

function sanitizeWeight(value: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return value;
}

function roundToOneDecimal(value: number): number {
  return Math.round(value * 10) / 10;
}

function compareRemainderPriority(
  left: NormalizedQuotaConsumer,
  right: NormalizedQuotaConsumer,
): number {
  if (left.weight !== right.weight) return right.weight - left.weight;
  if (left.id < right.id) return -1;
  if (left.id > right.id) return 1;
  return left.index - right.index;
}

export function allocateWeightedQuotaShares(
  totalTokens: number,
  consumers: ReadonlyArray<QuotaConsumer>,
): QuotaShareResult[] {
  const sanitizedTotalTokens = sanitizeNonNegativeInteger(totalTokens);
  if (consumers.length === 0) return [];

  const normalizedConsumers = consumers.map((consumer, index) => ({
    index,
    id: consumer.id,
    weight: sanitizeWeight(consumer.weight),
    minGuaranteedTokens: sanitizeNonNegativeInteger(consumer.minGuaranteedTokens),
  }));
  const guaranteedTotal = normalizedConsumers.reduce(
    (sum, consumer) => sum + consumer.minGuaranteedTokens,
    0,
  );
  const honorMinimums = guaranteedTotal <= sanitizedTotalTokens;
  const allocations = normalizedConsumers.map((consumer) =>
    honorMinimums ? consumer.minGuaranteedTokens : 0,
  );
  let remainingTokens = honorMinimums
    ? sanitizedTotalTokens - guaranteedTotal
    : sanitizedTotalTokens;
  const totalWeight = normalizedConsumers.reduce((sum, consumer) => sum + consumer.weight, 0);
  const positiveWeightConsumers = normalizedConsumers.filter((consumer) => consumer.weight > 0);

  if (remainingTokens > 0 && totalWeight > 0 && positiveWeightConsumers.length > 0) {
    const tokensBeforeWeightedShares = remainingTokens;
    let floorAllocatedTokens = 0;

    for (const consumer of normalizedConsumers) {
      if (consumer.weight <= 0) continue;
      const exactShare = (consumer.weight / totalWeight) * tokensBeforeWeightedShares;
      const floorShare = Math.min(
        Math.floor(exactShare),
        tokensBeforeWeightedShares - floorAllocatedTokens,
      );
      allocations[consumer.index] += floorShare;
      floorAllocatedTokens += floorShare;
    }

    remainingTokens -= floorAllocatedTokens;
    const remainderRecipients = [...positiveWeightConsumers].sort(compareRemainderPriority);
    let recipientCursor = 0;

    while (remainingTokens > 0) {
      const recipient = remainderRecipients[recipientCursor];
      allocations[recipient.index] += 1;
      remainingTokens -= 1;
      recipientCursor = (recipientCursor + 1) % remainderRecipients.length;
    }
  }

  return normalizedConsumers.map((consumer) => {
    const allocatedTokens = allocations[consumer.index];
    return {
      id: consumer.id,
      allocatedTokens,
      sharePct: sanitizedTotalTokens === 0
        ? 0
        : roundToOneDecimal((allocatedTokens / sanitizedTotalTokens) * 100),
    };
  });
}
