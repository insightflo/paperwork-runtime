import path from "node:path";
import { and, desc, eq, gt, inArray, isNull, ne, or } from "drizzle-orm";
import type { Db } from "@paperwork/db";
import { approvalGrantScopes, approvals } from "@paperwork/db";
import { conflict, notFound, unprocessable } from "../errors.js";
import { assertApprovalCanBeApproved } from "./human-review-packet.js";

export type ApprovalGrantDecision = typeof approvalGrantScopes.$inferSelect["decision"];
export type ApprovalGrantScope = typeof approvalGrantScopes.$inferSelect["scope"];
export type ApprovalGrantRow = typeof approvalGrantScopes.$inferSelect;

export type ApprovalChoice = {
  decision: ApprovalGrantDecision; scope: ApprovalGrantScope; label: string;
  prefixTokens?: string[]; sessionKey?: string | null; requirementId?: string | null;
};

const FORBIDDEN_SCOPED_TYPES = new Set([
  "workflow_replacement", "org_memory_proposal", "hire_agent",
  "budget_override_required", "bot_channel_owner_approval",
]);
const FORBIDDEN_REUSABLE_TYPES = new Set([
  "approve_ceo_strategy", "external_automation", "policy_change",
]);
const DECISION_TO_SCOPE: Record<ApprovalGrantDecision, ApprovalGrantScope> = {
  approved: "once", approvedForSession: "session", approvedPolicyAmendment: "localPersistent", denied: "once",
};
const PROTECTED_SEGMENTS = new Set([".git", ".ssh", "migrations"]);
const PROTECTED_BASENAMES = new Set([
  ".env", ".envrc", ".bashrc", ".zshrc", ".profile", ".bash_profile", ".zprofile",
  "agents.md", "claude.md", "pnpm-lock.yaml", "package-lock.json",
  "npm-shrinkwrap.json", "yarn.lock", "bun.lock", "bun.lockb",
  "cargo.lock", "poetry.lock", "uv.lock", "gemfile.lock", "composer.lock",
]);
const SHELL_CHAIN_RE = /(?:[;&|><`]|\$\(|\$\{|[\r\n\0])/;
const PRIV_WRAPPER_RE = /^(?:sudo|su|runuser|pkexec|doas|nohup|xargs|timeout|stdbuf|nice|ionice|chrt|setsid)$/i;
const ENV_CMD_RE = /^env$/i;
const SHELL_CMD_RE = /^(?:sh|bash|zsh|dash|ksh|fish|cmd|cmd\.exe|powershell|pwsh)$/i;
const RUNTIME_CMD_RE = /^(?:python|python3|node|ruby|perl)$/i;
const BARE_SHELL_RE = /^(?:sh|bash|zsh|dash|ksh|fish|cmd|cmd\.exe|powershell|pwsh|python|python3|node|ruby|perl)$/i;
const INTERPRETER_EVAL_FLAG_RE = /^(?:\/[ck]|--(?:eval|print|command|encodedcommand|enc)(?:=|$)|-[a-z]*[cep])/i;
const tokenBase = (t: string): string => path.posix.basename(t.replace(/\\/g, "/"));
const isLiteralPrefix = (prefix: readonly string[], full: readonly string[]): boolean =>
  prefix.length <= full.length && prefix.every((t, i) => full[i] === t);

const norm = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>) : {};
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    // Preserve raw \0/\r/\n so downstream SHELL_CHAIN_RE fails closed before any trimming.
    const cleaned = /[\0\r\n]/.test(item) ? item : item.trim();
    if (cleaned) out.push(cleaned);
  }
  return out;
}

export function isProtectedWritePath(_toolName: string, targetPath?: string | null): boolean {
  if (typeof targetPath !== "string" || !targetPath.trim()) return false;
  if (targetPath.includes("\0")) return true;
  const normalized = path.posix.normalize(targetPath.trim().replace(/\\/g, "/")).toLowerCase();
  const segments = normalized.split("/").filter(Boolean);
  if (segments.some((seg) => PROTECTED_SEGMENTS.has(seg))) return true;
  const base = segments[segments.length - 1] ?? "";
  return base === ".env" || base.startsWith(".env.") || PROTECTED_BASENAMES.has(base);
}

function isEffectiveProtectedWrite(input: {
  toolName: string; explicit?: boolean; targetPath?: string | null; tokenLists: ReadonlyArray<readonly string[]>;
}): boolean {
  return Boolean(input.explicit) || isProtectedWritePath(input.toolName, input.targetPath)
    || input.tokenLists.some((list) => list.some((t) => isProtectedWritePath(input.toolName, t)));
}

export function normalizePrefixTokens(raw?: readonly string[] | null, fieldName = "prefixTokens"): string[] {
  if (!raw || raw.length === 0) return [];
  const out: string[] = [];
  for (const token of raw) {
    if (typeof token !== "string" || /[\0\r\n]/.test(token)) {
      throw unprocessable(`${fieldName} contains empty or invalid token`);
    }
    const trimmed = token.trim();
    if (!trimmed) throw unprocessable(`${fieldName} contains empty or invalid token`);
    out.push(trimmed);
  }
  return out;
}

function hasInterpreterEvalInvocation(tokens: readonly string[]): boolean {
  for (let i = 0; i < tokens.length; i += 1) {
    const base = tokenBase(tokens[i] ?? "");
    if (!BARE_SHELL_RE.test(base) || (/^python3?$/i.test(base) && tokens[i + 1] === "-m")) continue;
    for (let j = i + 1; j < tokens.length; j += 1) if (INTERPRETER_EVAL_FLAG_RE.test(tokens[j] ?? "")) return true;
  }
  return false;
}

export function hasUnsafeShellPrefix(tokens: readonly string[]): boolean {
  if (tokens.length === 0) return false;
  if (tokens.some((t) => SHELL_CHAIN_RE.test(t) || PRIV_WRAPPER_RE.test(tokenBase(t)) || ENV_CMD_RE.test(tokenBase(t)) || SHELL_CMD_RE.test(tokenBase(t)))) return true;
  if (RUNTIME_CMD_RE.test(tokenBase(tokens[tokens.length - 1] ?? ""))) return true;
  const firstBase = tokenBase(tokens[0] ?? "");
  if (RUNTIME_CMD_RE.test(firstBase) && tokens.length >= 2 && tokens[1]!.startsWith("-") && !(/^python3?$/i.test(firstBase) && tokens[1] === "-m")) return true;
  return hasInterpreterEvalInvocation(tokens);
}

export function matchesPrefixTokens(grantPrefix: readonly string[], requestedTokens: readonly string[]): boolean {
  if (grantPrefix.length === 0 || !isLiteralPrefix(grantPrefix, requestedTokens)) return false;
  if (requestedTokens.some((t) => SHELL_CHAIN_RE.test(t)) || hasUnsafeShellPrefix(grantPrefix) || hasInterpreterEvalInvocation(requestedTokens)) return false;
  for (let i = grantPrefix.length; i < requestedTokens.length; i += 1) {
    const base = tokenBase(requestedTokens[i]!);
    if (PRIV_WRAPPER_RE.test(base) || BARE_SHELL_RE.test(base) || (ENV_CMD_RE.test(base) && i < requestedTokens.length - 1)) return false;
  }
  return true;
}

export function buildServerApprovalChoices(input: {
  toolName: string; prefixTokens?: readonly string[]; commandTokens?: readonly string[];
  targetPath?: string | null; sessionKey?: string | null; protectedWrite?: boolean;
  allowPolicyAmendment?: boolean; requirementId?: string | null;
}): ApprovalChoice[] {
  const toolName = norm(input.toolName);
  if (!toolName) throw unprocessable("toolName is required");
  const prefixTokens = normalizePrefixTokens(input.prefixTokens, "prefixTokens");
  const commandTokens = normalizePrefixTokens(input.commandTokens, "commandTokens");
  const sessionKey = norm(input.sessionKey);
  const requirementId = norm(input.requirementId);
  const effectiveProtectedWrite = isEffectiveProtectedWrite({
    toolName, explicit: Boolean(input.protectedWrite), targetPath: input.targetPath, tokenLists: [commandTokens, prefixTokens],
  });
  const choices: ApprovalChoice[] = [
    { decision: "approved", scope: "once", label: "Approve once", requirementId },
  ];
  const prefixSafe = !hasUnsafeShellPrefix(prefixTokens) && !commandTokens.some((t) => SHELL_CHAIN_RE.test(t));
  const reusablePrefixOk = prefixTokens.length > 0 && (commandTokens.length === 0 || matchesPrefixTokens(prefixTokens, commandTokens));
  if (!effectiveProtectedWrite && sessionKey && prefixSafe && reusablePrefixOk) {
    choices.push({ decision: "approvedForSession", scope: "session", label: "Approve for session", sessionKey, prefixTokens, requirementId });
  }
  if (!effectiveProtectedWrite && input.allowPolicyAmendment && prefixSafe && reusablePrefixOk) {
    choices.push({ decision: "approvedPolicyAmendment", scope: "localPersistent", label: "Always allow prefix", prefixTokens, requirementId });
  }
  choices.push({ decision: "denied", scope: "once", label: "Deny", requirementId });
  return choices;
}

export function approvalGrantScopeService(db: Db) {
  return {
    findMatchingGrant: async (input: {
      companyId: string; toolName: string; commandTokens?: readonly string[];
      targetPath?: string | null; sessionKey?: string | null; protectedWrite?: boolean; now?: Date;
    }): Promise<ApprovalGrantRow | null> => {
      const toolName = norm(input.toolName);
      if (!toolName) return null;
      const commandTokens = normalizePrefixTokens(input.commandTokens, "commandTokens");
      const effectiveProtectedWrite = isEffectiveProtectedWrite({
        toolName, explicit: Boolean(input.protectedWrite), targetPath: input.targetPath, tokenLists: [commandTokens],
      });
      if (effectiveProtectedWrite || commandTokens.some((t) => SHELL_CHAIN_RE.test(t))) return null;
      const now = input.now ?? new Date();
      const sessionKey = norm(input.sessionKey);
      const scopePredicate = sessionKey
        ? or(
            and(eq(approvalGrantScopes.scope, "session"), eq(approvalGrantScopes.sessionKey, sessionKey)),
            eq(approvalGrantScopes.scope, "localPersistent"),
          )
        : eq(approvalGrantScopes.scope, "localPersistent");
      const rows = await db.select().from(approvalGrantScopes).where(and(
        eq(approvalGrantScopes.companyId, input.companyId),
        eq(approvalGrantScopes.toolName, toolName),
        isNull(approvalGrantScopes.revokedAt),
        ne(approvalGrantScopes.decision, "denied"),
        or(isNull(approvalGrantScopes.expiresAt), gt(approvalGrantScopes.expiresAt, now)),
        scopePredicate,
      ));
      const matched = rows.filter((row) =>
        !row.protectedWrite && matchesPrefixTokens(row.prefixTokens ?? [], commandTokens),
      );
      matched.sort((a, b) => {
        const lenDiff = (b.prefixTokens?.length ?? 0) - (a.prefixTokens?.length ?? 0);
        if (lenDiff !== 0) return lenDiff;
        const scopeDiff = (b.scope === "session" ? 1 : 0) - (a.scope === "session" ? 1 : 0);
        if (scopeDiff !== 0) return scopeDiff;
        const timeDiff = b.createdAt.getTime() - a.createdAt.getTime();
        return timeDiff !== 0 ? timeDiff : b.id.localeCompare(a.id);
      });
      return matched[0] ?? null;
    },

    resolveScopedApproval: async (input: {
      approvalId: string; companyId?: string; decision: ApprovalGrantDecision; scope: ApprovalGrantScope;
      toolName: string; prefixTokens?: readonly string[]; sessionKey?: string | null; protectedWrite?: boolean;
      expectedRequirementId?: string | null; expiresAt?: Date | null; decidedByUserId: string; decisionNote?: string | null;
    }) => {
      if (DECISION_TO_SCOPE[input.decision] !== input.scope) throw unprocessable(`Decision ${input.decision} does not match scope ${input.scope}`);
      const inputToolName = norm(input.toolName);
      if (!inputToolName) throw unprocessable("toolName is required");
      const prefixTokens = normalizePrefixTokens(input.prefixTokens);
      const inputSessionKey = norm(input.sessionKey);
      const now = new Date();
      if (input.expiresAt && input.expiresAt.getTime() <= now.getTime()) throw unprocessable("expiresAt must be in the future");
      if (input.scope === "session" && !inputSessionKey) throw unprocessable("sessionKey is required for session-scoped approval");
      if (input.scope === "localPersistent" && prefixTokens.length === 0) throw unprocessable("prefixTokens is required for localPersistent approval");
      if (input.scope !== "once" && prefixTokens.length > 0 && hasUnsafeShellPrefix(prefixTokens)) {
        throw unprocessable("Unsafe shell chaining or bare interpreter prefix is not permitted");
      }

      return db.transaction(async (tx) => {
        const [existing] = await tx.select().from(approvals)
          .where(eq(approvals.id, input.approvalId)).for("update");
        if (!existing || (input.companyId && existing.companyId !== input.companyId)) throw notFound("Approval not found");
        if (FORBIDDEN_SCOPED_TYPES.has(existing.type) || (input.scope !== "once" && FORBIDDEN_REUSABLE_TYPES.has(existing.type))) {
          throw unprocessable(`Approval type ${existing.type} does not allow ${input.scope} grant resolution`);
        }
        const payload = asRecord(existing.payload);
        const existingReqId = norm(payload.requirementId);
        const expectedReqId = norm(input.expectedRequirementId);
        if ((existingReqId !== null || expectedReqId !== null) && existingReqId !== expectedReqId) {
          throw conflict("Approval requirementId mismatch");
        }
        const payloadToolName = norm(payload.toolName);
        if (payloadToolName && payloadToolName !== inputToolName) throw conflict("Approval toolName does not match server payload");
        if (!payloadToolName && input.scope !== "once") throw unprocessable("Non-tool approvals only allow once scope");
        if (input.decision !== "denied") assertApprovalCanBeApproved(existing.type, payload);
        const effectiveToolName = payloadToolName ?? inputToolName;
        const payloadSessionKey = norm(payload.sessionKey);
        if (input.scope === "session" && payloadSessionKey && payloadSessionKey !== inputSessionKey) {
          throw conflict("Approval sessionKey does not match server payload");
        }
        const rawCommandTokens = readStringArray(payload.commandTokens);
        const payloadTokens = rawCommandTokens.length > 0 ? rawCommandTokens : readStringArray(payload.prefixTokens);
        if (input.scope !== "once") {
          if (payloadTokens.some((t) => SHELL_CHAIN_RE.test(t))) throw unprocessable("Shell-chained commands only allow once approval");
          if (payloadTokens.length === 0) throw unprocessable("Reusable approval scopes require command tokens in the approval payload");
          if (prefixTokens.length === 0 || !matchesPrefixTokens(prefixTokens, payloadTokens)) {
            throw unprocessable("prefixTokens must be a non-empty valid prefix of the requested command");
          }
        } else if (payloadTokens.length > 0 && prefixTokens.length > 0 && !isLiteralPrefix(prefixTokens, payloadTokens)) {
          throw unprocessable("prefixTokens must be a valid prefix of the requested command");
        }
        const payloadTargetPath = norm(payload.targetPath ?? payload.path);
        const effectiveProtectedWrite = isEffectiveProtectedWrite({
          toolName: effectiveToolName,
          explicit: Boolean(payload.protectedWrite) || Boolean(input.protectedWrite),
          targetPath: payloadTargetPath,
          tokenLists: [payloadTokens, prefixTokens],
        });
        if (effectiveProtectedWrite && input.scope !== "once") {
          throw unprocessable("Protected writes only allow once approval");
        }
        const targetStatus = input.decision === "denied" ? "rejected" : "approved";
        const [updated] = await tx.update(approvals).set({
          status: targetStatus, decidedByUserId: input.decidedByUserId,
          decisionNote: input.decisionNote ?? null, decidedAt: now, updatedAt: now,
        }).where(and(eq(approvals.id, existing.id), inArray(approvals.status, ["pending", "revision_requested"])))
          .returning();
        if (!updated) throw conflict("Approval already resolved");
        const [grant] = await tx.insert(approvalGrantScopes).values({
          companyId: existing.companyId, approvalId: existing.id, decision: input.decision,
          scope: input.scope, sessionKey: input.scope === "session" ? inputSessionKey : null,
          toolName: effectiveToolName, prefixTokens, protectedWrite: effectiveProtectedWrite,
          requirementId: existingReqId ?? expectedReqId, grantedByUserId: input.decidedByUserId,
          expiresAt: input.expiresAt ?? null,
        }).returning();
        if (!grant) throw conflict("Failed to record approval grant");
        return { approval: updated, grant, applied: true as const };
      });
    },

    listGrants: async (
      companyId: string,
      filters?: { scope?: ApprovalGrantScope; toolName?: string; sessionKey?: string; includeRevoked?: boolean; limit?: number },
    ): Promise<ApprovalGrantRow[]> => {
      const conds = [eq(approvalGrantScopes.companyId, companyId)];
      if (filters?.scope) conds.push(eq(approvalGrantScopes.scope, filters.scope));
      if (filters?.toolName?.trim()) conds.push(eq(approvalGrantScopes.toolName, filters.toolName.trim()));
      if (filters?.sessionKey?.trim()) conds.push(eq(approvalGrantScopes.sessionKey, filters.sessionKey.trim()));
      if (!filters?.includeRevoked) conds.push(isNull(approvalGrantScopes.revokedAt));
      const limit = Math.min(Math.max(filters?.limit ?? 100, 1), 200);
      return db.select().from(approvalGrantScopes).where(and(...conds))
        .orderBy(desc(approvalGrantScopes.createdAt), desc(approvalGrantScopes.id)).limit(limit);
    },

    revokeGrant: async (companyId: string, grantId: string): Promise<ApprovalGrantRow | null> => {
      const [revoked] = await db.update(approvalGrantScopes).set({ revokedAt: new Date() })
        .where(and(
          eq(approvalGrantScopes.id, grantId), eq(approvalGrantScopes.companyId, companyId),
          isNull(approvalGrantScopes.revokedAt),
        )).returning();
      return revoked ?? null;
    },
  };
}
