import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { agents } from "./agents.js";
import { companies } from "./companies.js";
import { workflowDefinitions } from "./workflow_definitions.js";

export const WORKFLOW_DEFINITION_REVISION_SOURCES = [
  "baseline",
  "create",
  "update",
  "archive",
  "restore",
] as const;
export type WorkflowDefinitionRevisionSource = (typeof WORKFLOW_DEFINITION_REVISION_SOURCES)[number];

/**
 * [목적] 워크플로 정의의 변경 이력(S7-1). 정의의 생성·수정·보관·복원마다
 * 변경 후 상태 스냅싯 한 줄을 적는다. number는 정의별로 1씩 증가한다.
 * [수정시 영향] 기록은 정의 변경과 같은 트랜잭션에서 이루어져야 하고(스테이지 B1),
 * 스냅싯에 흐름 변수 비밀값이 평문으로 들어가면 안 된다(마스킹 규칙 참조).
 */
export const workflowDefinitionRevisions = pgTable(
  "workflow_definition_revisions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id),
    workflowDefinitionId: uuid("workflow_definition_id")
      .notNull()
      .references(() => workflowDefinitions.id, { onDelete: "cascade" }),
    number: integer("number").notNull(),
    source: text("source").$type<WorkflowDefinitionRevisionSource>().notNull(),
    restoredFromRevisionId: uuid("restored_from_revision_id").references(
      (): AnyPgColumn => workflowDefinitionRevisions.id,
      { onDelete: "set null" },
    ),
    changedKeys: jsonb("changed_keys").$type<string[]>().notNull().default([]),
    snapshot: jsonb("snapshot").$type<Record<string, unknown>>().notNull(),
    actorAgentId: uuid("actor_agent_id").references(() => agents.id, { onDelete: "set null" }),
    actorUserId: text("actor_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    sourceCheck: check(
      "workflow_definition_revisions_source_chk",
      sql`${table.source} IN ('baseline', 'create', 'update', 'archive', 'restore')`,
    ),
    definitionNumberUq: uniqueIndex("workflow_definition_revisions_definition_number_uq").on(
      table.workflowDefinitionId,
      table.number,
    ),
    companyDefinitionNumberIdx: index("workflow_definition_revisions_company_definition_idx").on(
      table.companyId,
      table.workflowDefinitionId,
      table.number,
    ),
  }),
);

export type WorkflowDefinitionRevision = typeof workflowDefinitionRevisions.$inferSelect;
export type NewWorkflowDefinitionRevision = typeof workflowDefinitionRevisions.$inferInsert;
