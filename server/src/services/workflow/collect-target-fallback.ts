import { and, desc, eq } from "drizzle-orm";
import { workflowTransitionEvents, type Db } from "@paperclipai/db";
type Rec = Record<string, unknown>;
const rec = (value: unknown): Rec => value && typeof value === "object" && !Array.isArray(value) ? value as Rec : {};
const text = (value: unknown): string | null => typeof value === "string" && value.trim() ? value.trim() : null;

export type CollectTargetAttempt = { kind: string; url: string; status: number | null };
export type CollectTargetContract = {
  inputField: string; primaryUrl: string; userSupplied: boolean; userCorrectable: boolean;
  fallbacks: Array<{ kind: string; url: string }>;
};
export type CollectTargetNotFound = {
  type: "collect_target_not_found"; inputField: string; primaryUrl: string;
  userSupplied: boolean; userCorrectable: boolean; attemptedAlternatives: CollectTargetAttempt[];
};

function fallbackUrl(primary: string, raw: unknown): { kind: string; url: string } | null {
  const item = rec(raw), kind = text(item.kind) ?? text(item.type);
  if (!kind) return null;
  try {
    const url = new URL(primary);
    if ((kind === "url" || kind === "alternate_url") && text(item.url)) {
      const explicit = new URL(text(item.url)!);
      return ["http:", "https:"].includes(explicit.protocol) ? { kind, url: explicit.toString() } : null;
    }
    if (kind === "alternate_host" && text(item.host)) { url.host = text(item.host)!; return { kind, url: url.toString() }; }
    if (kind === "alternate_path" && text(item.path)) { url.pathname = text(item.path)!.startsWith("/") ? text(item.path)! : `/${text(item.path)!}`; return { kind, url: url.toString() }; }
    if (kind === "default_branch") {
      const branch = text(item.branch) ?? "main";
      const next = url.pathname.replace(/\/(blob|tree)\/[^/]+/u, `/$1/${branch}`);
      if (next !== url.pathname) { url.pathname = next; return { kind, url: url.toString() }; }
    }
  } catch { return null; }
  return null;
}

export function readCollectTargetContract(parameters: unknown): CollectTargetContract | null {
  const params = rec(parameters), contract = rec(params.collectionTarget);
  const inputField = text(contract.inputField) ?? text(contract.urlField) ?? "url";
  const primaryUrl = text(params[inputField]);
  if (!primaryUrl || (contract.schemaVersion !== 1 && contract.version !== 1)) return null;
  const fallbacks = Array.isArray(contract.fallbacks) ? contract.fallbacks : [];
  return {
    inputField, primaryUrl,
    userSupplied: contract.userSupplied === true,
    userCorrectable: contract.userCorrectable === true,
    fallbacks: fallbacks.map((item) => fallbackUrl(primaryUrl, item))
      .filter((item): item is { kind: string; url: string } => item !== null && item.url !== primaryUrl),
  };
}

export function isCollectionTarget404(error: unknown): boolean {
  return typeof error === "string" && /"targetStatus"\s*:\s*404\b|\b(?:HTTP|status)\s+404\b/i.test(error);
}

export function withCollectionTarget(parameters: unknown, inputField: string, url: string): unknown {
  const params = { ...rec(parameters) };
  delete params.collectionTarget;
  return { ...params, [inputField]: url };
}

export function collectTargetNotFound(contract: CollectTargetContract, attemptedAlternatives: CollectTargetAttempt[]): CollectTargetNotFound {
  return { type: "collect_target_not_found", inputField: contract.inputField, primaryUrl: contract.primaryUrl,
    userSupplied: contract.userSupplied, userCorrectable: contract.userCorrectable, attemptedAlternatives };
}

export function readCollectTargetNotFound(data: unknown): CollectTargetNotFound | null {
  const root = rec(data), value = root.type === "collect_target_not_found" ? root : rec(root.collectTargetNotFound);
  return value.type === "collect_target_not_found" ? value as CollectTargetNotFound : null;
}

export function collectTargetErrorSuffix(value: CollectTargetNotFound): string {
  const alternatives = value.attemptedAlternatives.map((item) => `${item.kind}:${item.url}`).join(", ");
  return `collect_target_not_found inputField=${value.inputField} tried=[${alternatives}]`;
}

export async function loadLatestCollectTargetNotFound(
  db: Pick<Db, "select">, companyId: string, workflowRunId: string,
): Promise<CollectTargetNotFound | null> {
  const [row] = await db.select({ payload: workflowTransitionEvents.payload }).from(workflowTransitionEvents)
    .where(and(eq(workflowTransitionEvents.companyId, companyId), eq(workflowTransitionEvents.workflowRunId, workflowRunId),
      eq(workflowTransitionEvents.eventType, "collect_target_not_found")))
    .orderBy(desc(workflowTransitionEvents.createdAt)).limit(1);
  return readCollectTargetNotFound(row?.payload);
}
