---
title: Install Troubleshooting
summary: Fix the most common install and onboarding blockers
---

This guide covers the eight install and onboarding blockers most likely to stop a first papercompany run. Use the published CLI form shown below; inside a cloned repository, replace `npx @paperwork/cli` with `pnpm paperwork`.

## 1. Node.js is older than 24

**Symptom:** the CLI exits with `Unsupported Node.js` or says that Node.js 24.x is required.

**Fix:**

```sh
nvm install 24
nvm use 24
node --version
```

Use Node.js 24.x for both `npx @paperwork/cli` and repository development. Then rerun:

```sh
npx @paperwork/cli onboard --yes
```

If you do not use `nvm`, install Node.js 24.x with your platform package manager and open a new shell before retrying.

## 2. A stale `.env` `DATABASE_URL` bypasses embedded Postgres

**Symptom:** local startup asks for an external PostgreSQL database, fails to connect, or ignores the zero-setup embedded database.

**Cause:** a repository or deployment `.env` contains a non-empty `DATABASE_URL`. When that variable is set, papercompany intentionally uses external Postgres instead of embedded Postgres.

**Fix:** back up the file, then either clear the variable for embedded mode or correct it for external mode:

```sh
cp .env .env.backup
# Edit .env and either comment out DATABASE_URL or set it to the correct external Postgres URL.
```

For the zero-setup local path, leave `DATABASE_URL` empty or absent. Then rerun the preflight if you have a source checkout:

```sh
node scripts/quickstart-preflight.mjs
```

## 3. Port 3100 is already in use

**Symptom:** onboarding or startup reports that the server port is busy.

**Fix:** identify what owns the port:

```sh
lsof -i :3100
```

Stop the other process if it is an old papercompany server. Otherwise choose a different port and keep the browser URL aligned with it:

```sh
PORT=3101 npx @paperwork/cli onboard --yes
```

For Docker Compose, set both values in `.env`:

```sh
PAPERWORK_PORT=3101
PAPERWORK_PUBLIC_URL=http://localhost:3101
```

The container-internal port remains `3100`; only the host port changes.

## 4. `BETTER_AUTH_SECRET` is missing

**Symptom:** Compose fails closed or authenticated mode reports that `BETTER_AUTH_SECRET` is required.

**Fix for a source checkout:** generate a mode-600 `.env` with a fresh secret:

```sh
node scripts/generate-env.mjs --yes
```

**Fix for a manual deployment:** create a 32-byte hex secret and provide it in the service environment:

```sh
openssl rand -hex 32
```

Set the generated value as `BETTER_AUTH_SECRET`. Never commit the `.env` file or print the secret into shared logs.

## 5. Reverse-proxy URL does not match `PAPERWORK_PUBLIC_URL`

**Symptom:** sign-in links, invite links, or OAuth callbacks point at `localhost`, the wrong port, or plain HTTP while users open the server through another URL.

**Fix:** set `PAPERWORK_PUBLIC_URL` to the exact external origin users open, including scheme and port when needed:

```sh
PAPERWORK_PUBLIC_URL=https://paperwork.example.com
```

For CLI-managed authenticated deployments, run `paperwork configure --section server` and enter the same public base URL. Restart the server after changing either value. Register provider callbacks under the same origin, for example `${PAPERWORK_PUBLIC_URL}/api/auth/callback/google`.

## 6. Host AI CLI is missing or not logged in

**Symptom:** **Test environment** fails for a local adapter, or the first agent run reports a missing command/login.

**Fix:** install and authenticate the host CLI for the adapter you selected, then rerun **Test environment**:

| Adapter | Install | Login / verify |
|---------|---------|----------------|
| Claude (`claude_local`) | `curl -fsSL https://claude.ai/install.sh \| bash` | `claude auth login` (`claude login` on older versions) |
| Codex (`codex_local`) | `npm install -g @openai/codex` | `codex login` |
| Pi (`pi_local`) | `curl -fsSL https://pi.dev/install.sh \| sh` | `pi auth login <provider>` then `pi auth check --provider <provider>` |
| Devin (`devin_local`) | `curl -fsSL https://cli.devin.ai/install.sh \| bash` | `devin auth login` then `devin doctor` |

papercompany does not bundle vendor accounts. The server host must be able to run the same non-interactive CLI as the configured adapter user.

## 7. Password-reset email is not sent

**Symptom:** password reset appears accepted but no email arrives.

**Fix:** configure SMTP with both required values and restart the server:

```sh
PAPERWORK_SMTP_HOST=smtp.example.com
PAPERWORK_SMTP_FROM=reset@example.com
```

Add optional values when your provider requires them:

```sh
PAPERWORK_SMTP_PORT=587
PAPERWORK_SMTP_SECURE=false
PAPERWORK_SMTP_USER=<smtp-user>
PAPERWORK_SMTP_PASS=<smtp-password>
```

Keep SMTP secrets in the deployment secret store or `.env`, never in git. If SMTP is intentionally unavailable, configure `PAPERWORK_AUTH_RESET_WEBHOOK_URL` as the alternative delivery path.

## 8. You need a machine-readable diagnostic bundle

**Symptom:** the failure is unclear, or you need a compact report before changing configuration.

**Fix:** run doctor in JSON mode and inspect `checks` plus `remediationHints`:

```sh
npx @paperwork/cli doctor --json
```

Use repair mode only when you want doctor to attempt supported fixes:

```sh
npx @paperwork/cli doctor --repair --yes
npx @paperwork/cli doctor --fix --yes
```

`--fix` is an exact alias for `--repair`. In a source checkout, also run the zero-side-effect preflight:

```sh
node scripts/quickstart-preflight.mjs --json
```

Do not paste secrets, tokens, or full `.env` values into issue reports. The JSON report is designed to surface check names, statuses, messages, and remediation hints without requiring secret values.
