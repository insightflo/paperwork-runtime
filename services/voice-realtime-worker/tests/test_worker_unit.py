"""Stdlib-first unit tests for Paperwork voice realtime worker (BOT-3a)."""

from __future__ import annotations

import asyncio, importlib.util, json, sys, unittest
from pathlib import Path

SRC_DIR = Path(__file__).resolve().parents[1] / "src"
if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

from voice_worker.session_metadata import extract_session_metadata, parse_session_metadata  # noqa: E402

HAS_RUNTIME_DEPS = bool(importlib.util.find_spec("pydantic") and importlib.util.find_spec("httpx"))
COMPANY_ID = "11111111-1111-4111-8111-111111111111"
SESSION_ID = "22222222-2222-4222-8222-222222222222"
CHANNEL_ID = "33333333-3333-4333-8333-333333333333"
THREAD_ID = "44444444-4444-4444-8444-444444444444"
AGENT_ID = "55555555-5555-4555-8555-555555555555"
ROOM_NAME = "pw-voice-11111111-abcdef123456"

CANONICAL_V1_JSON = (
    '{"v":1,"companyId":"11111111-1111-4111-8111-111111111111",'
    '"sessionId":"22222222-2222-4222-8222-222222222222",'
    '"roomName":"pw-voice-11111111-abcdef123456",'
    '"channelId":"33333333-3333-4333-8333-333333333333",'
    '"threadId":"44444444-4444-4444-8444-444444444444",'
    '"agentId":"55555555-5555-4555-8555-555555555555","model":"gpt-realtime"}'
)


def _meta_json(**overrides: object) -> str:
    payload: dict[str, object] = {
        "v": 1, "companyId": COMPANY_ID, "sessionId": SESSION_ID,
        "roomName": ROOM_NAME, "model": "gpt-realtime",
    }
    payload.update(overrides)
    return json.dumps(payload)


class SessionMetadataContractTests(unittest.TestCase):
    def test_canonical_v1_fixture_parity(self) -> None:
        parsed = parse_session_metadata(CANONICAL_V1_JSON, expected_room_name=ROOM_NAME)
        self.assertEqual(parsed.version, 1)
        self.assertEqual(parsed.company_id, COMPANY_ID)
        self.assertEqual(parsed.session_id, SESSION_ID)
        self.assertEqual(parsed.room_name, ROOM_NAME)
        self.assertEqual(parsed.channel_id, CHANNEL_ID)
        self.assertEqual(parsed.thread_id, THREAD_ID)
        self.assertEqual(parsed.agent_id, AGENT_ID)
        self.assertEqual(parsed.model, "gpt-realtime")

    def test_priority_order_and_participant_fallback(self) -> None:
        job_sid = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
        room_sid = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
        part_sid = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
        j_meta, r_meta, p_meta = _meta_json(sessionId=job_sid), _meta_json(sessionId=room_sid), _meta_json(sessionId=part_sid)

        self.assertEqual(extract_session_metadata(j_meta, r_meta, [p_meta], expected_room_name=ROOM_NAME).session_id, job_sid)
        self.assertEqual(extract_session_metadata(" ", r_meta, [p_meta], expected_room_name=ROOM_NAME).session_id, room_sid)
        self.assertEqual(extract_session_metadata(None, "", [None, " ", p_meta], expected_room_name=ROOM_NAME).session_id, part_sid)
        with self.assertRaisesRegex(ValueError, "missing_session_metadata"):
            extract_session_metadata(None, "", [None, " "], expected_room_name=ROOM_NAME)

    def test_anti_spoofing_room_binding_version_and_uuid_checks(self) -> None:
        with self.assertRaisesRegex(ValueError, "room_company_prefix_mismatch"):
            parse_session_metadata(CANONICAL_V1_JSON, expected_room_name="pw-voice-99999999-abcdef123456")
        with self.assertRaisesRegex(ValueError, "room_metadata_mismatch"):
            parse_session_metadata(CANONICAL_V1_JSON, expected_room_name="pw-voice-11111111-otherroom999")
        with self.assertRaisesRegex(ValueError, "unsupported_session_metadata_version"):
            parse_session_metadata(_meta_json(v=2), expected_room_name=ROOM_NAME)
        with self.assertRaisesRegex(ValueError, "unsupported_session_metadata_version"):
            parse_session_metadata(_meta_json(v=True), expected_room_name=ROOM_NAME)
        with self.assertRaises(ValueError):
            parse_session_metadata(_meta_json(companyId="not-a-uuid"), expected_room_name=ROOM_NAME)
        with self.assertRaises(ValueError):
            parse_session_metadata(_meta_json(sessionId="bad-session-uuid"), expected_room_name=ROOM_NAME)


@unittest.skipUnless(HAS_RUNTIME_DEPS, "runtime deps not installed")
class RuntimeConfigAndClientTests(unittest.TestCase):
    def test_load_config_fail_closed_and_secret_redaction(self) -> None:
        from voice_worker.config import load_config

        with self.assertRaisesRegex(ValueError, "Missing required environment variables"):
            load_config({})
        env = {
            "PAPERWORK_API_BASE_URL": "https://api.example.com/",
            "PAPERWORK_WORKER_TOKEN": "worker-bearer-secret-val",
            "LIVEKIT_URL": "wss://livekit.example.com",
            "LIVEKIT_API_KEY": "livekit-key-secret-val",
            "LIVEKIT_API_SECRET": "livekit-secret-val",
            "OPENAI_API_KEY": "openai-realtime-secret-val",
        }
        cfg = load_config(env)
        summary = json.dumps(cfg.safe_summary())
        for key in ("PAPERWORK_WORKER_TOKEN", "LIVEKIT_API_KEY", "LIVEKIT_API_SECRET", "OPENAI_API_KEY"):
            self.assertNotIn(env[key], summary)
            self.assertNotIn(env[key], repr(cfg))

    def test_collab_client_bearer_only_and_uuid_validation(self) -> None:
        import httpx
        from voice_worker.mcp_collab_client import PaperworkCollabClient

        captured: dict[str, object] = {}

        def handler(request: httpx.Request) -> httpx.Response:
            captured["auth"] = request.headers.get("authorization")
            captured["query"] = request.url.query.decode("utf-8")
            captured["path"] = request.url.path
            return httpx.Response(200, json={"alreadyFinalized": False})

        with self.assertRaises(ValueError):
            PaperworkCollabClient(api_base_url="https://api.example.com?token=bad", bearer_token="tok")

        async def run() -> None:
            async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
                client = PaperworkCollabClient(
                    api_base_url="https://api.example.com", bearer_token="tok-bearer-only", http_client=http
                )
                with self.assertRaises(ValueError):
                    await client.complete_voice_session("invalid-uuid", SESSION_ID)
                res = await client.complete_voice_session(COMPANY_ID, SESSION_ID, status="completed", duration_sec=7)
                self.assertEqual(res, {"alreadyFinalized": False})

        asyncio.run(run())
        self.assertEqual(captured["auth"], "Bearer tok-bearer-only")
        self.assertEqual(captured["query"], "")
        self.assertEqual(captured["path"], f"/api/companies/{COMPANY_ID}/voice-realtime/sessions/{SESSION_ID}/complete")


if __name__ == "__main__":
    unittest.main()
