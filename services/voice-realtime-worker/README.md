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
| `VOICE_DEFAULT_MODEL` | No | `gpt-realtime` | Default OpenAI Realtime model when room metadata omits `model` |
| `VOICE_BARGE_IN_MIN_INTERRUPTION_MS` | No | `20` | Minimum barge-in interruption window in ms (`10..2000`) |
| `VOICE_HTTP_TIMEOUT_SEC` | No | `15` | HTTP client timeout in seconds (`1..120`) |

## Key Alignment with Paperwork UI

Configure the matching LiveKit and OpenAI Realtime credentials for each company in the Paperwork
admin console at **`/bots?tab=external-channels`**:

1. Enter **LiveKit URL**, **LiveKit API Key**, **LiveKit API Secret**, **OpenAI Realtime API Key**,
   and **Default Model** (`gpt-realtime`).
2. Paperwork encrypts the three secret keys in `company_secrets` (`voice_livekit_api_key`,
   `voice_livekit_api_secret`, `voice_openai_realtime_api_key`) and mints short-lived (15 min)
   participant tokens for browsers via `POST /api/companies/:companyId/voice-realtime/sessions`.
3. Provide the same LiveKit server credentials and OpenAI Realtime API key to this worker process,
   along with a company-scoped `PAPERWORK_WORKER_TOKEN`.

## Paperwork API Integration

- **MCP Collab JSON-RPC 2.0**: `POST {PAPERWORK_API_BASE_URL}/api/companies/{companyId}/mcp/collab`
  exposes `list_peers`, `send_message`, `list_tasks`, and `create_task` as voice agent tools.
- **Session Finalization**: `POST {PAPERWORK_API_BASE_URL}/api/companies/{companyId}/voice-realtime/sessions/{sessionId}/complete`
  records duration, audio/text token counts, cost (`costCents`), and a redacted markdown summary on
  disconnect.

## Security Invariants

- **Bearer-Only Authentication**: Every HTTP request sends `Authorization: Bearer <token>`. Tokens
  are never placed in URL query strings (`?token=` is forbidden). Redirects are disabled so headers
  cannot leak across origins.
- **Zero Secret Logging**: `PAPERWORK_WORKER_TOKEN`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`, and
  `OPENAI_API_KEY` are wrapped in Pydantic `SecretStr` and omitted from `safe_summary()` and logs.
- **Company Isolation**: `companyId`, `sessionId`, `channelId`, and `threadId` are strictly UUID-validated
  before constructing request URLs or executing collaboration tools.

## Syntax Verification

```bash
python3 -m py_compile \
  src/voice_worker/config.py \
  src/voice_worker/mcp_collab_client.py \
  src/voice_worker/agent.py
```
