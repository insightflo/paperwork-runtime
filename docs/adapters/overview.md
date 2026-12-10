---
title: Adapters Overview
summary: What adapters are and how they connect agents to papercompany
---

Adapters are the bridge between papercompany's orchestration layer and agent runtimes. Each adapter knows how to invoke a specific type of AI agent and capture its results.

## How Adapters Work

When a heartbeat fires, papercompany:

1. Looks up the agent's `adapterType` and `adapterConfig`
2. Resolves the type in `server/src/adapters/registry.ts`
3. Calls the adapter's `execute()` function with the execution context
4. The adapter spawns or calls the agent runtime
5. The adapter captures stdout, parses usage/cost data, and returns a structured result

The server registry is the authoritative execution surface. UI labels, legacy constants, and old documentation pages are not proof that an adapter can execute.

## Active Built-in Adapters

These adapter types are active built-ins in the current server registry:

| Adapter | Type Key | Description |
|---------|----------|-------------|
| [Claude Local](/adapters/claude-local) | `claude_local` | Runs Claude Code CLI locally |
| [Codex Local](/adapters/codex-local) | `codex_local` | Runs OpenAI Codex CLI locally |
| [Pi Local](/adapters/pi-local) | `pi_local` | Runs Pi CLI locally |
| [Command Code Local](/adapters/commandcode-local) | `commandcode_local` | Runs Command Code CLI locally |
| Devin Local | `devin_local` | Runs Devin CLI locally in non-interactive print mode |
| [Process](/adapters/process) | `process` | Executes arbitrary shell commands |
| [HTTP](/adapters/http) | `http` | Sends webhooks to external agents |

## Retired Compatibility Adapters

These type keys are still registered only as fail-closed tombstones so existing agents produce an explicit migration error instead of undefined behavior. Do not use them for new agents:

| Type Key | Current behavior | Migration direction |
|----------|------------------|---------------------|
| `acpx_local` | Execution and environment tests fail with `acpx_local_retired` | Use `claude_local` or `codex_local` with `adapterConfig.engine="acp"` |
| `hermes_local` | Execution and environment tests fail with `hermes_local_retired` | Use the Paperwork runtime or `codex_local`, `claude_local`, `pi_local`, or `commandcode_local` |

## Upstream-only or Removed Adapter Pages

The following names still appear in historical docs, shared compatibility constants, tests, or upstream-derived material, but they are **not active server built-ins** in the current registry and must not be presented as selectable adapters for new agents:

- `gemini_local`
- `cursor`
- `antigravity_local`
- `opencode_local`
- `openclaw_gateway`

Their documentation pages are retained only as historical/upstream reference material. For new local coding agents, choose one of the active built-ins above and verify it with **Test environment** before assigning work.

## Adapter Architecture

Full local adapter packages such as Claude, Codex, Pi, and Command Code share this package layout:

```
packages/adapters/<name>/
  src/
    index.ts            # Shared metadata (type, label, models)
    server/
      execute.ts        # Core execution logic
      parse.ts          # Output parsing
      test.ts           # Environment diagnostics
    ui/
      parse-stdout.ts   # Stdout -> transcript entries for run viewer
      build-config.ts   # Form values -> adapterConfig JSON
    cli/
      format-event.ts   # Terminal output for heartbeat-run log streaming
```

`process`, `http`, and `devin_local` are server built-ins under `server/src/adapters/` and do not necessarily use the same package path, but they implement the same server adapter contract.

Three registries consume adapter capabilities:

| Registry | What it does |
|----------|-------------|
| **Server** | Executes agents, captures results, runs environment checks |
| **UI** | Renders run transcripts and provides adapter config forms |
| **CLI** | Formats terminal output for live heartbeat-run logs |

## Choosing an Adapter

- **Need a coding agent?** Use `claude_local`, `codex_local`, `pi_local`, `commandcode_local`, or `devin_local`
- **Need to run a script or command?** Use `process`
- **Need to call an external service?** Use `http`
- **Need something custom?** [Create your own adapter](/adapters/creating-an-adapter)
