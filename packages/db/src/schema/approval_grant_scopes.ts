import { sql } from "drizzle-orm";
import { boolean, check, foreignKey, index, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { approvals } from "./approvals.js";
import { companies } from "./companies.js";

export type ApprovalGrantDecision = "approved" | "approvedForSession" | "approvedPolicyAmendment" | "denied";
export type ApprovalGrantScope = "once" | "session" | "localPersistent";

export const approvalGrantScopes = pgTable(
  "approval_grant_scopes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    approvalId: uuid("approval_id"),
    decision: text("decision").$type<ApprovalGrantDecision>().notNull(),
    scope: text("scope").$type<ApprovalGrantScope>().notNull(),
    sessionKey: text("session_key"),
    toolName: text("tool_name").notNull(),
    prefixTokens: jsonb("prefix_tokens").$type<string[]>().notNull().default([]),
    protectedWrite: boolean("protected_write").notNull().default(false),
    requirementId: text("requirement_id"),
    grantedByUserId: text("granted_by_user_id"),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    // Drizzle 0.38.4 omits partial-column ON DELETE SET NULL ("approval_id"); enforced by 0152 DDL.
    companyApprovalFk: foreignKey({
      name: "approval_grant_scopes_company_approval_fk",
      columns: [t.companyId, t.approvalId],
      foreignColumns: [approvals.companyId, approvals.id],
    }),
    decisionScopeCheck: check(
      "approval_grant_scopes_decision_scope_check",
      sql`(${t.decision} = 'approved' AND ${t.scope} = 'once') OR (${t.decision} = 'approvedForSession' AND ${t.scope} = 'session') OR (${t.decision} = 'approvedPolicyAmendment' AND ${t.scope} = 'localPersistent') OR (${t.decision} = 'denied' AND ${t.scope} = 'once')`,
    ),
    sessionKeyCheck: check(
      "approval_grant_scopes_session_key_check",
      sql`${t.scope} <> 'session' OR (${t.sessionKey} IS NOT NULL AND btrim(${t.sessionKey}) <> '')`,
    ),
    protectedWriteCheck: check(
      "approval_grant_scopes_protected_write_check",
      sql`NOT ${t.protectedWrite} OR ${t.scope} = 'once'`,
    ),
    toolNameCheck: check(
      "approval_grant_scopes_tool_name_check",
      sql`btrim(${t.toolName}) <> '' AND jsonb_typeof(${t.prefixTokens}) = 'array'`,
    ),
    companySessionActiveIdx: index("approval_grant_scopes_company_session_active_idx")
      .on(t.companyId, t.sessionKey, t.toolName)
      .where(sql`${t.scope} = 'session' AND ${t.revokedAt} IS NULL AND ${t.decision} <> 'denied'`),
    companyPersistentActiveIdx: index("approval_grant_scopes_company_persistent_active_idx")
      .on(t.companyId, t.toolName)
      .where(sql`${t.scope} = 'localPersistent' AND ${t.revokedAt} IS NULL AND ${t.decision} <> 'denied'`),
    companyApprovalIdx: index("approval_grant_scopes_company_approval_idx")
      .on(t.companyId, t.approvalId)
      .where(sql`${t.approvalId} IS NOT NULL`),
  }),
);
