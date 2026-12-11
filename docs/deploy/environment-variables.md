---
title: Environment Variables
summary: Full environment variable reference
---

All environment variables that Paperwork uses for server configuration.

## Canonical `PAPERWORK_*` vs legacy `PAPERCLIP_*`

Paperwork is migrating configuration to canonical `PAPERWORK_*` names. Server settings that use the compatibility resolver are read in this order:

1. non-empty `PAPERWORK_*` value
2. non-empty legacy `PAPERCLIP_*` fallback
3. config-file/default value

A blank canonical value is treated as unset and falls back cleanly. When both names are set, the canonical `PAPERWORK_*` value wins; do not set them to different values. CLI and older operational examples may still show `PAPERCLIP_*` because those names remain compatibility inputs.

| Canonical | Legacy fallback | Purpose |
|-----------|-----------------|---------|
| `PAPERWORK_HOME` | `PAPERCLIP_HOME` | Base directory for application data |
| `PAPERWORK_INSTANCE_ID` | `PAPERCLIP_INSTANCE_ID` | Instance identifier |
| `PAPERWORK_CONFIG` | `PAPERCLIP_CONFIG` | Config file path |
| `PAPERWORK_DEPLOYMENT_MODE` | `PAPERCLIP_DEPLOYMENT_MODE` | Runtime deployment mode |
| `PAPERWORK_DEPLOYMENT_EXPOSURE` | `PAPERCLIP_DEPLOYMENT_EXPOSURE` | `private` or `public` exposure |
| `PAPERWORK_PUBLIC_URL` | `PAPERCLIP_PUBLIC_URL` | External origin used for auth links/callbacks |
| `PAPERWORK_ALLOWED_HOSTNAMES` | `PAPERCLIP_ALLOWED_HOSTNAMES` | Extra private-network hostnames |
| `PAPERWORK_AUTH_PUBLIC_BASE_URL` | `PAPERCLIP_AUTH_PUBLIC_BASE_URL` | Explicit public auth base URL |
| `PAPERWORK_AUTH_DISABLE_SIGN_UP` | `PAPERCLIP_AUTH_DISABLE_SIGN_UP` | Disable public sign-up |
| `PAPERWORK_AUTH_GOOGLE_CLIENT_ID` | `PAPERCLIP_AUTH_GOOGLE_CLIENT_ID` | Google OAuth client ID |
| `PAPERWORK_AUTH_GOOGLE_CLIENT_SECRET` | `PAPERCLIP_AUTH_GOOGLE_CLIENT_SECRET` | Google OAuth client secret |
| `PAPERWORK_AGENT_JWT_SECRET` | `PAPERCLIP_AGENT_JWT_SECRET` | Agent JWT/session secret fallback |
| `PAPERWORK_SECRETS_MASTER_KEY` | `PAPERCLIP_SECRETS_MASTER_KEY` | Local secrets encryption key material |
| `PAPERWORK_SECRETS_MASTER_KEY_FILE` | `PAPERCLIP_SECRETS_MASTER_KEY_FILE` | Local secrets key file path |
| `PAPERWORK_STORAGE_PROVIDER` | `PAPERCLIP_STORAGE_PROVIDER` | Storage provider selection |
| `PAPERWORK_DB_BACKUP_ENABLED` | `PAPERCLIP_DB_BACKUP_ENABLED` | Scheduled backup enablement |
| `PAPERWORK_LOG_DIR` | `PAPERCLIP_LOG_DIR` | Server log directory (`server.log` and rotated segments) |
| `PAPERWORK_RUN_LOG_BASE_PATH` | `PAPERCLIP_RUN_LOG_BASE_PATH` / `RUN_LOG_BASE_PATH` | Base directory for heartbeat run logs |
| `PAPERWORK_RUN_OUTPUT_RETENTION_DAYS` | `PAPERCLIP_RUN_OUTPUT_RETENTION_DAYS` | Heartbeat run output truncation retention window |

The detailed reference below keeps the legacy names because they are still accepted. Prefer the canonical form for new Docker and server deployments. Migration is not yet universal: CLI-only overrides such as `PAPERCLIP_CONTEXT` and runtime listener internals such as `PAPERCLIP_LISTEN_HOST`/`PAPERCLIP_LISTEN_PORT` remain legacy-only unless a section explicitly documents a canonical replacement.

