"""LiveKit Agents + OpenAI gpt-realtime worker entrypoint for Paperwork BOT-3a."""

from __future__ import annotations

import asyncio, json, logging, os, time
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any
from uuid import UUID

from voice_worker.config import load_config
from voice_worker.mcp_collab_client import PaperworkCollabClient, TerminalSessionStatus

try:
    from livekit.agents import Agent, AgentSession, AutoSubscribe, WorkerOptions, cli, function_tool
    from livekit.plugins import openai as lk_openai
    LIVEKIT_SDK_AVAILABLE = True
except ImportError:  # pragma: no cover - allows syntax/unit checks without LiveKit runtime
    Agent = AgentSession = AutoSubscribe = WorkerOptions = cli = lk_openai = None  # type: ignore[assignment]
    LIVEKIT_SDK_AVAILABLE = False

    def function_tool(fn: Callable[..., Any]) -> Callable[..., Any]:  # type: ignore[misc]
        return fn

logger = logging.getLogger("paperwork.voice_worker")
_MAX_SUMMARY_LINES = 40
_SYSTEM_INSTRUCTIONS = (
    "You are a Paperwork realtime voice assistant. Keep replies concise and natural for voice. "
    "Use the provided collaboration tools within the caller's company only. Never repeat or invent secrets."
)


@dataclass(frozen=True)
class SessionMetadata:
    company_id: str
    session_id: str
    channel_id: str | None = None
    thread_id: str | None = None
    model: str | None = None


@dataclass
class SessionUsage:
    started_at: float = field(default_factory=time.monotonic)
    input_audio_tokens: int = 0
    output_audio_tokens: int = 0
    input_text_tokens: int = 0
    output_text_tokens: int = 0
    cost_cents: int = 0
    summary_lines: list[str] = field(default_factory=list)

    def duration_sec(self) -> int:
        return max(0, int(time.monotonic() - self.started_at))

    def record_note(self, speaker: str, text: str) -> None:
        cleaned = " ".join(text.strip().split())
        if cleaned and len(self.summary_lines) < _MAX_SUMMARY_LINES:
            self.summary_lines.append(f"- **{speaker}**: {cleaned[:280]}")

    def absorb_metrics(self, event: Any) -> None:
        m = getattr(event, "metrics", event)
        for name in ("input_audio_tokens", "output_audio_tokens", "input_text_tokens", "output_text_tokens"):
            val = getattr(m, name, None)
            if isinstance(val, int) and val > 0:
                setattr(self, name, getattr(self, name) + val)

    def render_summary(self, room_name: str, model: str) -> str:
        header = f"### Voice Session Summary (`{model}`, room `{room_name}`, {self.duration_sec()}s)"
        lines = self.summary_lines or ["- Session completed with no captured transcript notes."]
        return "\n".join([header, *lines])


def parse_session_metadata(raw_metadata: str | None) -> SessionMetadata:
    data = json.loads(raw_metadata or "{}")
    if not isinstance(data, dict):
        raise ValueError("LiveKit session metadata must be a JSON object")
    company_id = str(UUID(str(data.get("companyId") or data.get("company_id") or "")))
    session_id = str(UUID(str(data.get("sessionId") or data.get("session_id") or "")))
    ch, th, mdl = data.get("channelId") or data.get("channel_id"), data.get("threadId") or data.get("thread_id"), data.get("model")
    return SessionMetadata(
        company_id=company_id, session_id=session_id,
        channel_id=str(UUID(str(ch))) if ch else None, thread_id=str(UUID(str(th))) if th else None,
        model=mdl.strip() if isinstance(mdl, str) and mdl.strip() else None,
    )


