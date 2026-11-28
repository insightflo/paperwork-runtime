export const MAX_REWORK_DELTA_CHARS = 2400;
export const MAX_REWORK_DELTA_DEFECTS = 6;

export interface ReworkDefectItem {
  code: string;
  summary: string;
  file?: string | null;
  blocking?: boolean;
}

export interface DeltaReworkContextInput {
  attemptNumber: number;
  previousRunId?: string | null;
  defects: ReworkDefectItem[];
  changedFiles?: string[];
  maxChars?: number;
}

export interface DeltaReworkContextResult {
  mode: "delta" | "full_first_attempt";
  promptBlock: string;
  includedDefectCount: number;
  omittedDefectCount: number;
  truncated: boolean;
}

export interface WakeupCandidate {
  id: string;
  issueId: string;
  stepKey?: string | null;
  createdAtMs: number;
  status: "queued" | "running" | "completed" | "cancelled";
}

function compactWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function displayValue(value: string | null | undefined, fallback: string): string {
  const compacted = typeof value === "string" ? compactWhitespace(value) : "";
  return compacted.length > 0 ? compacted : fallback;
}

function defectKey(defect: ReworkDefectItem): string {
  return JSON.stringify([defect.code, defect.summary, defect.file ?? ""]);
}

function normalizeMaxChars(maxChars: number | undefined): number {
  if (maxChars === undefined) return MAX_REWORK_DELTA_CHARS;
  if (!Number.isFinite(maxChars)) return MAX_REWORK_DELTA_CHARS;
  return Math.max(0, Math.floor(maxChars));
}

function sliceUtf16Safe(text: string, maxUnits: number): string {
  if (text.length <= maxUnits) return text;
  let end = maxUnits;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

function selectUniquePrioritizedDefects(defects: ReworkDefectItem[]): ReworkDefectItem[] {
  const seen = new Set<string>();
  const prioritized = defects
    .map((defect, index) => ({ defect, index, blocking: defect.blocking !== false }))
    .sort((left, right) => {
      if (left.blocking !== right.blocking) return left.blocking ? -1 : 1;
      return left.index - right.index;
    });
  const unique: ReworkDefectItem[] = [];

  for (const { defect } of prioritized) {
    const key = defectKey(defect);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(defect);
  }

  return unique;
}

function renderDefectLine(defect: ReworkDefectItem, index: number): string {
  const blockingLabel = defect.blocking === false ? "non-blocking" : "blocking";
  const code = displayValue(defect.code, "UNKNOWN");
  const summary = displayValue(defect.summary, "No summary supplied");
  const file = compactWhitespace(defect.file ?? "");
  const fileSuffix = file.length > 0 ? ` (${file})` : "";
  return `${index + 1}. [${blockingLabel}] ${code} — ${summary}${fileSuffix}`;
}

export function buildDeltaReworkContext(input: DeltaReworkContextInput): DeltaReworkContextResult {
  if (input.attemptNumber <= 1) {
    return {
      mode: "full_first_attempt",
      promptBlock: "",
      includedDefectCount: 0,
      omittedDefectCount: 0,
      truncated: false,
    };
  }

  const uniqueDefects = selectUniquePrioritizedDefects(input.defects);
  const includedDefects = uniqueDefects.slice(0, MAX_REWORK_DELTA_DEFECTS);
  const omittedDefectCount = uniqueDefects.length - includedDefects.length;
  const changedFiles = (input.changedFiles ?? [])
    .map((file) => compactWhitespace(file))
    .filter((file) => file.length > 0);
  const lines = [
    "## Delta rework context",
    "",
    `- attemptNumber: ${input.attemptNumber}`,
    `- previousRunId: ${displayValue(input.previousRunId, "not recorded")}`,
    `- changedFiles: ${changedFiles.length > 0 ? changedFiles.join(", ") : "none recorded"}`,
    "",
    "### Prioritized defects",
  ];

  if (includedDefects.length === 0) {
    lines.push("None supplied.");
  } else {
    lines.push(...includedDefects.map((defect, index) => renderDefectLine(defect, index)));
  }

  if (omittedDefectCount > 0) {
    lines.push("", `- Omitted defects: ${omittedDefectCount}`);
  }

  const maxChars = normalizeMaxChars(input.maxChars);
  const fullPromptBlock = lines.join("\n");
  const truncated = fullPromptBlock.length > maxChars;

  return {
    mode: "delta",
    promptBlock: truncated ? sliceUtf16Safe(fullPromptBlock, maxChars) : fullPromptBlock,
    includedDefectCount: includedDefects.length,
    omittedDefectCount,
    truncated,
  };
}

function wakeupGroupKey(candidate: WakeupCandidate): string {
  return JSON.stringify([candidate.issueId, candidate.stepKey ?? ""]);
}

function compareWakeupAge(left: WakeupCandidate, right: WakeupCandidate): number {
  if (left.createdAtMs !== right.createdAtMs) return left.createdAtMs - right.createdAtMs;
  if (left.id < right.id) return -1;
  if (left.id > right.id) return 1;
  return 0;
}

export function findSupersededQueuedWakeupIds(candidates: WakeupCandidate[]): string[] {
  const queuedGroups = new Map<string, WakeupCandidate[]>();

  for (const candidate of candidates) {
    if (candidate.status !== "queued") continue;
    const key = wakeupGroupKey(candidate);
    const group = queuedGroups.get(key);
    if (group) {
      group.push(candidate);
    } else {
      queuedGroups.set(key, [candidate]);
    }
  }

  const supersededIds: string[] = [];
  for (const key of [...queuedGroups.keys()].sort()) {
    const group = queuedGroups.get(key);
    if (!group || group.length <= 1) continue;
    const oldestToNewest = [...group].sort(compareWakeupAge);
    supersededIds.push(...oldestToNewest.slice(0, -1).map((candidate) => candidate.id));
  }

  return supersededIds;
}
