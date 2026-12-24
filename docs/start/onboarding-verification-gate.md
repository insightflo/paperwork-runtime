---
title: Onboarding Verification Gate
summary: Zero-impact isolation and readiness contract for install/onboarding changes
---

The onboarding verification gate is the zero-impact boundary for install and onboarding work. It lets documentation, CLI diagnostics, and read-only readiness surfaces evolve without silently changing the database, control-plane execution engine, or global UI foundation.

This page is a contract document. The isolation script is the enforceable repository gate. The HTTP readiness endpoint and `onboardingHints` health fields are specified here so implementation and review can verify the same contract; this document itself does not implement the API.

## Zero-Impact Isolation Gate

Run the gate with either form:

```sh
pnpm check:onboarding-isolation
node scripts/check-onboarding-isolation-gate.mjs --mode onboarding --repo <worktree> --base origin/main
```

Use `--self-test` when changing the checker itself:

```sh
node scripts/check-onboarding-isolation-gate.mjs --self-test
```

The gate compares the selected base with the current branch and also considers staged, unstaged, and untracked files in the target worktree. A passing result must report zero violations before onboarding work is handed off.

## Forbidden surfaces

In `--mode onboarding`, the following surfaces are forbidden unless the program explicitly approves a separate batch:

| Surface | Examples blocked by the gate |
|---------|------------------------------|
| Database and schema | `packages/db/src/migrations/**`, `packages/db/src/schema/**`, `packages/db/drizzle/**` |
| Control plane / execution engine | workflow, heartbeat, mission, operator-decision, execution, and agent-runtime services plus workflow/issue/mission/operator-decision/agent routes |
| Global CSS | `ui/src/index.css` |
| Wave 10A/10B ownership overlap | auth, instance settings, RBAC/access, metrics-health docs, shell/navigation, and their dedicated test files |
| Code line-cap regressions | new or small `.ts`, `.tsx`, `.js`, `.mjs`, `.cjs` files over 1000 lines; legacy files already over 1000 lines must not grow |

Markdown, JSON, YAML, `.env.example`, and shell installer scripts are outside the code line-cap rule as documented program-approved exceptions. That exception does not permit forbidden-path edits.

The gate is a negative-impact check, not proof of product behavior. Pair it with targeted tests, typecheck, public repository hygiene, and runtime/API verification for the change being reviewed.

## Readiness endpoint contract

`GET /api/health/onboarding-readiness` is a read-only instance diagnostics endpoint. It must not mutate state, spawn child processes, probe host CLIs, or expose secrets during a GET request.

Authorization must use exactly this actor predicate:

```ts
req.actor?.type === "board" && req.actor.isInstanceAdmin
```

Do not replace the predicate with a raw `deploymentMode` or `local_trusted` check. Deployment mode is environment context, not proof of actor authorization.

Required status behavior:

| Caller | Required result |
|--------|-----------------|
| Anonymous caller | `401` |
| Board member, viewer, or pending user without instance-admin rights | `403` |
| Agent API key or agent JWT caller | `403`, including under `local_trusted` |
| Board actor with instance-admin rights | `200` |

A keyless local board actor (`source === "local_implicit"`) is not a separate bypass. In the current auth middleware it is normalized as a board actor with instance-admin rights, so it passes only through the same predicate. Agent credentials remain forbidden even under `local_trusted`.

The response may contain secret-free booleans, counts, enum-like states, origin comparisons, and actionable remediation hints. It must not contain API keys, invite tokens, raw SMTP credentials, session secrets, or database connection strings. Counts and hints are acceptable; secret values are not.

## `GET /api/health` onboarding hints

`GET /api/health` remains the public health endpoint. The onboarding addition is backward-compatible and additive:

```json
{
  "status": "ok",
  "onboardingHints": {
    "hasEmailDelivery": true,
    "hasSocialAuth": false
  }
}
```

Contract rules:

- `onboardingHints.hasEmailDelivery` is a boolean indicating whether a password-reset delivery path is configured. It is not proof that an external mail provider accepted a message.
- `onboardingHints.hasSocialAuth` is a boolean indicating whether social authentication is configured. It is not proof that a provider login will succeed.
- Both values are booleans and safe to expose because they reveal configuration presence, not secret material.
- Clients must tolerate the field being absent on older servers.
- The field must not change the existing `status`, `version`, deployment, compatibility, or other health payload behavior.

## Review checklist

Before claiming an onboarding batch is complete, verify and record:

1. `node scripts/check-onboarding-isolation-gate.mjs --mode onboarding --repo <worktree> --base origin/main` exits 0 with zero violations.
2. `node scripts/check-public-repo-hygiene.mjs` exits 0.
3. Targeted install/docs parity tests pass.
4. The CLI typecheck passes.
5. If the readiness API is part of the change, its 401/403/200 matrix and secret-free response are tested directly.
6. `git diff --check` is clean.

A green isolation gate alone is not a product-complete signal. It only proves that the batch stayed inside the approved zero-impact boundary.