## Docker Compose requirements

Both `docker-compose.yml` and `docker-compose.quickstart.yml` are fail-closed: they do not start until `BETTER_AUTH_SECRET` is present in the shell environment or the repository-root `.env`. Generate one with:

```sh
node scripts/generate-env.mjs --yes
```

The generated value is 32 bytes encoded as 64 hex characters. `BETTER_AUTH_SECRET` is intentionally unprefixed because Better Auth reads it directly. In non-Compose authenticated deployments, `PAPERWORK_AGENT_JWT_SECRET` (or legacy `PAPERCLIP_AGENT_JWT_SECRET`) can also satisfy the server secret check, but Compose specifically requires `BETTER_AUTH_SECRET`.

Compose-only variables:

| Variable | Meaning |
|----------|---------|
| `PAPERWORK_PORT` | Host port for `docker-compose.quickstart.yml`; container port remains `3100` |
| `PAPERWORK_DATA_DIR` | Host bind-mount directory for quickstart data |
| `PAPERWORK_PUBLIC_URL` | External origin users open; required for correct non-local auth links |
| `POSTGRES_USER` / `POSTGRES_PASSWORD` / `POSTGRES_DB` | Full-Compose PostgreSQL container credentials and database name |

`docker-compose.yml` injects its internal PostgreSQL `DATABASE_URL` for the server. Leave `DATABASE_URL` empty in `.env` unless you intentionally use an external PostgreSQL instance; local `pnpm dev` uses embedded PostgreSQL when no URL is set.

## Password reset SMTP

Password reset mail uses canonical-only SMTP variables. There is currently no `PAPERCLIP_SMTP_*` fallback.

| Variable | Default | Description |
|----------|---------|-------------|
| `PAPERWORK_SMTP_HOST` | — | SMTP server hostname; required with `PAPERWORK_SMTP_FROM` to enable SMTP |
| `PAPERWORK_SMTP_PORT` | `587` (`465` when secure) | SMTP server port |
| `PAPERWORK_SMTP_SECURE` | `false` | `true`/`1` uses implicit TLS; otherwise STARTTLS is required |
| `PAPERWORK_SMTP_FROM` | — | Sender address; required with `PAPERWORK_SMTP_HOST` |
| `PAPERWORK_SMTP_USER` | — | Optional SMTP auth username |
| `PAPERWORK_SMTP_PASS` | — | Optional SMTP auth password |

`PAPERWORK_AUTH_RESET_WEBHOOK_URL` (legacy fallback `PAPERCLIP_AUTH_RESET_WEBHOOK_URL`) is an alternative webhook delivery path when SMTP is not configured.

## Server Configuration

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `3200` | Server port (the Docker image pins `3100` — see the Docker section) |
| `HOST` | `127.0.0.1` | Server host binding |
| `DATABASE_URL` | (embedded) | PostgreSQL connection string |
| `PAPERCLIP_HOME` | `~/.paperclip` | Base directory for all Paperclip data |
| `PAPERCLIP_INSTANCE_ID` | `default` | Instance identifier (for multiple local instances) |
| `PAPERCLIP_DEPLOYMENT_MODE` | `local_trusted` | Runtime mode override |
| `PAPERCLIP_DEPLOYMENT_EXPOSURE` | `private` | Deployment exposure: `private` or `public` |
| `PAPERCLIP_ALLOWED_HOSTNAMES` | — | Comma-separated hostnames allowed in authenticated/private mode |
| `PAPERCLIP_LISTEN_HOST` | `127.0.0.1` | Explicit listen host override |
| `PAPERCLIP_LISTEN_PORT` | `3200` | Explicit listen port override (alias for `PORT`) |
| `PAPERCLIP_ENABLE_COMPANY_DELETION` | `false` | Allow deleting companies via the API |
| `SERVE_UI` | `true` | Serve the web UI from the server |
| `PAPERCLIP_OPEN_ON_LISTEN` | `true` | Open the browser when the server starts |
| `PAPERCLIP_UI_DEV_MIDDLEWARE` | `false` | Use Vite dev middleware for the UI |
| `PAPERCLIP_LOG_DIR` | `~/.paperclip/.../logs` | Log output directory |
| `PAPERCLIP_CONFIG` | `~/.paperclip/.../config.json` | Config file path |
| `PAPERCLIP_CONTEXT` | `~/.paperclip/context.json` | CLI context file path |

