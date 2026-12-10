# CLI Reference

The papercompany CLI is published as `@paperwork/cli`. The package exposes the canonical `paperwork` command and keeps `paperclipai` as a legacy compatibility alias for the same entrypoint.

The CLI requires **Node.js 24.x or newer**. When developing from a cloned repository, use **pnpm 9.15+** as well.

The command supports both:

- instance setup/diagnostics (`onboard`, `doctor`, `configure`, `env`, `allowed-hostname`)
- control-plane client operations (issues, approvals, agents, activity, dashboard)

## Install and First Run

Install-free first-time bootstrap with the published package:

```sh
npx @paperwork/cli onboard --yes
```

`--yes` accepts Quickstart defaults non-interactively and starts papercompany immediately. The default quickstart address is `http://localhost:3100`.

Start the instance again later:

```sh
npx @paperwork/cli run
```

Run diagnostics as machine-readable JSON:

```sh
npx @paperwork/cli doctor --json
```

The examples below use the canonical `paperwork` binary name. When invoking through `npx`, replace `paperwork` with `npx @paperwork/cli`. Inside a cloned repository, use `pnpm paperwork` instead.

## Host Preflight

The zero-side-effect quickstart preflight currently ships as a repository script:

```sh
node scripts/quickstart-preflight.mjs
node scripts/quickstart-preflight.mjs --json
node scripts/quickstart-preflight.mjs --docker
node scripts/quickstart-preflight.mjs --cwd /path/to/repo
```

It checks Node.js 24.x, pnpm 9.15+, ports `3100`/`3200`, and the local `.env` `DATABASE_URL` trap without changing files or starting services. `paperwork preflight` is not registered in the current CLI command inventory; use `paperwork --help` as the authoritative command list.

## Base Usage

Show the command inventory:

```sh
paperwork --help
```

Bootstrap and run in one step:

```sh
paperwork run
```

Choose a local instance:

```sh
paperwork run --instance dev
```

Use an isolated data directory for all default local state (config/context/db/logs/storage/secrets):

```sh
paperwork run --data-dir ./tmp/paperwork-dev
paperwork issue list --data-dir ./tmp/paperwork-dev
```

## Doctor and Repair

Run diagnostic checks:

```sh
paperwork doctor
paperwork doctor --repair
paperwork doctor --fix
paperwork doctor --json
paperwork doctor --repair --yes --json
```

Flag contract:

- `--repair` enables repair prompts for checks that support repair.
- `--fix` is an exact alias for `--repair`.
- `--yes` answers yes to repair prompts but does not enable repair by itself.
- `--json` prints `ok`, `checks`, and `remediationHints` without interactive prompts. Use `--repair --yes --json` for non-interactive repair automation.

Doctor validates the host runtime, config file, deployment/auth mode, agent JWT secret, secrets/storage configuration, database connectivity, LLM provider configuration, log directory, and configured server port.

## Deployment Modes

Mode taxonomy and design intent are documented in `doc/DEPLOYMENT-MODES.md`.

Current CLI behavior:

- `paperwork onboard` and `paperwork configure --section server` set deployment mode in config
- runtime can override mode with `PAPERCLIP_DEPLOYMENT_MODE`
- `paperwork run` and `paperwork doctor` do not expose a direct `--mode` flag

Target behavior is documented in `doc/DEPLOYMENT-MODES.md` section 5.

Allow an authenticated/private hostname (for example custom private DNS):

```sh
paperwork allowed-hostname my-private-host
```

## Client Options

All client commands support:

- `--data-dir <path>`
- `--api-base <url>`
- `--api-key <token>`
- `--context <path>`
- `--profile <name>`
- `--json`

Company-scoped commands also support `--company-id <id>`.

Setup commands (`onboard`, `doctor`, `env`, `configure`, `run`, `db:backup`) use `-c/--config` and `-d/--data-dir` instead of the control-plane client context options.

## Context Profiles

Store local defaults in `~/.paperclip/context.json`:

```sh
paperwork context set --api-base http://localhost:3100 --company-id <company-id>
paperwork context show
paperwork context list
paperwork context use default
```

To avoid storing secrets in context, set `apiKeyEnvVarName` and keep the key in env:

```sh
paperwork context set --api-key-env-var-name PAPERCLIP_API_KEY
export PAPERCLIP_API_KEY=...
```

