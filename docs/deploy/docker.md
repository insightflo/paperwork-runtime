---
title: Docker
summary: Docker Compose quickstart
---

Run papercompany in Docker without installing the application dependencies locally.

## 1. Create a Compose `.env`

Both Compose files fail closed until `BETTER_AUTH_SECRET` is set. The safest setup is the checked-in generator, which creates a mode-600 `.env` with a fresh 64-hex-character secret:

```sh
node scripts/generate-env.mjs --yes
```

The generator never prints the full secret unless you explicitly pass `--print-secret`. If Node is not installed locally, copy `.env.example` to `.env` and fill in your own 32-byte hex `BETTER_AUTH_SECRET` instead. Never commit `.env`.

## Docker Compose (recommended)

`docker-compose.yml` runs PostgreSQL 17 and the papercompany server together. The server publishes host port `3100` to container port `3100`, waits for the database healthcheck, and serves the UI on the same port.

```sh
docker compose up --build
```

Open [http://localhost:3100/get-started](http://localhost:3100/get-started) after the database healthcheck passes and the server starts.

For a reverse proxy, TLS terminator, or non-local hostname, set the external origin before starting Compose:

```sh
PAPERWORK_PUBLIC_URL=https://paperwork.example.com docker compose up --build
```

You can also set `PAPERWORK_PUBLIC_URL` in `.env`. Use the URL users actually open in the browser; auth callbacks and invite links derive from it.

## Quickstart Compose (single container)

`docker-compose.quickstart.yml` runs one container with embedded PostgreSQL and a bind-mounted data directory:

```sh
docker compose -f docker-compose.quickstart.yml up --build
```

Open [http://localhost:3100](http://localhost:3100).

Defaults:

- Host port: `3100` (container port is always `3100`)
- Data directory: `./data/docker-paperclip`
- Public URL: `http://localhost:3100`

Override with environment variables, keeping the public URL in sync with the host port:

```sh
PAPERWORK_PORT=3300 \
PAPERWORK_PUBLIC_URL=http://localhost:3300 \
PAPERWORK_DATA_DIR=./data/pc \
  docker compose -f docker-compose.quickstart.yml up --build
```

## Manual Docker Build

The `Dockerfile` image pins `PORT=3100` and requires an authentication secret in its default authenticated mode:

```sh
docker build -t paperwork-local .
docker run --name paperwork \
  -p 3100:3100 \
  -e HOST=0.0.0.0 \
  -e PAPERWORK_HOME=/paperclip \
  -e BETTER_AUTH_SECRET=<64-hex-secret> \
  -v "$(pwd)/data/docker-paperclip:/paperclip" \
  paperwork-local
```

Open [http://localhost:3100](http://localhost:3100).

## Data Persistence

All data is persisted under the bind mount or named volume:

- Embedded PostgreSQL data in quickstart/manual mode
- Uploaded assets
- Local secrets key
- Agent workspace data

The quickstart examples use `./data/docker-paperclip`. The full Compose file uses the named volumes `pgdata` (external PostgreSQL) and `paperclip-data` (application data).

## Claude and Codex Adapters in Docker

The Docker image pre-installs:

- `claude` (Anthropic Claude Code CLI)
- `codex` (OpenAI Codex CLI)

Pass API keys to enable local adapter runs inside the container:

```sh
docker run --name paperwork \
  -p 3100:3100 \
  -e HOST=0.0.0.0 \
  -e PAPERWORK_HOME=/paperclip \
  -e BETTER_AUTH_SECRET=<64-hex-secret> \
  -e OPENAI_API_KEY=sk-... \
  -e ANTHROPIC_API_KEY=sk-... \
  -v "$(pwd)/data/docker-paperclip:/paperclip" \
  paperwork-local
```

Without API keys, the app runs normally — adapter environment checks will surface missing prerequisites.
