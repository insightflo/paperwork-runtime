export interface FileSliceRequest {
  path: string;
  totalLines: number;
  focusLines?: readonly number[];
  priority?: number;
}

export interface FileSliceAllocation {
  path: string;
  startLine: number;
  endLine: number;
  allocatedLines: number;
  truncated: boolean;
}

type PreparedFileSliceRequest = {
  index: number;
  path: string;
  priority: number;
  totalLines: number;
  startLine: number;
  endLine: number;
  windowLines: number;
};

function sanitizeNonNegativeInteger(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.floor(value));
}

function prioritizeRequest(request: FileSliceRequest): number {
  const priority = request.priority;
  return typeof priority === "number" && Number.isFinite(priority) ? priority : 0;
}

function prepareRequest(
  request: FileSliceRequest,
  index: number,
  contextRadius: number,
): PreparedFileSliceRequest {
  const totalLines = sanitizeNonNegativeInteger(request.totalLines);
  let startLine = 1;
  let endLine = totalLines;

  const validFocusLines = (request.focusLines ?? []).filter(
    (focusLine) => Number.isInteger(focusLine) && focusLine >= 1 && focusLine <= totalLines,
  );
  if (validFocusLines.length > 0) {
    let minFocus = Number.POSITIVE_INFINITY;
    let maxFocus = Number.NEGATIVE_INFINITY;

    for (const focusLine of validFocusLines) {
      if (focusLine < minFocus) minFocus = focusLine;
      if (focusLine > maxFocus) maxFocus = focusLine;
    }

    startLine = Math.max(1, minFocus - contextRadius);
    endLine = Math.min(totalLines, maxFocus + contextRadius);
  }

  return {
    index,
    path: request.path,
    priority: prioritizeRequest(request),
    totalLines,
    startLine,
    endLine,
    windowLines: Math.max(0, endLine - startLine + 1),
  };
}

function emptyAllocation(path: string, truncated: boolean): FileSliceAllocation {
  return { path, startLine: 0, endLine: 0, allocatedLines: 0, truncated };
}

export function sliceFilesWithinLineBudget(
  requests: readonly FileSliceRequest[],
  maxTotalLines: number,
  contextRadius = 5,
): FileSliceAllocation[] {
  const budget = sanitizeNonNegativeInteger(maxTotalLines);
  const radius = sanitizeNonNegativeInteger(contextRadius);
  const preparedRequests = requests.map((request, index) => prepareRequest(request, index, radius));
  const allocations: FileSliceAllocation[] = new Array<FileSliceAllocation>(requests.length);
  let remainingBudget = budget;

  const allocationOrder = [...preparedRequests].sort((left, right) => {
    if (right.priority !== left.priority) return right.priority - left.priority;
    return left.index - right.index;
  });

  for (const request of allocationOrder) {
    let allocation: FileSliceAllocation;

    if (remainingBudget === 0) {
      allocation = emptyAllocation(request.path, request.totalLines > 0);
    } else if (request.windowLines === 0) {
      allocation = emptyAllocation(request.path, false);
    } else if (remainingBudget < request.windowLines) {
      const endLine = request.startLine + remainingBudget - 1;
      allocation = {
        path: request.path,
        startLine: request.startLine,
        endLine,
        allocatedLines: remainingBudget,
        truncated: true,
      };
      remainingBudget = 0;
    } else {
      allocation = {
        path: request.path,
        startLine: request.startLine,
        endLine: request.endLine,
        allocatedLines: request.windowLines,
        truncated: false,
      };
      remainingBudget -= request.windowLines;
    }

    allocations[request.index] = allocation;
  }

  return allocations;
}