def build_collab_tools(client: PaperworkCollabClient, meta: SessionMetadata) -> list[Any]:
    @function_tool
    async def list_peers() -> str:
        """List available company agents and paired endpoint bots."""
        return json.dumps(await client.list_peers(meta.company_id), ensure_ascii=False)

    @function_tool
    async def send_message(body: str, channel_id: str = "", thread_id: str = "", title: str = "") -> str:
        """Post a message to a collaboration channel thread in this company."""
        res = await client.send_message(
            meta.company_id, channel_id.strip() or meta.channel_id or "", body,
            thread_id=thread_id.strip() or meta.thread_id, title=title.strip() or None,
        )
        return json.dumps(res, ensure_ascii=False)

    @function_tool
    async def list_tasks(status: str = "", limit: int = 20) -> str:
        """List recent sanitized tasks in this company."""
        return json.dumps(await client.list_tasks(meta.company_id, status=status.strip() or None, limit=limit), ensure_ascii=False)

    @function_tool
    async def create_task(title: str, description: str = "", priority: str = "medium") -> str:
        """Create a new task in this company."""
        res = await client.create_task(meta.company_id, title, description=description or None, priority=priority or None)
        return json.dumps(res, ensure_ascii=False)

    return [list_peers, send_message, list_tasks, create_task]


async def entrypoint(ctx: Any) -> None:
    """LiveKit Agents entrypoint with OpenAI gpt-realtime and ~20ms barge-in."""
    if not LIVEKIT_SDK_AVAILABLE:
        raise RuntimeError("livekit-agents and livekit-plugins-openai must be installed to run")
    config = load_config()
    await ctx.connect(auto_subscribe=AutoSubscribe.AUDIO_ONLY)
    raw_meta = getattr(getattr(ctx, "job", None), "metadata", None) or getattr(ctx.room, "metadata", None)
    meta = parse_session_metadata(raw_meta)
    model_name, usage, disconnected = meta.model or config.voice_default_model, SessionUsage(), asyncio.Event()
    status: TerminalSessionStatus = "completed"
    if hasattr(ctx.room, "on"):
        ctx.room.on("disconnected", lambda *_: disconnected.set())

    async with PaperworkCollabClient(
        api_base_url=config.paperwork_api_base_url,
        bearer_token=config.paperwork_worker_token.get_secret_value(),
        timeout_sec=config.http_timeout_sec,
    ) as client:
        try:
            session = AgentSession(
                llm=lk_openai.realtime.RealtimeModel(model=model_name, api_key=config.openai_api_key.get_secret_value()),
                allow_interruptions=True,
                min_interruption_duration=config.voice_barge_in_min_interruption_ms / 1000.0,
            )
            if hasattr(session, "on"):
                session.on("metrics_collected", usage.absorb_metrics)
                session.on("conversation_item_added", lambda ev: usage.record_note(
                    str(getattr(getattr(ev, "item", ev), "role", "speaker")),
                    str(getattr(getattr(ev, "item", ev), "text_content", "") or ""),
                ))
            await session.start(room=ctx.room, agent=Agent(instructions=_SYSTEM_INSTRUCTIONS, tools=build_collab_tools(client, meta)))
            await disconnected.wait()
        except Exception:
            status = "failed"
            logger.exception("Voice session failed (session_id=%s)", meta.session_id)
            raise
        finally:
            try:
                await client.complete_voice_session(
                    meta.company_id, meta.session_id, status=status, duration_sec=usage.duration_sec(),
                    input_audio_tokens=usage.input_audio_tokens, output_audio_tokens=usage.output_audio_tokens,
                    input_text_tokens=usage.input_text_tokens, output_text_tokens=usage.output_text_tokens,
                    cost_cents=usage.cost_cents,
                    summary_markdown=usage.render_summary(getattr(ctx.room, "name", "unknown"), model_name),
                )
            except Exception:
                logger.warning("Failed to post voice session completion (session_id=%s)", meta.session_id)


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    config = load_config()
    logger.info("Starting Paperwork voice worker: %s", config.safe_summary())
    if not LIVEKIT_SDK_AVAILABLE:
        raise RuntimeError("Install livekit-agents and livekit-plugins-openai to launch the worker")
    os.environ.setdefault("LIVEKIT_URL", config.livekit_url)
    os.environ.setdefault("LIVEKIT_API_KEY", config.livekit_api_key.get_secret_value())
    os.environ.setdefault("LIVEKIT_API_SECRET", config.livekit_api_secret.get_secret_value())
    cli.run_app(WorkerOptions(entrypoint_fnc=entrypoint))


if __name__ == "__main__":
    main()
