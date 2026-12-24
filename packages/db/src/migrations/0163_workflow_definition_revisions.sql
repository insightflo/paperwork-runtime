CREATE TABLE "workflow_definition_revisions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"workflow_definition_id" uuid NOT NULL,
	"number" integer NOT NULL,
	"source" text NOT NULL,
	"restored_from_revision_id" uuid,
	"changed_keys" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"snapshot" jsonb NOT NULL,
	"actor_agent_id" uuid,
	"actor_user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workflow_definition_revisions_source_chk" CHECK ("workflow_definition_revisions"."source" IN ('baseline', 'create', 'update', 'archive', 'restore'))
);
--> statement-breakpoint
ALTER TABLE "workflow_definition_revisions" ADD CONSTRAINT "workflow_definition_revisions_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_definition_revisions" ADD CONSTRAINT "workflow_definition_revisions_workflow_definition_id_workflow_definitions_id_fk" FOREIGN KEY ("workflow_definition_id") REFERENCES "public"."workflow_definitions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_definition_revisions" ADD CONSTRAINT "workflow_definition_revisions_restored_from_revision_id_workflow_definition_revisions_id_fk" FOREIGN KEY ("restored_from_revision_id") REFERENCES "public"."workflow_definition_revisions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_definition_revisions" ADD CONSTRAINT "workflow_definition_revisions_actor_agent_id_agents_id_fk" FOREIGN KEY ("actor_agent_id") REFERENCES "public"."agents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_definition_revisions_definition_number_uq" ON "workflow_definition_revisions" USING btree ("workflow_definition_id","number");--> statement-breakpoint
CREATE INDEX "workflow_definition_revisions_company_definition_idx" ON "workflow_definition_revisions" USING btree ("company_id","workflow_definition_id","number");
