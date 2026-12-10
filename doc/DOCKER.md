# Docker Quickstart

Run papercompany in Docker without installing the application dependencies locally.

Compatibility note: image/container examples may still use `paperclip` names and the data directory inside the image is `/paperclip`. Runtime configuration is migrating to canonical `PAPERWORK_*` names; legacy `PAPERCLIP_*` names remain compatibility inputs where documented.

## Host onboarding alternative

For a non-Docker host install, use the npm package onboarding command:

```sh
npx @paperwork/cli onboard --yes
```

The sections below are the Docker paths.

## Create a Compose `.env`

Both Compose files require `BETTER_AUTH_SECRET` and fail closed when it is missing. Generate a mode-600 `.env` with a fresh 64-hex-character secret:

```sh
node scripts/generate-env.mjs --yes
```

If Node is not installed locally, copy `.env.example` to `.env` and fill in your own 32-byte hex secret. Never commit `.env`.

## Docker Compose (recommended)

`docker-compose.yml` runs PostgreSQL 17 plus the papercompany server. The server publishes host port `3100` to container port `3100` and waits for the database healthcheck before startup.

```sh
docker compose up --build
```

Open: `http://localhost:3100/get-started`

When using a reverse proxy or TLS, set the external origin users open in the browser:

```sh
PAPERWORK_PUBLIC_URL=https://desk.example.com docker compose up --build
```

## Quickstart Compose (single container)

`docker-compose.quickstart.yml` runs one container with embedded PostgreSQL:

```sh
docker compose -f docker-compose.quickstart.yml up --build
```

Defaults:

- host port: `3100`
- container port: `3100`
- persistent data dir: `./data/docker-paperclip`
- public URL: `http://localhost:3100`

Optional overrides (keep the public URL synchronized with the host port):

```sh
PAPERWORK_PORT=3300 PAPERWORK_PUBLIC_URL=http://localhost:3300 PAPERWORK_DATA_DIR=./data/pc \
  docker compose -f docker-compose.quickstart.yml up --build
```

## Manual one-liner (build + run)

```sh
docker build -t paperwork-local . && \
docker run --name paperwork \
  -p 3100:3100 \
  -e HOST=0.0.0.0 \
  -e PAPERWORK_HOME=/paperclip \
  -e BETTER_AUTH_SECRET=<64-hex-secret> \
  -v "$(pwd)/data/docker-paperclip:/paperclip" \
  paperwork-local
```

Open: `http://localhost:3100`

Data persistence:

- Embedded PostgreSQL data in quickstart/manual mode
- uploaded assets
- local secrets key
- local agent workspace data

All persisted under your bind mount (`./data/docker-paperclip` in the example above). The full Compose file uses the named volumes `pgdata` and `paperclip-data`.

## Authenticated Compose (Single Public URL)

For authenticated deployments, set one canonical public URL and let papercompany derive auth/callback defaults:

```yaml
services:
  server:
    environment:
      PAPERWORK_DEPLOYMENT_MODE: authenticated
      PAPERWORK_DEPLOYMENT_EXPOSURE: private
      PAPERWORK_PUBLIC_URL: https://desk.example.com
      BETTER_AUTH_SECRET: ${BETTER_AUTH_SECRET}
```

`PAPERWORK_PUBLIC_URL` is used as the primary source for:

- auth public base URL
- Better Auth base URL defaults
- bootstrap invite URL defaults
- hostname allowlist defaults (hostname extracted from URL)

Granular overrides remain available if needed (`PAPERWORK_AUTH_PUBLIC_BASE_URL`, `BETTER_AUTH_URL`, `BETTER_AUTH_TRUSTED_ORIGINS`, `PAPERWORK_ALLOWED_HOSTNAMES`). Legacy `PAPERCLIP_*` equivalents remain compatibility inputs for server settings that use the compatibility layer.

### Social login

Papercompany can expose Google, Kakao, and Naver buttons when both credentials for a provider are configured on the instance:

```sh
PAPERWORK_AUTH_GOOGLE_CLIENT_ID=...
PAPERWORK_AUTH_GOOGLE_CLIENT_SECRET=...
PAPERWORK_AUTH_KAKAO_CLIENT_ID=...
PAPERWORK_AUTH_KAKAO_CLIENT_SECRET=...
PAPERWORK_AUTH_NAVER_CLIENT_ID=...
PAPERWORK_AUTH_NAVER_CLIENT_SECRET=...
```

Register each callback as `${PAPERWORK_PUBLIC_URL}/api/auth/callback/<provider>`. For example, Google uses `/api/auth/callback/google`. The instance signup policy also applies to social providers: `PAPERWORK_AUTH_DISABLE_SIGN_UP=true` allows existing social accounts to sign in but prevents new accounts from being created.

Set `PAPERWORK_ALLOWED_HOSTNAMES` explicitly only when you need additional hostnames beyond the public URL host (for example Tailscale/LAN aliases or multiple private hostnames).

## Claude + Codex Local Adapters in Docker

The image pre-installs:

- `claude` (Anthropic Claude Code CLI)
- `codex` (OpenAI Codex CLI)

If you want local adapter runs inside the container, pass API keys when starting the container:

```sh
docker run --name paperwork \
  -p 3100:3100 \
  -e HOST=0.0.0.0 \
  -e PAPERWORK_HOME=/paperclip \
  -e BETTER_AUTH_SECRET=<64-hex-secret> \
  -e OPENAI_API_KEY=... \
  -e ANTHROPIC_API_KEY=... \
  -v "$(pwd)/data/docker-paperclip:/paperclip" \
  paperwork-local
```

Notes:

- Without API keys, the app still runs normally.
- Adapter environment checks in papercompany will surface missing auth/CLI prerequisites.

## Untrusted PR Review Container

If you want a separate Docker environment for reviewing untrusted pull requests with `codex` or `claude`, use the dedicated review workflow in `doc/UNTRUSTED-PR-REVIEW.md`.

That setup keeps CLI auth state in Docker volumes instead of your host home directory and uses a separate scratch workspace for PR checkouts and preview runs.

## Onboard Smoke Test (Ubuntu + npm only)

Use this when you want to mimic a fresh machine that only has Ubuntu + npm and verify:

- `npx paperclipai onboard --yes` completes
- the server binds to `0.0.0.0:3100` inside the container so host access works
- onboard/run banners and startup logs are visible in your terminal

Build + run:

```sh
./scripts/docker-onboard-smoke.sh
```

Open: `http://localhost:3131` (default smoke host port)

Useful overrides:

```sh
HOST_PORT=3200 PAPERCLIPAI_VERSION=latest ./scripts/docker-onboard-smoke.sh
PAPERCLIP_DEPLOYMENT_MODE=authenticated PAPERCLIP_DEPLOYMENT_EXPOSURE=private ./scripts/docker-onboard-smoke.sh
SMOKE_DETACH=true SMOKE_METADATA_FILE=/tmp/paperclip-smoke.env PAPERCLIPAI_VERSION=latest ./scripts/docker-onboard-smoke.sh
```

Notes:

- Persistent data is mounted at `./data/docker-onboard-smoke` by default.
- Container runtime user id defaults to your local `id -u` so the mounted data dir stays writable while avoiding root runtime.
- Smoke script defaults to `authenticated/private` mode so `HOST=0.0.0.0` can be exposed to the host.
- Smoke script defaults host port to `3131` to avoid conflicts with the regular Docker port `3100` and local dev on `3200`.
- Smoke script also defaults `PAPERCLIP_PUBLIC_URL` to `http://localhost:<HOST_PORT>` so bootstrap invite URLs and auth callbacks use the reachable host port instead of the container's internal `3100`.
- In authenticated mode, the smoke script defaults `SMOKE_AUTO_BOOTSTRAP=true` and drives the real bootstrap path automatically: it signs up a real user, runs `paperclipai auth bootstrap-ceo` inside the container to mint a real bootstrap invite, accepts that invite over HTTP, and verifies board session access.
- Run the script in the foreground to watch the onboarding flow; stop with `Ctrl+C` after validation.
- Set `SMOKE_DETACH=true` to leave the container running for automation and optionally write shell-ready metadata to `SMOKE_METADATA_FILE`.
- The image definition is in `Dockerfile.onboard-smoke`.
