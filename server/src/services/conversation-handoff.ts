import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { redactSensitiveText } from "@paperclipai/adapter-utils";

export const HANDOFF_BUDGET_CHARS = 28_000;
export const ROUTINE_HANDOFF_BUDGET_CHARS = 6_000;
export const HANDOFF_START_MARKER = "<<<PAPERWORK_HANDOFF_BEGIN>>>";
export const HANDOFF_END_MARKER = "<<<PAPERWORK_HANDOFF_END>>>";

const SECTION_WEIGHTS = {
  header: 0.08,
  steps: 0.12,
  recent: 0.65,
  archive: 0.15,
} as const;

const OMISSION_MARKER = "\n[...omitted...]\n";
const GRAPHEME_SEGMENTER = new Intl.Segmenter("en", { granularity: "grapheme" });

export interface HandoffMessage {
  id: string;
  role: string;
  text: string;
  capturedSteps?: string | null;
}

export interface ConversationHandoffInput {
  agentName: string;
  fromAdapter?: string | null;
  toAdapter?: string | null;
  reason?: string | null;
  routineMode?: boolean;
  messages: readonly HandoffMessage[];
}

export interface HandoffArtifact {
  filePath: string;
  sha256: string;
  packet: string;
}

export type ReadHandoffResult =
  | { ok: true; sha256: string; packet: string }
  | { ok: false; reason: "missing" | "corrupt" };

export function trimToGraphemeBudget(text: string, maxChars: number): string {
  if (maxChars <= 0 || !text) return "";
  if (text.length <= maxChars) return text;

  const graphemes = Array.from(GRAPHEME_SEGMENTER.segment(text), (seg) => seg.segment);
  if (maxChars <= OMISSION_MARKER.length) {
    let head = "";
    for (const g of graphemes) {
      if (head.length + g.length > maxChars) break;
      head += g;
    }
    return head;
  }

  const usable = maxChars - OMISSION_MARKER.length;
  const headBudget = Math.floor(usable * 0.6);
  const tailBudget = usable - headBudget;

  let head = "";
  let headIdx = 0;
  while (headIdx < graphemes.length && head.length + graphemes[headIdx].length <= headBudget) {
    head += graphemes[headIdx];
    headIdx += 1;
  }

  const tailParts: string[] = [];
  let tailLen = 0;
  let tailIdx = graphemes.length - 1;
  while (tailIdx >= headIdx && tailLen + graphemes[tailIdx].length <= tailBudget) {
    tailParts.push(graphemes[tailIdx]);
    tailLen += graphemes[tailIdx].length;
    tailIdx -= 1;
  }
  tailParts.reverse();
  return `${head}${OMISSION_MARKER}${tailParts.join("")}`;
}

function sanitizeHandoffText(raw: string): string {
  return redactSensitiveText(raw, { keepUnscanned: true })
    .replaceAll(HANDOFF_START_MARKER, "[handoff-begin-escaped]")
    .replaceAll(HANDOFF_END_MARKER, "[handoff-end-escaped]");
}