`PAPERCLIP_API_KEY` remains the runtime compatibility variable consumed by local agent and client paths.

## Company Commands

```sh
paperwork company list
paperwork company get <company-id>
paperwork company delete <company-id-or-prefix> --yes --confirm <same-id-or-prefix>
```

Examples:

```sh
paperwork company delete PAP --yes --confirm PAP
paperwork company delete 5cbe79ee-acb3-4597-896e-7662742593cd --yes --confirm 5cbe79ee-acb3-4597-896e-7662742593cd
```

Notes:

- Deletion is server-gated by `PAPERCLIP_ENABLE_COMPANY_DELETION`.
- With agent authentication, company deletion is company-scoped. Use the current company ID/prefix (for example via `--company-id` or `PAPERCLIP_COMPANY_ID`), not another company.

## Issue Commands

```sh
paperwork issue list --company-id <company-id> [--status todo,in_progress] [--assignee-agent-id <agent-id>] [--match text]
paperwork issue get <issue-id-or-identifier>
paperwork issue create --company-id <company-id> --title "..." [--description "..."] [--status todo] [--priority high]
paperwork issue update <issue-id> [--status in_progress] [--comment "..."]
paperwork issue comment <issue-id> --body "..." [--reopen]
paperwork issue checkout <issue-id> --agent-id <agent-id> [--expected-statuses todo,backlog,blocked]
paperwork issue release <issue-id>
```

## Agent Commands

```sh
paperwork agent list --company-id <company-id>
paperwork agent get <agent-id>
paperwork agent local-cli <agent-id-or-shortname> --company-id <company-id>
```

`agent local-cli` is the quickest way to run local Claude/Codex manually as a papercompany agent:

- creates a new long-lived agent API key
- installs missing papercompany skills into `~/.codex/skills` and `~/.claude/skills`
- prints `export ...` lines for `PAPERCLIP_API_URL`, `PAPERCLIP_COMPANY_ID`, `PAPERCLIP_AGENT_ID`, and `PAPERCLIP_API_KEY`

Example for shortname-based local setup:

```sh
paperwork agent local-cli codexcoder --company-id <company-id>
paperwork agent local-cli claudecoder --company-id <company-id>
```

## Approval Commands

```sh
paperwork approval list --company-id <company-id> [--status pending]
paperwork approval get <approval-id>
paperwork approval create --company-id <company-id> --type hire_agent --payload '{"name":"..."}' [--issue-ids <id1,id2>]
paperwork approval approve <approval-id> [--decision-note "..."]
paperwork approval reject <approval-id> [--decision-note "..."]
paperwork approval request-revision <approval-id> [--decision-note "..."]
paperwork approval resubmit <approval-id> [--payload '{"...":"..."}']
paperwork approval comment <approval-id> --body "..."
```

## Activity Commands

```sh
paperwork activity list --company-id <company-id> [--agent-id <agent-id>] [--entity-type issue] [--entity-id <id>]
```

## Dashboard Commands

```sh
paperwork dashboard get --company-id <company-id>
```

## Heartbeat Command

`heartbeat run` supports context/api-key options and uses the shared client stack:

```sh
paperwork heartbeat run --agent-id <agent-id> [--api-base http://localhost:3100] [--api-key <token>]
```

## Local Storage Defaults

Default local instance root is `~/.paperclip/instances/default` for compatibility:

- config: `~/.paperclip/instances/default/config.json`
- embedded db: `~/.paperclip/instances/default/db`
- logs: `~/.paperclip/instances/default/logs`
- storage: `~/.paperclip/instances/default/data/storage`
- secrets key: `~/.paperclip/instances/default/secrets/master.key`

Override base home or instance with env vars. `PAPERWORK_HOME` and `PAPERWORK_INSTANCE_ID` are canonical; the legacy `PAPERCLIP_HOME` and `PAPERCLIP_INSTANCE_ID` fallbacks remain accepted:

```sh
PAPERWORK_HOME=/custom/home PAPERWORK_INSTANCE_ID=dev paperwork run
```

## Storage Configuration

Configure storage provider and settings:

```sh
paperwork configure --section storage
```

Supported providers:

- `local_disk` (default; local single-user installs)
- `s3` (S3-compatible object storage)
