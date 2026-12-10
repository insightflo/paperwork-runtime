# Paperwork Voice Realtime Worker (`BOT-3a`)

Standalone Python 3.11+ worker bridging **LiveKit Agents** and **OpenAI `gpt-realtime`** with
Paperwork's company-scoped MCP collaboration and voice-session completion APIs.

## Quick Start

```bash
cd services/voice-realtime-worker
python3 -m venv .venv
source .venv/bin/activate
pip install -e .
paperwork-voice-worker start
```

## Environment Variables

All required variables are validated **fail-closed** on startup by `voice_worker.config.load_config()`.

| Variable | Required | Default | Rules |
| --- | --- | --- | --- |
| `PAPERWORK_API_BASE_URL` | Yes | — | `https://...` (or `http://localhost` for local dev); no credentials or query params |
| `PAPERWORK_WORKER_TOKEN` | Yes | — | Company-scoped Paperwork Bearer token (`Authorization: Bearer <token>`) |
| `LIVEKIT_URL` | Yes | — | `wss://...` or `https://...` LiveKit server URL |
| `LIVEKIT_API_KEY` | Yes | — | LiveKit server API key |
| `LIVEKIT_API_SECRET` | Yes | — | LiveKit server API secret |
| `OPENAI_API_KEY` | Yes | — | OpenAI API key with Realtime (`gpt-realtime`) access |
| `VOICE_DEFAULT_MODEL` | No | `gpt-realtime` | Default OpenAI Realtime model when metadata omits `model` |
| `VOICE_BARGE_IN_MIN_INTERRUPTION_MS` | No | `20` | Minimum barge-in interruption window in ms (`10..2000`) |
| `VOICE_HTTP_TIMEOUT_SEC` | No | `15` | HTTP client timeout in seconds (`1..120`) |

## Signed Room-Bound Metadata Contract (`v: 1`)

Paperwork mints short-lived (15 min) participant JWTs via `POST /api/companies/:companyId/voice-realtime/sessions`
with `canUpdateOwnMetadata: false` and a `v: 1` JSON metadata payload containing **public-to-participant routing IDs only**
(`companyId`, `sessionId`, `roomName`, optional `channelId`/`threadId`/`agentId`, and `model` — never API keys or secrets).

- **Extraction Priority**: `voice_worker.session_metadata.extract_session_metadata()` resolves `job` → `room` → `participant` metadata in order, falling back to signed participant JWT metadata when dispatch/room metadata is empty.
- **Anti-Spoofing Binding**: The parser rejects unsupported `v` values, invalid UUIDs, rooms whose prefix does not match `pw-voice-{companyId[:8]}-`, and any mismatch between `roomName` and the live room name.

## Key Alignment & Paperwork APIs

1. Configure **LiveKit URL**, **LiveKit API Key**, **LiveKit API Secret**, **OpenAI Realtime API Key**, and **Default Model** in Paperwork at **`/bots?tab=external-channels`** (stored encrypted in `company_secrets`).
2. Supply the matching LiveKit/OpenAI credentials and a company-scoped `PAPERWORK_WORKER_TOKEN` to this worker.
3. **MCP Collab JSON-RPC 2.0**: `POST {PAPERWORK_API_BASE_URL}/api/companies/{companyId}/mcp/collab` exposes `list_peers`, `send_message`, `list_tasks`, and `create_task`.
4. **Session Finalization**: `POST {PAPERWORK_API_BASE_URL}/api/companies/{companyId}/voice-realtime/sessions/{sessionId}/complete` records duration, token counts, cost, and a redacted markdown summary.

## Security Invariants

- **Bearer-Only Auth**: Every HTTP request sends `Authorization: Bearer <token>`; query tokens (`?token=`) and redirects are forbidden.
- **Zero Secret Logging**: All secret fields use Pydantic `SecretStr` and are omitted from `safe_summary()` and logs.
- **Company Isolation**: `companyId`, `sessionId`, `channelId`, and `threadId` are strictly UUID-validated before requests.

## Local Verification

```bash
cd services/voice-realtime-worker
python3 -m unittest discover -s tests -v
python3 -m py_compile src/voice_worker/config.py src/voice_worker/mcp_collab_client.py src/voice_worker/session_metadata.py src/voice_worker/agent.py
```

The metadata contract tests use Python's stdlib only; config and HTTP client tests automatically run when `pydantic` and `httpx` are installed in the active venv.

## Linux systemd Activation (2 Steps)

1. Create `/etc/papercompany/voice-worker.env` owned by `root:root` with mode `0600` (`sudo install -m 0600 -o root -g root /dev/null /etc/papercompany/voice-worker.env`) and populate the required variable names from the table above (`PAPERWORK_API_BASE_URL`, `PAPERWORK_WORKER_TOKEN`, `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`, `OPENAI_API_KEY`).
2. Copy the hardened template, adjust host paths if needed, and start the unit:

```bash
sudo cp deploy/papercompany-voice-worker.service.example /etc/systemd/system/papercompany-voice-worker.service
sudo systemctl daemon-reload
sudo systemctl enable --now papercompany-voice-worker
```