function sha256Hex(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

export function renderConversationHandoff(input: ConversationHandoffInput): string | null {
  if (input.messages.length === 0) return null;
  const totalBudget = input.routineMode ? ROUTINE_HANDOFF_BUDGET_CHARS : HANDOFF_BUDGET_CHARS;
  const markerOverhead = HANDOFF_START_MARKER.length + HANDOFF_END_MARKER.length + 4;
  const bodyBudget = Math.max(256, totalBudget - markerOverhead);

  const headerBudget = Math.floor(bodyBudget * SECTION_WEIGHTS.header);
  const stepsBudget = Math.floor(bodyBudget * SECTION_WEIGHTS.steps);
  const recentBudget = Math.floor(bodyBudget * SECTION_WEIGHTS.recent);
  const archiveBudget = Math.max(0, bodyBudget - headerBudget - stepsBudget - recentBudget - 16);

  const headerRaw = sanitizeHandoffText(
    [
      `# Handoff: ${input.agentName}`,
      `route=${input.fromAdapter ?? "unknown"}->${input.toAdapter ?? "unknown"}`,
      `reason=${input.reason ?? "unspecified"} turns=${input.messages.length}`,
    ].join(" | "),
  );
  const header = trimToGraphemeBudget(headerRaw, headerBudget);

  const stepLines = input.messages
    .filter((m) => Boolean(m.capturedSteps?.trim()))
    .map((m) => sanitizeHandoffText(`[step:${m.id}] ${m.capturedSteps!.trim()}`));
  const steps = trimToGraphemeBudget(
    stepLines.length > 0 ? `## Steps\n${stepLines.join("\n")}` : "## Steps\n(none)",
    stepsBudget,
  );

  const splitAt = Math.max(0, input.messages.length - 4);
  const archiveMsgs = input.messages.slice(0, splitAt);
  const recentMsgs = input.messages.slice(splitAt);

  const formatTurn = (m: HandoffMessage) => `[${m.role}#${m.id}] ${sanitizeHandoffText(m.text)}`;
  const recent = trimToGraphemeBudget(
    `## Recent\n${recentMsgs.map(formatTurn).join("\n")}`,
    recentBudget,
  );
  const archive = archiveMsgs.length > 0
    ? trimToGraphemeBudget(`## Archive\n${archiveMsgs.map(formatTurn).join("\n")}`, archiveBudget)
    : "## Archive\n(none)";

  const inner = trimToGraphemeBudget(
    [header, steps, recent, archive].join("\n\n"),
    totalBudget - markerOverhead,
  );
  return `${HANDOFF_START_MARKER}\n${inner}\n${HANDOFF_END_MARKER}`;
}

export function handoffFilePath(directory: string, sessionKey: string): string {
  const keyHash = sha256Hex(sessionKey).slice(0, 24);
  return path.join(directory, `handoff-${keyHash}.json`);
}

export async function writeHandoffPacketBeforeBind<T>(params: {
  directory: string;
  sessionKey: string;
  input: ConversationHandoffInput;
  bindSession: (artifact: HandoffArtifact | null) => Promise<T>;
}): Promise<{ artifact: HandoffArtifact | null; result: T }> {
  const packet = renderConversationHandoff(params.input);
  if (packet === null) {
    const result = await params.bindSession(null);
    return { artifact: null, result };
  }

  mkdirSync(params.directory, { recursive: true });
  const filePath = handoffFilePath(params.directory, params.sessionKey);
  const sha256 = sha256Hex(packet);
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}`;
  const payload = JSON.stringify({
    version: 1,
    sessionKey: params.sessionKey,
    sha256,
    packet,
  });
  writeFileSync(tmpPath, payload, "utf8");
  renameSync(tmpPath, filePath);

  const artifact: HandoffArtifact = { filePath, sha256, packet };
  const result = await params.bindSession(artifact);
  return { artifact, result };
}

export async function readAndVerifyHandoffPacket(params: {
  directory: string;
  sessionKey: string;
}): Promise<ReadHandoffResult> {
  const filePath = handoffFilePath(params.directory, params.sessionKey);
  if (!existsSync(filePath)) return { ok: false, reason: "missing" };
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as {
      version?: unknown;
      sessionKey?: unknown;
      sha256?: unknown;
      packet?: unknown;
    };
    if (
      parsed.version !== 1 ||
      parsed.sessionKey !== params.sessionKey ||
      typeof parsed.sha256 !== "string" ||
      typeof parsed.packet !== "string"
    ) {
      return { ok: false, reason: "corrupt" };
    }
    if (sha256Hex(parsed.packet) !== parsed.sha256) {
      return { ok: false, reason: "corrupt" };
    }
    return { ok: true, sha256: parsed.sha256, packet: parsed.packet };
  } catch {
    return { ok: false, reason: "corrupt" };
  }
}

export async function acknowledgeHandoffDelivered(params: {
  directory: string;
  sessionKey: string;
}): Promise<void> {
  const filePath = handoffFilePath(params.directory, params.sessionKey);
  rmSync(filePath, { force: true });
}
