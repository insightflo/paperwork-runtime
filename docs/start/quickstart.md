---
title: Quickstart
summary: Get papercompany running in minutes
---

Get papercompany running locally in under 5 minutes.

## Prerequisites

- **Node.js 24.x** — required by the CLI and server runtime
- **pnpm 9.15+** — required when installing or developing from a cloned repository
- **Docker** — only when using the Compose deployment path (see [Docker Deployment](/deploy/docker))

When you have a cloned repository, run the zero-side-effect preflight check before installing:

```sh
node scripts/quickstart-preflight.mjs
```

The preflight checks Node and pnpm versions, ports `3100`/`3200`, and the common `.env` database trap. Add `--docker` if you also want it to verify the Docker daemon.

> **Common pitfalls:** Node 22 or an older pnpm is too old; a busy port can block the first start; and a `.env` file with `DATABASE_URL` makes local development bypass the embedded PostgreSQL database. Fix the reported item, then rerun the preflight.

## Quick Start (Recommended)

```sh
npx @paperwork/cli onboard --yes
```

This uses Quickstart defaults, writes the local instance configuration, and starts papercompany immediately. The default onboarded server address is [http://localhost:3100](http://localhost:3100).

To start papercompany again later:

```sh
npx @paperwork/cli run
```

> **Note:** If you used `npx` for setup, keep using `npx @paperwork/cli` for host commands. The `pnpm paperwork` form only works inside a cloned copy of the papercompany repository (see Local Development below).

## First Workspace -> Host CLI & Adapter Verification

Before assigning the first mission, install and sign in to the host agent CLIs you plan to use. papercompany runs them as local adapters; it does not bundle their vendor accounts.

| Adapter | Install the host CLI | Sign in / verify |
|---------|----------------------|------------------|
| Claude (`claude_local`) | `curl -fsSL https://claude.ai/install.sh \| bash` | `claude auth login` (`claude login` on older versions) |
| Codex (`codex_local`) | `npm install -g @openai/codex` | `codex login` |
| Pi (`pi_local`) | `curl -fsSL https://pi.dev/install.sh \| sh` | `pi auth login <provider>` then `pi auth check --provider <provider>` |
| Devin (`devin_local`) | `curl -fsSL https://cli.devin.ai/install.sh \| bash` | `devin auth login` then `devin doctor` |

Then create or edit the agent in the board, choose the matching adapter type, set its working directory and model, and click **Test environment** before the first mission. The check runs against the selected adapter configuration and reports missing commands, invalid working directories, authentication problems, and non-interactive-mode issues while they are still cheap to fix.

For manual debugging, use the same non-interactive command family the runtime needs:

```sh
claude --print - --output-format stream-json --verbose
codex exec --json -
pi -p "Respond with hello." --mode json
devin -p "Respond with hello."
```

## Local Development

For contributors working on papercompany itself. Prerequisites: Node.js 24.x and pnpm 9.15+.

Clone the repository, then:

```sh
pnpm install
pnpm dev
```

This starts the API server and UI at [http://localhost:3200](http://localhost:3200).

No external database required — papercompany uses an embedded PostgreSQL instance by default when `DATABASE_URL` is unset.

When working from the cloned repo, you can also use:

```sh
pnpm paperwork run
```

This auto-onboards if config is missing, runs health checks with auto-repair, and starts the server.

## What's Next

Once papercompany is running:

1. Create your first company in the web UI
2. Define a mission and operating goals
3. Create a CEO agent and configure how it runs
4. Verify the host CLI with **Test environment**
5. Build out the org chart with more agents and responsibilities
6. Set budgets, approvals, and initial work
7. Hit go - agents start their heartbeats and the company begins operating

<Card title="Core Concepts" href="/start/core-concepts">
  Learn the key concepts behind papercompany
</Card>
