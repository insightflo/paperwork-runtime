<!-- GENERATED FILE — do not edit by hand -->
<!-- Portions adapted from get-bb/bb (docs/lifecycle-diagrams.md @ 34bc22724fca) under MIT — see THIRD_PARTY_LICENSES.md §5. -->
<!-- Source: packages/shared/src/lifecycle/{heartbeat-run,endpoint-task}-lifecycle.ts.
     Regenerate: PAPERWORK_UPDATE_LIFECYCLE_DOC=1 pnpm vitest run packages/shared/src/lifecycle/ -->

# Lifecycle state machines

Rendered from `HEARTBEAT_RUN_LIFECYCLE` and `ENDPOINT_TASK_LIFECYCLE`.

How to read these: each edge groups all moves that transition between the same two
statuses. A label is `move ⟨predicates⟩`; a failing predicate refuses the move and
leaves the status where it is. An **absent** edge means the move is not available from
that status. Terminal statuses have no outgoing edges (strict absorption).

## Heartbeat run

Status writes go only through `setHeartbeatRunStatus` (see
`server/src/services/heartbeat-lifecycle-runner.ts`).

```mermaid
flowchart LR
    __start((start))
    queued["queued"]
    running["running"]
    succeeded["succeeded"]
    failed["failed"]
    cancelled["cancelled"]
    timed_out["timed_out"]
    __start --> queued
    queued -->|"claim.start ⟨notTerminal, hasClaimLease, withinDeadline⟩"| running
    queued -->|"run.fail ⟨notTerminal⟩<br/>reaper.orphan_fail ⟨notTerminal⟩"| failed
    queued -->|"run.cancel ⟨notTerminal⟩"| cancelled
    queued -->|"run.timeout ⟨notTerminal⟩"| timed_out
    running -->|"run.succeed ⟨notTerminal⟩"| succeeded
    running -->|"run.fail ⟨notTerminal⟩<br/>reaper.orphan_fail ⟨notTerminal⟩"| failed
    running -->|"run.cancel ⟨notTerminal⟩"| cancelled
    running -->|"run.timeout ⟨notTerminal⟩"| timed_out
```

## Endpoint task

Guarded in `server/src/services/endpoint-bot-pairing.ts` (`ackTaskResult`).

```mermaid
flowchart LR
    __start((start))
    pending["pending"]
    completed["completed"]
    failed["failed"]
    __start --> pending
    pending -->|"task.complete ⟨deviceNotRevoked, folderPolicyAllowed, notAcked⟩"| completed
    pending -->|"task.fail ⟨deviceNotRevoked, notAcked⟩<br/>task.cancel ⟨notAcked⟩"| failed
```