## Endpoint DPoP (RFC 9449) rollout

| Variable | Default | Description |
|----------|---------|-------------|
| `PAPERWORK_ENDPOINT_REQUIRE_DPOP` | `0` | `1`/`true` rejects endpoint HTTP and WS requests from devices that have no bound DPoP key with `401 dpop_required_re_pair`. `0` (rollback-safe default) keeps legacy bearer-only devices working. |

- **Enrollment**: a device binds its key at pairing by sending `dpopJkt` (base64url SHA-256 JWK thumbprint, 43 chars) to `POST /api/endpoints/pair`. If a `DPoP` proof header is sent too, its thumbprint must equal `dpopJkt`. The server never binds a key from a later request (no trust-on-first-use); an unbound device must re-pair.
- **Bound devices** must send a valid `DPoP` proof (`htm`, `htu`, `ath`, unique `jti`, `iat` within 300 s) on every endpoint HTTP request and WS upgrade (`wss://` proofs are signed against the `https://` URL), regardless of this flag.
- **Replay cache**: in-memory and per instance (660 s TTL, bounded size). Multi-instance deployments need sticky routing or a shared store before enabling strict mode.
- **Rollout**: ship with `0`, re-pair devices with `dpopJkt`, watch the `legacyBearerAccepted` telemetry counter reach zero, then set `1`. Set back to `0` to roll back.
- **Proxies**: `htu` is built from `req.protocol` and `Host`; set Express `trust proxy` (or forward `X-Forwarded-Proto`) so it matches the public URL the client signed.

## Authentication & JWT

| Variable | Default | Description |
|----------|---------|-------------|
| `PAPERCLIP_AGENT_JWT_SECRET` | (auto-generated) | Secret for agent run JWTs |
| `PAPERCLIP_AGENT_JWT_TTL_SECONDS` | `3600` | Agent JWT time-to-live |
| `PAPERCLIP_AGENT_JWT_ISSUER` | — | Agent JWT issuer claim |
| `PAPERCLIP_AGENT_JWT_AUDIENCE` | — | Agent JWT audience claim |
| `BETTER_AUTH_SECRET` | (auto-generated locally; required in Compose) | Better Auth session secret |
| `BETTER_AUTH_URL` | — | Better Auth base URL |
| `BETTER_AUTH_BASE_URL` | — | Alias for `BETTER_AUTH_URL` |
| `BETTER_AUTH_TRUSTED_ORIGINS` | — | Comma-separated trusted origins for auth |
| `PAPERCLIP_PUBLIC_URL` | — | Public URL of the instance (used in auth links) |
| `PAPERCLIP_AUTH_PUBLIC_BASE_URL` | — | Public auth base URL |
| `PAPERCLIP_AUTH_BASE_URL_MODE` | `auto` | Auth base URL resolution mode |
| `PAPERCLIP_AUTH_DISABLE_SIGN_UP` | `false` | Disable public sign-up |
| `PAPERCLIP_AUTH_GOOGLE_CLIENT_ID` | — | Google OAuth client ID |
| `PAPERCLIP_AUTH_GOOGLE_CLIENT_SECRET` | — | Google OAuth client secret |
| `PAPERCLIP_AUTH_KAKAO_CLIENT_ID` | — | Kakao OAuth client ID |
| `PAPERCLIP_AUTH_KAKAO_CLIENT_SECRET` | — | Kakao OAuth client secret |
| `PAPERCLIP_AUTH_NAVER_CLIENT_ID` | — | Naver OAuth client ID |
| `PAPERCLIP_AUTH_NAVER_CLIENT_SECRET` | — | Naver OAuth client secret |

## Database

| Variable | Default | Description |
|----------|---------|-------------|
| `PAPERCLIP_MIGRATION_PROMPT` | `true` | Prompt before applying migrations |
| `PAPERCLIP_MIGRATION_AUTO_APPLY` | `false` | Auto-apply migrations without prompting |
| `PAPERCLIP_EMBEDDED_POSTGRES_VERBOSE` | `false` | Verbose embedded PostgreSQL logging |

## Secrets

