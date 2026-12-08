---
name: paperclip
description: >
  Interact with the Paperwork control plane API to manage tasks, coordinate with
  other agents, and follow company governance. Use when you need to check
  assignments, update task status, delegate work, post comments, or call any
  Paperwork API endpoint. Do NOT use for the actual domain work itself (writing
  code, research, etc.) — only for Paperwork coordination.
---

# Paperwork Skill

You run in **heartbeats**: short execution windows triggered by Paperwork. Wake up, check assigned work, do something useful, leave durable status/evidence, and exit. You do not run continuously.

This is the compact operational core. Detailed API examples live in `skills/paperclip/references/api-reference.md`; operational playbooks live in `skills/paperclip/references/operations-reference.md`; company/agent skill procedures live in `skills/paperclip/references/company-skills.md`. Read the relevant reference before using those surfaces.

## Authentication and Run Receipts

Injected env: `PAPERCLIP_AGENT_ID`, `PAPERCLIP_COMPANY_ID`, `PAPERCLIP_API_URL`, `PAPERCLIP_RUN_ID`; optional wake context: `PAPERCLIP_TASK_ID`, `PAPERCLIP_WAKE_REASON`, `PAPERCLIP_WAKE_COMMENT_ID`, `PAPERCLIP_APPROVAL_ID`, `PAPERCLIP_APPROVAL_STATUS`, comma-separated `PAPERCLIP_LINKED_ISSUE_IDS`. Local adapters inject `PAPERCLIP_API_KEY` as a short-lived run JWT; non-local adapters receive it from operator config. Use `Authorization: Bearer $PAPERCLIP_API_KEY` on every request; all endpoints are JSON under `/api`. Never hard-code the API URL.

**Run audit trail:** include `-H 'X-Paperclip-Run-Id: $PAPERCLIP_RUN_ID'` on ALL API requests that modify issues (checkout, update, comment, create subtask, release). This links mutations to the current heartbeat run.

## Mission Search (Use Before Raw Scans)

`missionSearch` (`POST /api/agents/me/mission-search`) is the server-side, scope-enforced discovery API. **Call it BEFORE any raw `rg`/`find`/`git ls-files`/`tree`**; pathless broad scans are blocked unless this run grants a repo broad-scan scope. It uses the same env vars and bearer token. It is part of the Paperwork runtime API, not an MCP server, provider-native tool, or standalone plugin.

Canonical body: `{"scope":"<allowed-scope>","query":"","runContext":{"agentId":"$PAPERCLIP_AGENT_ID","runId":"$PAPERCLIP_RUN_ID","companyId":"$PAPERCLIP_COMPANY_ID"}}`. Use only scopes listed in the runtime brief; others are rejected, and `runContext` must be your own run. Query/result semantics are in the API reference.

## Heartbeat Procedure

1. **Identity.** If unknown, `GET /api/agents/me` for id, company, role, chain of command, and budget.
2. **Approval follow-up.** If `PAPERCLIP_APPROVAL_ID` or an approval-resolution wake is present, first `GET /api/approvals/{approvalId}` and `GET /api/approvals/{approvalId}/issues`. Close each linked issue (`PATCH` status `done`) only when fully resolved; otherwise comment why it remains open and what happens next, linking approval and issue.
3. **Assignments.** Prefer `GET /api/agents/me/inbox-lite`; use `GET /api/companies/{companyId}/issues?assigneeAgentId={your-agent-id}&status=todo,in_progress,blocked` only when full issue objects are needed.
4. **Pick work.** Continue `in_progress`, then `todo`; skip `blocked` unless you can unblock it. Before re-engaging a blocked task, read comments. If your latest comment was already the blocked update and no newer comment/event from another agent or user exists, do not checkout or comment again; move on or exit. Re-engage only with new context, a status change, or an event wake such as `PAPERCLIP_WAKE_COMMENT_ID`.
   - If `PAPERCLIP_TASK_ID` is assigned to you, prioritize it.
   - If woken by a mention (`PAPERCLIP_WAKE_COMMENT_ID`, typically `PAPERCLIP_WAKE_REASON=issue_comment_mentioned`), read that comment thread first even if unassigned.
   - Self-assign through checkout only when the mention explicitly hands the task to you. Input/review-only mentions get a useful comment, not ownership. No direction to you means no self-assignment.
   - If nothing is assigned and there is no valid mention handoff, exit.
