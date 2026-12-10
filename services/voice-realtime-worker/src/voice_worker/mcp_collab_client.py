"""Async Paperwork MCP collab JSON-RPC 2.0 and voice-session completion client."""

from __future__ import annotations

import json
from typing import Any, Literal
from urllib.parse import urlparse
from uuid import UUID, uuid4

import httpx

TerminalSessionStatus = Literal["completed", "failed", "cancelled"]
_MAX_SUMMARY_CHARS = 16_000


class PaperworkApiError(RuntimeError):
    def __init__(self, message: str, *, status_code: int | None = None, rpc_code: int | None = None):
        super().__init__(message)
        self.status_code, self.rpc_code = status_code, rpc_code


def _require_uuid(value: str, label: str) -> str:
    try:
        return str(UUID(value.strip()))
    except (AttributeError, ValueError) as exc:
        raise ValueError(f"{label} must be a valid UUID") from exc


class PaperworkCollabClient:
    """Bearer-only async client for Paperwork MCP collab and voice session endpoints."""

    def __init__(
        self, *, api_base_url: str, bearer_token: str,
        timeout_sec: float = 15.0, http_client: httpx.AsyncClient | None = None,
    ) -> None:
        base = api_base_url.strip().rstrip("/")
        p = urlparse(base)
        if not p.hostname or p.query or p.fragment or p.username or p.password:
            raise ValueError("api_base_url must not contain credentials, query params, or fragments")
        token = bearer_token.strip()
        if not token or any(ch.isspace() for ch in token):
            raise ValueError("bearer_token must be a non-empty token without whitespace")
        self._api_base = base
        self._headers = {
            "Authorization": f"Bearer {token}", "Content-Type": "application/json", "Accept": "application/json",
        }
        self._owns_client = http_client is None
        self._client = http_client or httpx.AsyncClient(timeout=timeout_sec, follow_redirects=False)

    async def __aenter__(self) -> PaperworkCollabClient:
        return self

    async def __aexit__(self, *_: object) -> None:
        await self.aclose()

    async def aclose(self) -> None:
        if self._owns_client:
            await self._client.aclose()

    async def call_tool(self, company_id: str, tool_name: str, arguments: dict[str, Any] | None = None) -> Any:
        """Invoke a Paperwork MCP collab tool via JSON-RPC 2.0 POST (Bearer header only)."""
        cid = _require_uuid(company_id, "company_id")
        url = f"{self._api_base}/api/companies/{cid}/mcp/collab"
        body = {
            "jsonrpc": "2.0", "id": str(uuid4()), "method": "tools/call",
            "params": {"name": tool_name, "arguments": arguments or {}},
        }
        resp = await self._client.post(url, headers=self._headers, json=body)
        if resp.status_code >= 400:
            raise PaperworkApiError(f"MCP collab HTTP {resp.status_code} ({tool_name})", status_code=resp.status_code)
        payload = resp.json()
        if isinstance(payload, dict) and payload.get("error"):
            err = payload["error"]
            raise PaperworkApiError(str(err.get("message", "MCP error")), status_code=resp.status_code, rpc_code=err.get("code"))
        result = payload.get("result") if isinstance(payload, dict) else None
        if isinstance(result, dict) and isinstance(result.get("content"), list):
            for item in result["content"]:
                if isinstance(item, dict) and item.get("type") == "text" and isinstance(item.get("text"), str):
                    try:
                        return json.loads(item["text"])
                    except json.JSONDecodeError:
                        return item["text"]
        return result

    async def list_peers(self, company_id: str) -> Any:
        return await self.call_tool(company_id, "list_peers", {})

    async def send_message(
        self, company_id: str, channel_id: str, body: str, *,
        thread_id: str | None = None, title: str | None = None,
        action_kind: str | None = None, target_agent_id: str | None = None,
    ) -> Any:
        if not thread_id and not title:
            raise ValueError("send_message requires thread_id or title")
        args: dict[str, Any] = {"channelId": _require_uuid(channel_id, "channel_id"), "body": body.strip()}
        if thread_id: args["threadId"] = _require_uuid(thread_id, "thread_id")
        if title: args["title"] = title.strip()
        if action_kind: args["actionKind"] = action_kind
        if target_agent_id: args["targetAgentId"] = _require_uuid(target_agent_id, "target_agent_id")
        return await self.call_tool(company_id, "send_message", args)

    async def list_tasks(self, company_id: str, *, status: str | None = None, limit: int | None = None) -> Any:
        args: dict[str, Any] = {}
        if status: args["status"] = status.strip()
        if limit is not None: args["limit"] = max(1, min(50, int(limit)))
        return await self.call_tool(company_id, "list_tasks", args)

    async def create_task(
        self, company_id: str, title: str, *, description: str | None = None,
        priority: str | None = None, assignee_agent_id: str | None = None,
    ) -> Any:
        args: dict[str, Any] = {"title": title.strip()}
        if description is not None: args["description"] = description
        if priority: args["priority"] = priority
        if assignee_agent_id: args["assigneeAgentId"] = _require_uuid(assignee_agent_id, "assignee_agent_id")
        return await self.call_tool(company_id, "create_task", args)

    async def complete_voice_session(
        self, company_id: str, session_id: str, *, status: TerminalSessionStatus = "completed",
        duration_sec: int = 0, input_audio_tokens: int = 0, output_audio_tokens: int = 0,
        input_text_tokens: int = 0, output_text_tokens: int = 0, cost_cents: int = 0,
        summary_markdown: str | None = None,
    ) -> dict[str, Any]:
        cid, sid = _require_uuid(company_id, "company_id"), _require_uuid(session_id, "session_id")
        url = f"{self._api_base}/api/companies/{cid}/voice-realtime/sessions/{sid}/complete"
        payload: dict[str, Any] = {
            "status": status, "durationSec": max(0, int(duration_sec)),
            "inputAudioTokens": max(0, int(input_audio_tokens)),
            "outputAudioTokens": max(0, int(output_audio_tokens)),
            "inputTextTokens": max(0, int(input_text_tokens)),
            "outputTextTokens": max(0, int(output_text_tokens)),
            "costCents": max(0, int(cost_cents)),
        }
        if summary_markdown is not None:
            payload["summaryMarkdown"] = summary_markdown.strip()[:_MAX_SUMMARY_CHARS] or None
        resp = await self._client.post(url, headers=self._headers, json=payload)
        if resp.status_code >= 400:
            raise PaperworkApiError(f"Voice session complete HTTP {resp.status_code}", status_code=resp.status_code)
        return resp.json()
