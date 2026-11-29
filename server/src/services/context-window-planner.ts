const TRUNCATION_MARKER = "...[truncated]";

export interface ContextSectionRequest {
  name: string;
  content: string;
  priority: number;
  required?: boolean;
}

export interface AllocatedSection {
  name: string;
  content: string;
  originalChars: number;
  allocatedChars: number;
  truncated: boolean;
  dropped: boolean;
}

export interface ContextWindowPlan {
  sections: AllocatedSection[];
  totalAllocatedChars: number;
  totalDroppedChars: number;
  remainingChars: number;
}

function sanitizeMaxChars(maxChars: number): number {
  if (Number.isNaN(maxChars)) return 0;
  return Math.max(0, Math.floor(maxChars));
}

export function planContextWindowAllocation(
  sections: ContextSectionRequest[],
  maxChars: number,
): ContextWindowPlan {
  let remainingChars = sanitizeMaxChars(maxChars);
  const allocatedSections = new Array<AllocatedSection>(sections.length);
  const allocationOrder = sections
    .map((section, index) => ({ section, index }))
    .sort((left, right) => {
      const requiredDelta = Number(right.section.required === true) - Number(left.section.required === true);
      if (requiredDelta !== 0) return requiredDelta;
      if (left.section.priority !== right.section.priority) {
        return left.section.priority - right.section.priority;
      }
      return left.index - right.index;
    });

  let totalAllocatedChars = 0;
  let totalDroppedChars = 0;

  for (const { section, index } of allocationOrder) {
    const originalChars = section.content.length;
    let content = section.content;
    let allocatedChars = originalChars;
    let truncated = false;
    let dropped = false;

    if (originalChars > 0) {
      if (remainingChars <= 0) {
        if (section.required === true) {
          content = TRUNCATION_MARKER;
          allocatedChars = content.length;
          truncated = true;
        } else {
          content = "";
          allocatedChars = 0;
          dropped = true;
          totalDroppedChars += originalChars;
        }
      } else if (remainingChars < originalChars) {
        if (section.required === true) {
          const contentPrefixChars = Math.max(0, remainingChars - TRUNCATION_MARKER.length);
          content = `${section.content.slice(0, contentPrefixChars)}${TRUNCATION_MARKER}`;
        } else {
          content = section.content.slice(0, remainingChars);
        }
        allocatedChars = content.length;
        truncated = true;
      }
    }

    if (!dropped) {
      remainingChars = Math.max(0, remainingChars - allocatedChars);
      totalAllocatedChars += allocatedChars;
    }

    allocatedSections[index] = {
      name: section.name,
      content,
      originalChars,
      allocatedChars,
      truncated,
      dropped,
    };
  }

  return {
    sections: allocatedSections,
    totalAllocatedChars,
    totalDroppedChars,
    remainingChars,
  };
}