| Variable | Default | Description |
|----------|---------|-------------|
| `PAPERCLIP_SECRETS_MASTER_KEY` | (from file) | 32-byte encryption key (base64/hex/raw) |
| `PAPERCLIP_SECRETS_MASTER_KEY_FILE` | `~/.paperclip/.../secrets/master.key` | Path to key file |
| `PAPERCLIP_SECRETS_STRICT_MODE` | `false` | Require secret refs for sensitive env vars |
| `PAPERCLIP_SECRETS_PROVIDER` | `local_encrypted` | Secrets provider: `local_encrypted` or external vault |

## Storage

| Variable | Default | Description |
|----------|---------|-------------|
| `PAPERCLIP_STORAGE_PROVIDER` | `local_disk` | Storage provider: `local_disk` or `s3` |
| `PAPERCLIP_STORAGE_LOCAL_DIR` | `~/.paperclip/.../storage` | Local storage directory |
| `PAPERCLIP_STORAGE_S3_BUCKET` | — | S3 bucket name |
| `PAPERCLIP_STORAGE_S3_REGION` | — | S3 region |
| `PAPERCLIP_STORAGE_S3_ENDPOINT` | — | S3-compatible endpoint URL |
| `PAPERCLIP_STORAGE_S3_PREFIX` | — | Key prefix inside the bucket |
| `PAPERCLIP_STORAGE_S3_FORCE_PATH_STYLE` | `false` | Force path-style S3 addressing |

## Database Backups

| Variable | Default | Description |
|----------|---------|-------------|
| `PAPERCLIP_DB_BACKUP_ENABLED` | `true` | Enable scheduled DB backups |
| `PAPERCLIP_DB_BACKUP_INTERVAL_MINUTES` | `1440` | Backup interval (24 hours) |
| `PAPERCLIP_DB_BACKUP_RETENTION_DAYS` | `3` | Backup retention window |
| `PAPERCLIP_DB_BACKUP_DIR` | — | Backup output directory |

## Heartbeat Run Output Retention

Truncates the `result_json` stdout/stderr of terminal heartbeat runs older than the retention window down to the stored-output contract (32KB head/tail with the same truncation marker written for new runs). Active runs (queued/running/unsettled) are never touched, and a pass is skipped while a database backup is running. Truncation is irreversible — full outputs remain only in the run-log files.

| Variable | Default | Description |
|----------|---------|-------------|
| `PAPERWORK_RUN_OUTPUT_RETENTION_DAYS` | `7` | Age (days) after which terminal run outputs are truncated (legacy fallback: `PAPERCLIP_RUN_OUTPUT_RETENTION_DAYS`). `0`, `off`, or `false` disables the job. Non-numeric or below 1 (other than 0) falls back to the default with a warning. |
| `PAPERWORK_RUN_OUTPUT_RETENTION_INTERVAL_MS` | `86400000` (24h) | Run output truncation sweep interval (clamped to `60000`..`2592000000`, i.e. 1m..30d). |
| `PAPERWORK_RUN_OUTPUT_RETENTION_INITIAL_DELAY_MS` | `300000` (5m) | Startup delay before the first truncation sweep (clamped to `0`..`86400000`, i.e. 0..24h). |

## Heartbeat Scheduler

| Variable | Default | Description |
|----------|---------|-------------|
| `HEARTBEAT_SCHEDULER_ENABLED` | `true` | Enable the heartbeat scheduler |
| `HEARTBEAT_SCHEDULER_INTERVAL_MS` | — | Scheduler tick interval |
| `PAPERCLIP_QUEUED_STALE_THRESHOLD_MS` | `max(recovery × 3, 15m)` | How long a pre-start queued run may wait before heartbeat recovery reclaims it (`stale_queued`). Parsed as a positive integer (ms) and clamped to [1 minute, 24 hours]. Unset/empty, non-numeric, or non-positive values fall back to the default with a warning. Applies to startup and interval recovery ticks alike. Before failing a stale queued run, a bounded promote-first check tries to start the next queued run once per agent per sweep; the outcome is recorded as a structured queue-transition/run event, and only the actual DB transition grants execution. |

## Attachments

| Variable | Default | Description |
|----------|---------|-------------|
| `PAPERCLIP_ALLOWED_ATTACHMENT_TYPES` | — | Comma-separated allowed MIME types |
| `PAPERCLIP_ATTACHMENT_MAX_BYTES` | — | Maximum attachment size in bytes |

## Adapters

