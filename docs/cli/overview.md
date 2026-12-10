---
title: CLI Overview
summary: CLI installation and setup
---

The papercompany CLI handles instance setup, diagnostics, and control-plane operations.

## Installation & Execution Modes

### Published CLI — run a host instance

Use the published package when you want to install or operate Paperwork without cloning this repository:

```sh
npx @paperwork/cli onboard --yes
npx @paperwork/cli run
npx @paperwork/cli doctor --json
```

- Requires **Node.js 24.x or newer**.
- `@paperwork/cli` exposes the canonical `paperwork` command; `paperclipai` remains as a legacy compatibility alias.
- Quickstart onboarding uses port `3100` by default unless `PORT` or the saved config says otherwise.

### Repo-local CLI — develop from a source checkout

Use the repo-local form only inside a cloned `paperwork-runtime` repository:

```sh
pnpm install
pnpm paperwork --help
pnpm paperwork run
```

- Requires **Node.js 24.x or newer** and **pnpm 9.15+**.
- Runs the CLI from the checked-out source tree rather than the published package.
- The repo development server normally uses port `3200` unless `PORT` is set.

The examples below use the repo-local `pnpm paperwork` form. When using the published CLI, replace `pnpm paperwork` with `npx @paperwork/cli`.

## Usage

```sh
pnpm paperwork --help
```

## Client Options

Control-plane (client) commands — issues, agents, approvals, activity, dashboard, company, plugin, auth — support these options:

| Flag | Description |
|------|-------------|
| `-C, --company-id <id>` | Company ID (required by company-scoped commands) |
| `--api-base <url>` | API base URL |
| `--api-key <token>` | API authentication token |
| `--context <path>` | Context file path |
| `--profile <name>` | Context profile name |
| `--json` | Output as JSON |

Setup commands (`onboard`, `doctor`, `env`, `configure`, `run`, `db:backup`) do **not** support these options — they use `-c/--config` and `-d/--data-dir` instead.

For clean local instances, pass `--data-dir` on the command you run:

```sh
pnpm paperwork run --data-dir ./tmp/paperwork-dev
```

## Context Profiles

Store defaults to avoid repeating flags:

```sh
# Set defaults
pnpm paperwork context set --api-base http://localhost:3200 --company-id <id>

# View current context
pnpm paperwork context show

# List profiles
pnpm paperwork context list

# Switch profile
pnpm paperwork context use default

# Set a profile
pnpm paperwork context set --profile ops --api-base http://localhost:3200

# JSON output
pnpm paperwork context list --json
```

To avoid storing secrets in context, use an env var:

```sh
pnpm paperwork context set --api-key-env-var-name PAPERCLIP_API_KEY
export PAPERCLIP_API_KEY=...
```

Context is stored at `~/.paperclip/context.json` by default. `PAPERWORK_HOME` is the canonical override; the legacy `PAPERCLIP_HOME` fallback is still accepted for compatibility.

## Command Categories

The CLI has two categories:

1. **[Setup commands](/cli/setup-commands)** — instance bootstrap, diagnostics, configuration
2. **[Control-plane commands](/cli/control-plane-commands)** — issues, agents, approvals, activity
