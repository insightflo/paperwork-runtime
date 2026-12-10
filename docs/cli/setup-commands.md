---
title: Setup Commands
summary: Onboard, run, doctor, and configure
---

Instance setup and diagnostics commands.

The examples use the repo-local `pnpm paperwork` form. With the published CLI, replace `pnpm paperwork` with `npx @paperwork/cli`.

## `paperwork run`

One-command bootstrap and start:

```sh
pnpm paperwork run
```

Does:

1. Creates the local instance directories if needed
2. Starts onboarding when config is missing and the terminal is interactive; in a non-interactive terminal it stops and asks you to run `paperwork onboard` first
3. Runs `paperwork doctor` with automatic repair enabled
4. Starts the server when no doctor check fails

Choose a specific instance:

```sh
pnpm paperwork run --instance dev
```

Repair control:

```sh
pnpm paperwork run --repair     # default: run doctor with auto-repair before start
pnpm paperwork run --no-repair  # skip repair
```

Config and data-dir flags (setup commands use `-c/--config`, `-d/--data-dir` instead of the client options):

```sh
pnpm paperwork run -c ./config.json -d ./data
```

## `paperwork onboard`

Interactive first-time setup:

```sh
pnpm paperwork onboard
```

First prompt:

1. `Quickstart` (recommended): local defaults (embedded database, no LLM provider, local disk storage, default secrets)
2. `Advanced setup`: full interactive configuration

Start immediately after onboarding:

```sh
pnpm paperwork onboard --run
```

Non-interactive defaults + immediate start (opens browser on server listen):

```sh
pnpm paperwork onboard --yes
```

`--yes` is stronger than `--run`: it accepts Quickstart defaults non-interactively and then starts Paperwork. Without `--yes`, the wizard can still ask setup questions; without `--run`, it asks whether to start when the terminal is interactive.

Custom config and data dir:

```sh
pnpm paperwork onboard --config ./config.json --data-dir ./data
```

## `paperwork doctor`

Health checks with optional auto-repair:

```sh
pnpm paperwork doctor
pnpm paperwork doctor --repair
pnpm paperwork doctor --fix       # alias for --repair
pnpm paperwork doctor -y --repair # non-interactive repair
pnpm paperwork doctor --json
pnpm paperwork doctor --config ./config.json --data-dir ./data
```

Repair behavior:

- `--repair` enables repair prompts for checks that support repair.
- `--fix` is exactly an alias for `--repair`; combining both is harmless but unnecessary.
- `-y/--yes` answers yes to repair prompts. It does not enable repair by itself.
- `--json` prints a machine-readable report with `ok`, `checks`, and `remediationHints`. JSON mode does not prompt, so use `-y --repair --json` when non-interactive repair is intended.

Validates:

- Host runtime (Node.js 24+, pnpm 9.15+, writable data dir, free disk)
- Server configuration file
- Deployment/auth mode
- Agent JWT secret configuration
- Secrets adapter configuration
- Storage configuration
- Database connectivity
- LLM provider configuration
- Log directory
- Configured server port

## Quickstart preflight

A dedicated `paperwork preflight` subcommand is **not registered in the current CLI** (`paperwork --help` does not list it yet). The shipped preflight implementation is the zero-side-effect repository script:

```sh
node scripts/quickstart-preflight.mjs
node scripts/quickstart-preflight.mjs --json
node scripts/quickstart-preflight.mjs --docker
node scripts/quickstart-preflight.mjs --cwd /path/to/repo
```

Flags:

| Flag | Description |
|------|-------------|
| `--json` | Print a machine-readable report |
| `--docker` | Also verify that the Docker daemon and Compose plugin are reachable |
| `--cwd <path>` | Check the `.env` database trap in a specific repository checkout |

The script checks Node.js 24.x, pnpm 9.15+, ports `3100`/`3200`, and the local `.env` `DATABASE_URL` trap without changing files or starting services.

## `paperwork configure`

Update configuration sections:

```sh
pnpm paperwork configure --section server
pnpm paperwork configure --section secrets
pnpm paperwork configure --section storage
pnpm paperwork configure --section llm
pnpm paperwork configure --section database
pnpm paperwork configure --section logging
```

Available sections: `llm`, `database`, `logging`, `server`, `storage`, `secrets`. If `--section` is omitted, the command opens an interactive section picker.

## `paperwork env`

Show resolved environment configuration:

```sh
pnpm paperwork env
```

## `paperwork allowed-hostname`

Allow a private hostname for authenticated/private mode:

```sh
pnpm paperwork allowed-hostname my-tailscale-host
```

## `paperwork db:backup`

Create a database backup:

```sh
pnpm paperwork db:backup
```

Options:

| Flag | Description |
|------|-------------|
| `--dir <path>` | Backup output directory |
| `--retention-days <n>` | Retention window in days |
| `--filename-prefix <prefix>` | Backup file name prefix |
| `--json` | Output as JSON |

## Local Storage Paths

| Data | Default Path |
|------|-------------|
| Config | `~/.paperclip/instances/default/config.json` |
| Database | `~/.paperclip/instances/default/db` |
| Logs | `~/.paperclip/instances/default/logs` |
| Storage | `~/.paperclip/instances/default/data/storage` |
| Secrets key | `~/.paperclip/instances/default/secrets/master.key` |

These defaults keep the legacy `.paperclip` compatibility location. Use `PAPERWORK_HOME` for a canonical override, or the legacy `PAPERCLIP_HOME` fallback when maintaining older scripts:

```sh
PAPERWORK_HOME=/custom/home PAPERWORK_INSTANCE_ID=dev pnpm paperwork run
```

Or pass `--data-dir` directly on any command:

```sh
pnpm paperwork run --data-dir ./tmp/paperwork-dev
pnpm paperwork doctor --data-dir ./tmp/paperwork-dev
```