| Variable | Default | Description |
|----------|---------|-------------|
| `PAPERCLIP_CODEX_COMMAND` | `codex` | Codex CLI command override |
| `PAPERCLIP_CLAUDE_COMMAND` | `claude` | Claude Code CLI command override |
| `PAPERCLIP_GEMINI_COMMAND` | `gemini` | Gemini CLI command override |
| `HERMES_HOME` | — | Hermes adapter home directory |
| `CLAUDE_HOME` | — | Claude Code home directory |
| `CLAUDE_CONFIG_DIR` | — | Claude Code config directory |
| `CODEX_HOME` | — | Codex home directory |

## Logging & Log Archive

All log-archiving switches are **opt-in (`false` by default)** and **fail-closed**: archive files are written atomically (mode `0600`, `fsync` + rename, plus a `.sha256` checksum sidecar), and if an archive write fails, source rows or log files are kept intact instead of deleted/quarantined. Domain-specific `PAPERWORK_<DOMAIN>_ARCHIVE_*` settings override the unified `PAPERWORK_LOG_ARCHIVE_*` defaults. Already-compressed `.ndjson.gz` run logs are archived losslessly without double-gzipping.

### Log Levels & Directories

| Variable | Default | Description |
|----------|---------|-------------|
| `PAPERWORK_LOG_LEVEL` | `debug` | Root Pino log level (`fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent`; fallback: `LOG_LEVEL`). When set, applies to both console and file outputs unless overridden. |
| `PAPERWORK_LOG_CONSOLE_LEVEL` | `info` (or `PAPERWORK_LOG_LEVEL`) | Console output Pino log level. |
| `PAPERWORK_LOG_FILE_LEVEL` | `debug` (or `PAPERWORK_LOG_LEVEL`) | File (`server.log`) Pino log level. |
| `PAPERWORK_LOG_DIR` | `<instanceRoot>/logs` | Log output directory (legacy fallback: `PAPERCLIP_LOG_DIR`, then config `logging.logDir`). |
| `PAPERWORK_RUN_LOG_BASE_PATH` | `<instanceRoot>/data/run-logs` | Base path for heartbeat run logs (legacy fallbacks: `PAPERCLIP_RUN_LOG_BASE_PATH`, `RUN_LOG_BASE_PATH`). |
| `WORKSPACE_OPERATION_LOG_BASE_PATH` | — | Base path for workspace operation logs. |

### Unified Archive Defaults

| Variable | Default | Description |
|----------|---------|-------------|
| `PAPERWORK_LOG_ARCHIVE_ENABLED` | `false` | Master opt-in switch for log archiving across audit, heartbeat, service-log, and run-log domains. |
| `PAPERWORK_LOG_ARCHIVE_DIR` | `<instanceRoot>/data/archives` | Base directory for archives; domains default to `<dir>/<domain>` (`audit-logs`, `heartbeat-runs`, `service-logs`, `run-logs`). |
| `PAPERWORK_LOG_ARCHIVE_COMPRESS` | `true` | Gzip-compress newly archived files (`.ndjson.gz` / `.log.gz` + `.sha256`). |
| `PAPERWORK_LOG_ARCHIVE_RETENTION_DAYS` | `0` | Days to retain archive files before pruning (`0` = keep forever, clamped to `0..3650`). |

### Heartbeat Run Archive

| Variable | Default | Description |
|----------|---------|-------------|
| `PAPERWORK_HEARTBEAT_ARCHIVE_ENABLED` | inherits `PAPERWORK_LOG_ARCHIVE_ENABLED` (`false`) | Opt-in archive-before-delete for terminal `heartbeat_runs` older than the retention window (skips while DB backup is active). |
| `PAPERWORK_HEARTBEAT_ARCHIVE_DIR` | `<archiveDir>/heartbeat-runs` | Output directory override for heartbeat run archives. |
| `PAPERWORK_HEARTBEAT_ARCHIVE_COMPRESS` | inherits `PAPERWORK_LOG_ARCHIVE_COMPRESS` (`true`) | Gzip-compress heartbeat run archives. |
| `PAPERWORK_HEARTBEAT_ARCHIVE_RETENTION_DAYS` | inherits `PAPERWORK_LOG_ARCHIVE_RETENTION_DAYS` (`0`) | Days before pruning expired heartbeat run archives (`0` = keep forever, max `3650`). |
| `PAPERWORK_HEARTBEAT_ARCHIVE_DAYS` | `90` | Age (days, min `30`) before terminal heartbeat runs become eligible for archive-and-delete. |
| `PAPERWORK_HEARTBEAT_ARCHIVE_BATCH_SIZE` | `100` | Runs archived per batch (`1..500`). |
| `PAPERWORK_HEARTBEAT_ARCHIVE_MAX_BATCHES` | `10` | Maximum batches per archive cycle (`1..100`). |
| `PAPERWORK_HEARTBEAT_ARCHIVE_INTERVAL_MS` | `21600000` (6h) | Archive cycle interval (clamped to `1m..7d`). |
| `PAPERWORK_HEARTBEAT_ARCHIVE_INITIAL_DELAY_MS` | `600000` (10m) | Startup delay before the first archive cycle (clamped to `0..24h`). |