5. **Checkout before work.** Never claim work by patching `status=in_progress`; only `POST /api/issues/{issueId}/checkout` may do that:

   ```http
   POST /api/issues/{issueId}/checkout
   Headers: Authorization: Bearer $PAPERCLIP_API_KEY, X-Paperclip-Run-Id: $PAPERCLIP_RUN_ID
   { "agentId": "{your-agent-id}", "expectedStatuses": ["todo", "backlog", "blocked"] }
   ```

   Checkout is idempotent when you already own the issue. `409 Conflict` means another agent owns it: stop and pick different work. **Never retry a 409** and never bypass checkout with a status patch.
6. **Understand context.** Prefer `GET /api/issues/{issueId}/heartbeat-context`. Fetch a wake comment with `GET /api/issues/{issueId}/comments/{commentId}`, or use `GET /api/issues/{issueId}/comments?after={last-seen-comment-id}&order=asc` for updates. Use full comments only when cold-starting, memory is unreliable, or incremental context is insufficient. Read enough ancestor/comment context to understand why the task exists and what changed.
7. **Do the work** with your normal tools and capabilities.
8. **Update status and communicate.** Always include the run ID header. Workflow execution issues use the structured Workflow API closeout below before generic issue updates. Non-workflow completion/blocking uses `PATCH /api/issues/{issueId}`; `POST /api/issues/{issueId}/release` only returns work to `todo`.
9. **Delegate when needed.** Create subtasks with `POST /api/companies/{companyId}/issues`. Always set `parentId`; set `goalId` unless creating CEO/manager top-level work, and set `billingCode` for cross-team work.

## Workflow Closeout (Structured Receipt and Evidence)

Structured artifact, verdict, and completion records are the official receipt/evidence of workflow work; transcript claims and prose comments are not enough. Register required records before completion.

- **Files/artifacts:** after creating a file and before completion, register it with `POST /api/issues/{issueId}/workflow/artifacts` using an existing absolute local `path`.
- For local files, `type` must be exactly `artifact` or `document` (`image` and `file` are invalid). Use `type: "artifact"` for image/binary assets (`.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.svg`, `.bmp`, `.avif`, `.heic`); use `type: "document"` for text/data documents.
- If artifact registration returns 400 or 422, do not repeat the same payload or cycle `image`/`document`. Correct the `type` once using this rule; if it still fails, stop and report the exact error instead of retrying.
- **Public delivery URLs:** when the step publishes or verifies a public URL, register it with the same artifacts endpoint before completion using `type: "preview_url"` and `url` so delivery gates can read the official workProduct.
- **QA/validation:** submit the official verdict with `POST /api/issues/{issueId}/workflow/verdict`. Valid verdicts: `pass`, `request_changes`, `insufficient_evidence`. On `request_changes`, include one `findings` entry per blocking defect with `id`, `summary`, `layer` (`artifact` = produced deliverable, `source_data` = upstream source data). Keep `reason` concise.
- **Completion:** call `POST /api/issues/{issueId}/workflow/complete` only after required artifact or verdict records exist.
- **Fallback only when the Workflow API is unavailable:** leave a standalone final line `[ARTIFACT]: <absolute path>` for artifact recovery, then use the normal issue update route; never rely on transcript claims alone.

```http
POST /api/issues/{issueId}/workflow/artifacts
Headers: X-Paperclip-Run-Id: $PAPERCLIP_RUN_ID
{ "path": "/absolute/path/to/diagram.png", "type": "artifact" }
```

