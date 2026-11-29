export interface PromptSectionBudgetSpec {
  name: string;
  minTokens: number;
  maxTokens: number;
  weight: number;
}

export interface AllocatedSectionBudget {
  name: string;
  allocatedTokens: number;
  cappedAtMax: boolean;
  starvedBelowMin: boolean;
}

export interface PromptBudgetAllocationResult {
  totalBudget: number;
  allocatedTotal: number;
  unallocatedTokens: number;
  sections: AllocatedSectionBudget[];
}

interface SanitizedPromptSectionBudgetSpec {
  name: string;
  minTokens: number;
  maxTokens: number;
  weight: number;
  inputIndex: number;
}

export function allocatePromptSectionBudgets(
  totalBudget: number,
  specs: readonly PromptSectionBudgetSpec[],
): PromptBudgetAllocationResult {
  const budget = Math.max(0, Math.floor(Number.isFinite(totalBudget) ? totalBudget : 0));
  const sections: SanitizedPromptSectionBudgetSpec[] = specs.map((spec, inputIndex) => {
    const minTokens = Math.max(0, Math.floor(Number.isFinite(spec.minTokens) ? spec.minTokens : 0));
    const maxTokens = Math.max(
      minTokens,
      Math.floor(Number.isFinite(spec.maxTokens) ? spec.maxTokens : minTokens),
    );
    const weight = Math.max(0, Number.isFinite(spec.weight) ? spec.weight : 0);

    return { name: spec.name, minTokens, maxTokens, weight, inputIndex };
  });

  const allocatedTokens = sections.map(() => 0);
  const starvedBelowMin = sections.map(() => false);
  let remainingTokens = budget;

  for (let index = 0; index < sections.length; index += 1) {
    const minimumGrant = Math.min(sections[index].minTokens, remainingTokens);
    allocatedTokens[index] = minimumGrant;
    remainingTokens -= minimumGrant;
    starvedBelowMin[index] = minimumGrant < sections[index].minTokens;
  }

  while (remainingTokens > 0) {
    const eligibleIndexes: number[] = [];
    let totalWeight = 0;

    for (let index = 0; index < sections.length; index += 1) {
      if (sections[index].weight > 0 && allocatedTokens[index] < sections[index].maxTokens) {
        eligibleIndexes.push(index);
        totalWeight += sections[index].weight;
      }
    }

    if (eligibleIndexes.length === 0) break;

    const floorShares = sections.map(() => 0);
    let floorShareTotal = 0;

    for (const index of eligibleIndexes) {
      const share = Math.floor((sections[index].weight / totalWeight) * remainingTokens);
      floorShares[index] = share;
      floorShareTotal += share;
    }

    let remainderTokens = Math.max(0, remainingTokens - floorShareTotal);
    let distributedTokens = 0;
    let truncatedByCap = false;

    for (const index of eligibleIndexes) {
      const capacity = sections[index].maxTokens - allocatedTokens[index];
      const budgetLeftInRound = remainingTokens - distributedTokens;
      const addition = Math.min(floorShares[index], capacity, budgetLeftInRound);

      if (floorShares[index] > capacity) truncatedByCap = true;
      if (addition > 0) {
        allocatedTokens[index] += addition;
        distributedTokens += addition;
      }
    }

    const remainderOrder = eligibleIndexes.slice().sort((leftIndex, rightIndex) => {
      const left = sections[leftIndex];
      const right = sections[rightIndex];

      if (left.weight > right.weight) return -1;
      if (left.weight < right.weight) return 1;
      if (left.name < right.name) return -1;
      if (left.name > right.name) return 1;
      return left.inputIndex - right.inputIndex;
    });

    for (const index of remainderOrder) {
      if (truncatedByCap || remainderTokens === 0 || distributedTokens >= remainingTokens) break;
      if (allocatedTokens[index] >= sections[index].maxTokens) continue;

      allocatedTokens[index] += 1;
      distributedTokens += 1;
      remainderTokens -= 1;
    }

    if (distributedTokens === 0) break;
    remainingTokens -= distributedTokens;
  }

  const allocatedTotal = allocatedTokens.reduce((sum, tokens) => sum + tokens, 0);

  return {
    totalBudget: budget,
    allocatedTotal,
    unallocatedTokens: budget - allocatedTotal,
    sections: sections.map((section, index) => ({
      name: section.name,
      allocatedTokens: allocatedTokens[index],
      cappedAtMax: allocatedTokens[index] === section.maxTokens && section.maxTokens > 0,
      starvedBelowMin: starvedBelowMin[index],
    })),
  };
}