### Audit Log Cleanup & Archive

| Variable | Default | Description |
|----------|---------|-------------|
| `PAPERWORK_AUDIT_LOG_CLEANUP_ENABLED` | `true` | Enable periodic TTL cleanup of audit log tables. |
| `PAPERWORK_AUDIT_LOG_CLEANUP_INTERVAL_MS` | `3600000` (1h) | Audit cleanup sweep interval (clamped to `1m..7d`). |
| `PAPERWORK_AUDIT_LOG_WORKTREE_TTL_DAYS` | `90` | Retention days for `worktree_audit_log` (`1..3650`). |
| `PAPERWORK_AUDIT_LOG_TOOL_TTL_DAYS` | `90` | Retention days for `tool_audit_log` (`1..3650`). |
| `PAPERWORK_AUDIT_LOG_SRB_TTL_DAYS` | `30` | Retention days for `srb_delivery_log` (`1..3650`). |
| `PAPERWORK_AUDIT_LOG_ARCHIVE_ENABLED` | inherits `PAPERWORK_LOG_ARCHIVE_ENABLED` (`false`) | Opt-in NDJSON archive of expired audit rows before deletion (fail-closed on write error). |
| `PAPERWORK_AUDIT_LOG_ARCHIVE_DIR` | `<archiveDir>/audit-logs` | Output directory override for audit log archives. |
| `PAPERWORK_AUDIT_LOG_ARCHIVE_COMPRESS` | inherits `PAPERWORK_LOG_ARCHIVE_COMPRESS` (`true`) | Gzip-compress audit log archives. |
| `PAPERWORK_AUDIT_LOG_ARCHIVE_RETENTION_DAYS` | inherits `PAPERWORK_LOG_ARCHIVE_RETENTION_DAYS` (`0`) | Days before pruning expired audit log archives (`0` = keep forever, max `3650`). |

### Service Log, Run Log & Disk Retention Controls