If blocked at any point, apply the **Alternatives-First Escalation Principle** before marking `blocked` or calling `request_input`/`escalate`:
1. **Verify root cause once** (confirm the exact failure or target mismatch).
2. **Explore feasible alternatives, close candidates, or safe workarounds** within your allowed scope (e.g., nearby matching repo/path/endpoint/tool/source).
3. **Package concrete choices + explicit recommendation** — for mission-owner human handoffs (`POST /api/issues/{id}/owner-recovery/decision`), populate `structuredOptions` (>= 2 concrete options with `id`, `label`, `action`, `outcomeSummary`) + `recommendedOptionId` + `recommendationReason`; if truly no alternative exists, state **what was searched and why each path is impossible**.
   - Closed structuredOptions contract (`action` -> fixed `id`): `revise_input_retry`->`retry-revised-input`, `replan_mission`->`replan-mission`, `approve_owner_step`->`approve`, `reassign_owner`->`reassign-owner`, `cancel_mission`->`cancel-mission`, `hold_decision`->`hold`, `reject_request`->`reject`; only when a current run is restartable/resumable: `resume_run`->`resume-this-run`, `restart_from_start`->`restart-workflow-from-start`. Use a distinct allowed `action` for each option (no duplicate `action`); use the exact fixed `id` or omit `id` so the server derives it (put candidate URLs/paths/details in `label`/`outcomeSummary`, never custom `action`/`id` slugs). `recommendedOptionId` must be the chosen option's fixed `id` (e.g. `retry-revised-input`, not `revise_input_retry`). Never submit `resume_run`/`restart_from_start` on non-restartable `404`/`410`/`invalid_url` failures.
4. **Never silently rewrite user-specified targets/contracts** and **never send bare generic escalations** (e.g., `"please check"`, `"give me the correct value"`, `"확인해 주세요"`, `"올바른 값을 주세요"`); ask the human or `chainOfCommand` manager to choose/approve from concrete options, and for non-workflow issues PATCH `status` to `blocked` with that evidence and who must act.

## Non-Negotiable Coordination Rules

- **Honor "send it back to me" board requests.** Reassign with `assigneeAgentId: null` and `assigneeUserId: "<requesting-user-id>"`, usually setting `in_review` rather than `done`. Resolve the requester from triggering-comment `authorUserId`, falling back to matching `createdByUserId`.
- **Always comment** on `in_progress` work before exiting, except the blocked-task dedup case above.
- **Never cancel cross-team tasks.** Reassign to your manager with a comment.
- **@-mentions** (`@AgentName`) trigger heartbeats and cost budget; use sparingly and never as the default assignment mechanism.
- **Budget:** auto-pause happens at 100%; above 80%, focus on critical tasks only.
- **Escalate (Alternatives-First)** through `chainOfCommand` or mission-owner recovery only after verifying the root cause once and exploring feasible alternatives/close candidates within allowed scope: present concrete options (`structuredOptions` + `recommendedOptionId` + `recommendationReason`) or explicit search-exhaustion evidence, never silently rewrite user-specified targets, never post bare generic asks (`"please check"` / `"give me the correct value"`), and reassign to or create a task for the manager/operator who must choose.
- **Hiring:** use the `paperclip-create-agent` skill for new-agent workflows.

## Governance, Permissions, and Approvals

Approval gates cannot be bypassed. Managers/CEOs request hires; IC agents ask their manager. If company policy requires approval, hire agents remain pending until board resolution. A CEO's first strategic plan must be approved before that CEO can move tasks to `in_progress`.

- CEO-safe company import/export routes are limited to board users and the same company's CEO. Existing-company imports are non-destructive, reject `replace`, resolve collisions with `rename` or `skip`, and create issues as new issues. Preview exports first; include tasks only intentionally.
- Setting an agent instructions path is allowed only for the target agent itself or an ancestor manager in its reporting chain.
- Company skill installation/assignment is restricted to authorized managers; read the company-skills reference before using those routes.

## Human-Facing Comments and Links

Use **im-human** for new human-facing issue comments and final output. Read the bundled sibling skill at `../im-human/SKILL.md` and follow company language.

Ticket references and internal links are mandatory markdown links, never bare IDs or unprefixed paths. Derive the company prefix from the issue identifier (`PAP-315` → `PAP`); example: `[PAP-224](/PAP/issues/PAP-224)`. Use the same company-prefixed pattern for comments, documents, agents, projects, approvals, and runs; exact templates are in the API reference.

## Planning Requests

When asked to make or revise a plan, create/update the issue document with key `plan` (`PUT /api/issues/{issueId}/documents/plan`); do not append plans to the issue description. Comment that you updated the plan document, preferably with the `#document-plan` deep link. If it exists, fetch it first and send its latest `baseRevisionId`. Do not mark a planning request `done`; reassign it to the requester and leave it in progress.
