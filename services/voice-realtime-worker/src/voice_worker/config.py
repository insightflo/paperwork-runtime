"""Fail-closed environment configuration for the Paperwork voice realtime worker."""

from __future__ import annotations

import os
from collections.abc import Mapping
from urllib.parse import urlparse

from pydantic import BaseModel, ConfigDict, Field, SecretStr, field_validator

DEFAULT_VOICE_MODEL = "gpt-realtime"
DEFAULT_BARGE_IN_MIN_INTERRUPTION_MS = 20
_LOCALHOST_HOSTS = frozenset({"localhost", "127.0.0.1", "::1"})
_REQUIRED_ENV = {
    "paperwork_api_base_url": "PAPERWORK_API_BASE_URL", "paperwork_worker_token": "PAPERWORK_WORKER_TOKEN",
    "livekit_url": "LIVEKIT_URL", "livekit_api_key": "LIVEKIT_API_KEY",
    "livekit_api_secret": "LIVEKIT_API_SECRET", "openai_api_key": "OPENAI_API_KEY",
}


def _validate_url(raw: str, *, schemes: frozenset[str], allow_local_http: bool) -> str:
    value = raw.strip().rstrip("/")
    p = urlparse(value)
    scheme, host = p.scheme.lower(), (p.hostname or "").lower()
    if not host or p.username or p.password or p.query or p.fragment:
        raise ValueError("URL must have a hostname and no credentials, query params, or fragments")
    if scheme in schemes or (allow_local_http and scheme == "http" and host in _LOCALHOST_HOSTS):
        return value
    hint = " or http://localhost" if allow_local_http else ""
    raise ValueError(f"URL scheme must be {'/'.join(sorted(schemes))}{hint}")


class WorkerConfig(BaseModel):
    """Validated runtime settings; secrets use SecretStr so they are never logged."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    paperwork_api_base_url: str
    paperwork_worker_token: SecretStr
    livekit_url: str
    livekit_api_key: SecretStr
    livekit_api_secret: SecretStr
    openai_api_key: SecretStr
    voice_default_model: str = Field(default=DEFAULT_VOICE_MODEL, min_length=1, max_length=120)
    voice_barge_in_min_interruption_ms: int = Field(default=DEFAULT_BARGE_IN_MIN_INTERRUPTION_MS, ge=10, le=2000)
    http_timeout_sec: float = Field(default=15.0, ge=1.0, le=120.0)

    @field_validator("paperwork_api_base_url", "livekit_url")
    @classmethod
    def _check_urls(cls, v: str, info) -> str:
        if info.field_name == "paperwork_api_base_url":
            return _validate_url(v, schemes=frozenset({"https"}), allow_local_http=True)
        return _validate_url(v, schemes=frozenset({"wss", "https"}), allow_local_http=False)

    @field_validator("paperwork_worker_token", "livekit_api_key", "livekit_api_secret", "openai_api_key")
    @classmethod
    def _check_secret(cls, v: SecretStr, info) -> SecretStr:
        raw = v.get_secret_value().strip()
        if not raw or any(ch.isspace() for ch in raw):
            raise ValueError(f"{info.field_name} must be a non-empty token without whitespace")
        return SecretStr(raw)

    @field_validator("voice_default_model")
    @classmethod
    def _check_model(cls, v: str) -> str:
        if not v.strip():
            raise ValueError("voice_default_model must be non-empty")
        return v.strip()

    def safe_summary(self) -> dict[str, object]:
        return {
            "paperwork_api_base_url": self.paperwork_api_base_url, "livekit_url": self.livekit_url,
            "voice_default_model": self.voice_default_model, "http_timeout_sec": self.http_timeout_sec,
            "voice_barge_in_min_interruption_ms": self.voice_barge_in_min_interruption_ms,
            "has_worker_token": True, "has_livekit_credentials": True, "has_openai_api_key": True,
        }


def load_config(environ: Mapping[str, str] | None = None) -> WorkerConfig:
    env = os.environ if environ is None else environ
    missing = [k for k in _REQUIRED_ENV.values() if not (env.get(k) or "").strip()]
    if missing:
        raise ValueError(f"Missing required environment variables: {', '.join(missing)}")
    payload: dict[str, object] = {f: env[k] for f, k in _REQUIRED_ENV.items()}
    for k, f, cast in (("VOICE_DEFAULT_MODEL", "voice_default_model", str), ("VOICE_BARGE_IN_MIN_INTERRUPTION_MS", "voice_barge_in_min_interruption_ms", int), ("VOICE_HTTP_TIMEOUT_SEC", "http_timeout_sec", float)):
        if raw := (env.get(k) or "").strip():
            payload[f] = cast(raw)
    return WorkerConfig.model_validate(payload)