| Variable | Default | Description |
|----------|---------|-------------|
| `PAPERWORK_SERVICE_LOG_ARCHIVE_ENABLED` | inherits `PAPERWORK_LOG_ARCHIVE_ENABLED` (`false`) | Opt-in atomic archive of expired rotated `server.log.*` files before quarantine/deletion (fail-closed on write error). |
| `PAPERWORK_SERVICE_LOG_ARCHIVE_DIR` | `<archiveDir>/service-logs` | Output directory override for service log archives. |
| `PAPERWORK_SERVICE_LOG_ARCHIVE_COMPRESS` | inherits `PAPERWORK_LOG_ARCHIVE_COMPRESS` (`true`) | Gzip-compress archived service logs as `.log.gz`. |
| `PAPERWORK_SERVICE_LOG_ARCHIVE_RETENTION_DAYS` | inherits `PAPERWORK_LOG_ARCHIVE_RETENTION_DAYS` (`0`) | Days before pruning expired service log archives (`0` = keep forever, max `3650`). |
| `PAPERWORK_RUN_LOG_ARCHIVE_ENABLED` | inherits `PAPERWORK_LOG_ARCHIVE_ENABLED` (`false`) | Opt-in atomic archive of expired `.ndjson` / `.ndjson.gz` run logs before unlink (never double-gzips `.gz`; fail-closed on write error). |
| `PAPERWORK_RUN_LOG_ARCHIVE_DIR` | `<archiveDir>/run-logs` | Output directory override for run log archives. |
| `PAPERWORK_RUN_LOG_ARCHIVE_COMPRESS` | inherits `PAPERWORK_LOG_ARCHIVE_COMPRESS` (`true`) | Gzip-compress archived `.ndjson` run logs (`.ndjson.gz` files are written verbatim with `.sha256`). |
| `PAPERWORK_RUN_LOG_ARCHIVE_RETENTION_DAYS` | inherits `PAPERWORK_LOG_ARCHIVE_RETENTION_DAYS` (`0`) | Days before pruning expired run log archives (`0` = keep forever, max `3650`). |
| `PAPERWORK_DISK_RETENTION_ENABLED` | `true` | Enable scheduled disk retention sweeps (legacy fallback: `PAPERCLIP_DISK_RETENTION_ENABLED`). |
| `PAPERWORK_DISK_RETENTION_INTERVAL_MS` | `86400000` (24h) | Scheduled disk retention sweep interval (clamped to `1m..30d`). |
| `PAPERWORK_DISK_RETENTION_INITIAL_DELAY_MS` | `600000` (10m) | Startup delay before the first disk retention sweep (clamped to `0..24h`). |
| `PAPERWORK_DISK_RETENTION_SERVICE_LOG_DAYS` | `14` | Retention days for rotated `server.log.*` segments (`0` disables; legacy: `PAPERCLIP_DISK_RETENTION_SERVICE_LOG_DAYS`). |
| `PAPERWORK_DISK_RETENTION_SERVICE_LOG_MAX_MB` | `256` | Active `server.log` rotation threshold in MiB (`0` disables; legacy: `PAPERCLIP_DISK_RETENTION_SERVICE_LOG_MAX_MB`). |
| `PAPERWORK_DISK_RETENTION_QUARANTINE_GRACE_DAYS` | `7` | Quarantine grace period before permanent deletion (`0..90`; legacy: `PAPERCLIP_DISK_RETENTION_QUARANTINE_GRACE_DAYS`). |

## Worktrees

| Variable | Default | Description |
|----------|---------|-------------|
| `PAPERCLIP_WORKTREES_DIR` | — | Base directory for worktrees |
| `PAPERCLIP_WORKTREE_START_POINT` | — | Default worktree start point |
| `PAPERCLIP_WORKTREE_NAME` | — | Worktree name override |
| `PAPERCLIP_IN_WORKTREE` | — | Set when running inside a paperclip worktree |

## CLI Client

| Variable | Default | Description |
|----------|---------|-------------|
| `PAPERCLIP_SERVER_HOST` | — | Server host for CLI client commands |
| `PAPERCLIP_SERVER_PORT` | — | Server port for CLI client commands |
| `PAPERCLIP_AUTH_STORE` | — | CLI auth session storage path |

## Agent Runtime (Injected into agent processes)

These are set automatically by the server when invoking agents:

| Variable | Description |
|----------|-------------|
| `PAPERCLIP_AGENT_ID` | Agent's unique ID |
| `PAPERCLIP_COMPANY_ID` | Company ID |
| `PAPERCLIP_API_URL` | Paperclip API base URL (runtime origin, no `/api`) |
| `PAPERCLIP_API_BASE_URL` | API base URL including `/api` (used for plugin tool calls) |
| `PAPERCLIP_API_KEY` | Short-lived JWT for API auth |
| `PAPERCLIP_RUN_ID` | Current heartbeat run ID |
| `PAPERCLIP_TASK_ID` | Issue that triggered this wake |
| `PAPERCLIP_WAKE_REASON` | Wake trigger reason |
| `PAPERCLIP_WAKE_COMMENT_ID` | Comment that triggered this wake |
| `PAPERCLIP_APPROVAL_ID` | Resolved approval ID |
| `PAPERCLIP_APPROVAL_STATUS` | Approval decision |
| `PAPERCLIP_LINKED_ISSUE_IDS` | Comma-separated linked issue IDs |

## LLM Provider Keys (for adapters)

| Variable | Description |
|----------|-------------|
| `ANTHROPIC_API_KEY` | Anthropic API key (for Claude Local adapter) |
| `OPENAI_API_KEY` | OpenAI API key (for Codex Local adapter) |

## Cloudflare (mission planning)

| Variable | Description |
|----------|-------------|
| `CLOUDFLARE_API_TOKEN` | Cloudflare API token used in mission owner planning context |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare account ID |
| `MANUAL_ONBOARDING_SITE_ROOT` | Root URL for the manual onboarding site |
