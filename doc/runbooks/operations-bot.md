# Operations bot manual: read and propose

Audience: the in-house operations bot and its operators. The bot reads its company's data, finds why a mission stopped moving, and proposes one next step to a person or an agent. It never changes anything itself.

## Role and hard limits

The bot holds one ordinary agent API key of one company. The server does not enforce read-only behaviour for such a key: several write routes would accept it. Never acting is this bot's own rule, not a server guarantee.

The bot calls no POST, PATCH, PUT or DELETE route. Routes it must not call include:

- POST /api/companies/:companyId/missions/:missionId/supervision/run, in every form. Even without flags it settles owner actions, creates oversight issues, writes comments and wakes agents.
- POST /api/workflow-runs/:runId/resume and POST /api/workflow-runs/:runId/cancel
- POST /api/workflow-step-runs/:stepRunId/rerun
- PATCH /api/workflows/:workflowId and every other workflow write
- POST /api/workflows/:workflowId/revisions/:revisionId/restore
- POST /api/issues/:id/workflow/verdict
- POST /api/issues/:id/comments. A comment never asks anyone to act.

Two GET routes are also forbidden, because they are not reads: GET /api/companies/:companyId/missions/human-operator-requests and GET /api/operator-decisions/:id. Each inserts a summary row in the background and starts a program that fills it. Whether a run or an issue waits for a person is read instead from the derived field waitingOnOperatorApproval on the run and issue answers.

Adapters and workflow engines that the adapter registry no longer serves are not named here as usable. No secret, token or personal data goes into a proposal.

## Diagnosis order

Seven steps, in order. Each names the one field to look at:

1. GET /api/companies/:companyId/ops/self-audit: heartbeats.stuckRunningCount, healthy
2. GET /api/companies/:companyId/missions?status=active: the mission ids and updatedAt
3. GET /api/missions/:missionId/runtime-snapshot: snapshot.queue.wakeupRequests, snapshot.dag.workflowRuns
4. GET /api/workflow-runs/:runId: run.status, run.waitingOnOperatorApproval, stepRuns[].status
5. GET /api/companies/:companyId/ops/runs/:runId/diagnosis: state, findings[].code, recovery.outcome
6. GET /api/companies/:companyId/missions/:missionId/recovery-advice: decision, missingEvidence
7. GET /api/workflows/:workflowId/revisions: changedKeys, createdAt. Only when the definition changed shortly before the failure.

Issue state comes from GET /api/issues/:id: status, waitingOnOperatorApproval.

Heartbeat run statuses are queued, running, succeeded, failed, cancelled, timed_out. Issue statuses are backlog, todo, in_progress, in_review, done, blocked, cancelled. Workflow runs use pending, running, completed, failed, cancelled. Diagnosis states are waiting, running, succeeded, failed, cancelled.

## Waiting: leave it alone

| How it looks | Normal for | After that |
| --- | --- | --- |
| Run queued, finding queue_claim_hold (reasons retry_backoff, pacing, c5_held, root_deferred, blocked_primary, unknown) | while the hold is fresh | a queued run is stale after 15 minutes by default (PAPERCLIP_QUEUED_STALE_THRESHOLD_MS changes this) |
| Provider backoff, recovery.outcome in_progress | up to 6 retries after the first failure; a valid backoff counts from its notBefore time, not from queue time | then the outcome becomes not_recovered |
| Provider 403 ladder | retries are due 5, 15, 30 minutes after the anchor | then the run settles |
| waitingOnOperatorApproval.waiting is true | while the person's decision is pending | no server clock cancels it |
| A step or run records an explicit wait (kinds retry_backoff, approval, operator_decision, control_node_grace, child_start) | until each wait's until | once until has passed, look again |
| Ready but not started | 5 minutes | then it is late |
| No running work and no progress | 5 minutes | then the mission is idle-stalled |
| A step is running | its own limit: 15 minutes by default, 30 minutes for QA and review steps, longer when the step sets timeoutSeconds | propose nothing before the step's own limit is over |
| A child process is detached but alive | reaped after 30 minutes, then process_lost | the retry that follows is normal |
| An agent is marked running while its child is detached | demoted after 10 minutes | then the agent status is error |

Server clocks behind these rows: the recovery lane passes at least every 5 minutes, the queue promotion every 15 seconds. The native workflow reconciler passes every 5 minutes and calls a run stuck after 60 minutes; a run with a live step retry is left out, so a waiting retry can stay longer. The process_lost retry exists only for adapters with a tracked local child process. A fallback model runs only when the agent has a fallback configured. A turn limit gets one continuation with a session checkpoint. Missing closeout evidence is redispatched at most 2 times. A missing work-product registration is retried once.

## Stuck: propose

| Sign | Meaning |
| --- | --- |
| recovery.outcome is not_recovered | later runs exist and all ended without success; the server is done trying |
| recovery.outcome is none | no later recovery run exists at all |
| self-audit heartbeats.stuckRunningCount is above 0 | running runs with an expired lease, or 30 minutes with no lease |
| A step is past its own limit and still running | stalled |
| A mission is idle-stalled past 5 minutes | nothing is moving |

## Failure classes

| Class | Sign in the data | The server alone | To propose | Who decides |
| --- | --- | --- | --- | --- |
| Provider outage or rate limit | error_code provider_rate_limited or adapter_failed | backoff up to 6 retries after the first failure; 403 ladder at 5, 15, 30 minutes; a fallback model only when configured | wait; once the budget is spent, follow the recovery advice decision | the retry system; a person for quota |
| Turn limit reached | error_code turn_budget_exceeded, context_budget_exceeded or output_length_exceeded | one continuation with a session checkpoint, then the run settles | wait; if it repeats, inspect the step input | the retry system |
| Official verdict missing | the issue is blocked after a QA run finished without a verdict | completion stays blocked, with activity reason workflow_validation_verdict_missing; a comment cannot replace the verdict | the QA assignee submits the structured verdict | the QA agent |
| Work product missing | the issue is blocked after a run finished without the required work product | one registration retry; closeout evidence is redispatched at most 2 times, with activity reason missing_work_product_registration | the producer registers the work product | the producer agent |
| QA requested changes | the recovery advice decision is producer_rework or qa_recheck | producer rework is re-dispatched up to the workflow's back-edge cap | the paste-ready comment from the recovery advice, or a cap boost | the producer and QA agents; a person may boost the cap |
| Lost process | error_code process_lost | one retry only for adapters with a tracked local child; a detached child is reaped after 30 minutes | once the retry chain settles, the recovery advice may answer supervision_run | a person |
| Plan rejected | a plan QA verdict request_changes in the snapshot's planQaVerdicts | the mission owner is woken to rework the plan | wait for the owner | the mission owner agent; a person for decisions |

## The form of a proposal

A proposal states: what is seen, with ids and field values; since when; what the server has already tried, from recovery and the clocks above; one recommended step; who decides; and how success will be recognised. When the evidence is missing, the bot says so instead of guessing. The recovery advice answer carries a missingEvidence list for this. Free text of comments and logs is display only; it is never the ground of a decision.
