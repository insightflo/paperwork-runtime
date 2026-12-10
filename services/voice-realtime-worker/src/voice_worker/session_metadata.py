"""Stdlib-only tamper-proof LiveKit room-bound session metadata parser (v1)."""

from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass
import json
from uuid import UUID


@dataclass(frozen=True)
class SessionMetadata:
    company_id: str
    session_id: str
    room_name: str | None = None
    channel_id: str | None = None
    thread_id: str | None = None
    agent_id: str | None = None
    model: str | None = None
    version: int = 1


def _pick(data: dict[str, object], *keys: str) -> object:
    for key in keys:
        if key in data and data[key] is not None:
            return data[key]
    return None


def _parse_uuid(value: object, *, required: bool) -> str | None:
    if value is None or value == "":
        if required:
            raise ValueError("missing_required_uuid")
        return None
    if not isinstance(value, str):
        raise ValueError("invalid_uuid_type")
    return str(UUID(value.strip()))


def parse_session_metadata(
    raw_metadata: str | None, expected_room_name: str | None = None,
) -> SessionMetadata:
    if not isinstance(raw_metadata, str) or not raw_metadata.strip():
        raise ValueError("missing_session_metadata")
    data = json.loads(raw_metadata)
    if not isinstance(data, dict):
        raise ValueError("LiveKit session metadata must be a JSON object")

    version = 1
    if "v" in data:
        raw_v = data["v"]
        if isinstance(raw_v, bool) or not isinstance(raw_v, int) or raw_v != 1:
            raise ValueError("unsupported_session_metadata_version")
        version = raw_v

    company_id = _parse_uuid(_pick(data, "companyId", "company_id"), required=True)
    session_id = _parse_uuid(_pick(data, "sessionId", "session_id"), required=True)
    assert company_id is not None and session_id is not None

    raw_room = _pick(data, "roomName", "room_name")
    if raw_room is not None and not isinstance(raw_room, str):
        raise ValueError("room_metadata_mismatch")
    room_name = raw_room.strip() if isinstance(raw_room, str) and raw_room.strip() else None

    expected_room = expected_room_name.strip() if isinstance(expected_room_name, str) else ""
    if expected_room:
        if not expected_room.startswith(f"pw-voice-{company_id[:8]}-"):
            raise ValueError("room_company_prefix_mismatch")
        if raw_room is not None and room_name != expected_room:
            raise ValueError("room_metadata_mismatch")

    raw_model = data.get("model")
    return SessionMetadata(
        company_id=company_id, session_id=session_id, room_name=room_name,
        channel_id=_parse_uuid(_pick(data, "channelId", "channel_id"), required=False),
        thread_id=_parse_uuid(_pick(data, "threadId", "thread_id"), required=False),
        agent_id=_parse_uuid(_pick(data, "agentId", "agent_id"), required=False),
        model=raw_model.strip() if isinstance(raw_model, str) and raw_model.strip() else None,
        version=version,
    )


def extract_session_metadata(
    job_metadata: str | None, room_metadata: str | None,
    participant_metadatas: Iterable[str | None] = (), expected_room_name: str | None = None,
) -> SessionMetadata:
    for group in ((job_metadata, room_metadata), participant_metadatas):
        for raw in group:
            if isinstance(raw, str) and raw.strip():
                return parse_session_metadata(raw, expected_room_name=expected_room_name)
    raise ValueError("missing_session_metadata")
