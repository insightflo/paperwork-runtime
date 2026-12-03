#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";

const adapter = process.env.STUB_ADAPTER || "claude_local";
const scenario = process.env.STUB_SCENARIO || "happy";
const args = process.argv.slice(2);

if (adapter === "pi_local" && args.includes("--list-models")) {
  process.stdout.write("provider  model\nopenai    gpt-4.1-mini\n");
  process.exit(0);
}

if (process.env.STUB_SPAWN_COUNT_FILE) {
  fs.appendFileSync(process.env.STUB_SPAWN_COUNT_FILE, `${process.pid}\n`, "utf8");
}

function readStdinOnce() {
  if (adapter !== "pi_local") return Promise.resolve("");
  return new Promise((resolve) => {
    let buf = "";
    process.stdin.setEncoding("utf8");
    const onData = (chunk) => {
      buf += chunk;
      if (buf.includes("\n")) {
        process.stdin.off("data", onData);
        resolve(buf);
      }
    };
    process.stdin.on("data", onData);
    setTimeout(() => { process.stdin.off("data", onData); resolve(buf); }, 250);
  });
}

function emitHappy() {
  const lines = {
    claude_local: [
      { type: "system", subtype: "init", session_id: "claude-sess-1", model: "claude-sonnet-4" },
      { type: "assistant", session_id: "claude-sess-1", message: { content: [{ type: "text", text: "claude ok" }] } },
      { type: "result", subtype: "success", session_id: "claude-sess-1", result: "claude ok", usage: { input_tokens: 12, output_tokens: 5, cache_read_input_tokens: 3 }, total_cost_usd: 0.02 },
    ],
    devin_local: [
      { type: "result", session_id: "devin-sess-1", summary: "devin ok", usage: { inputTokens: 15, outputTokens: 6, cachedInputTokens: 4 } },
    ],
    commandcode_local: [
      { type: "result", subtype: "success", sessionId: "cc-sess-1", usage: { inputTokens: 14, outputTokens: 7, cacheReadTokens: 3 }, durationMs: 1, finalText: "commandcode ok" },
    ],
    codex_local: [
      { type: "thread.started", thread_id: "codex-sess-1" },
      { type: "item.completed", item: { type: "agent_message", text: "codex ok" } },
      { type: "turn.completed", usage: { input_tokens: 16, cached_input_tokens: 2, output_tokens: 8 } },
    ],
    pi_local: [
      { type: "session", version: 3, id: "pi-sess-1", cwd: process.cwd() },
      { type: "turn_start" },
      { type: "turn_end", message: { role: "assistant", content: [{ type: "text", text: "pi ok" }], usage: { input: 11, output: 4, cacheRead: 2, cost: { total: 0.03 } } }, toolResults: [] },
      { type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "pi ok" }] }], willRetry: false },
      { type: "agent_settled" },
    ],
  }[adapter];
  for (const frame of lines) process.stdout.write(`${JSON.stringify(frame)}\n`);
}

async function main() {
  await readStdinOnce();
  if (scenario === "happy") { emitHappy(); process.exit(0); }
  if (scenario === "env_dump") {
    fs.writeFileSync(process.env.STUB_DUMP_FILE, JSON.stringify({ cwd: process.cwd(), env: process.env, argv: args }), "utf8");
    emitHappy();
    process.exit(0);
  }
  if (scenario === "chunks") {
    const first = adapter === "pi_local"
      ? `${JSON.stringify({ type: "session", version: 3, id: "pi-chunk", cwd: process.cwd() })}\n`
      : adapter === "codex_local"
        ? `${JSON.stringify({ type: "thread.started", thread_id: "codex-chunk" })}\n`
        : "chunk-one\n";
    process.stdout.write(first);
    await new Promise((r) => setTimeout(r, 35));
    process.stderr.write("chunk-err-two\n");
    await new Promise((r) => setTimeout(r, 35));
    emitHappy();
    process.exit(0);
  }
  if (scenario === "unknown_session") {
    if (adapter === "claude_local") {
      process.stdout.write(`${JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, session_id: "stale-sess", result: "No conversation found with session ID stale-sess" })}\n`);
    } else {
      process.stderr.write("Error: unknown session stale-sess\n");
    }
    process.exit(1);
  }
  if (scenario === "overload") {
    if (adapter === "claude_local") {
      process.stdout.write(`${JSON.stringify({ type: "result", subtype: "success", is_error: true, api_error_status: 529, session_id: "claude-sess-1", result: "API Error: 529 overloaded" })}\n`);
      process.exit(0);
    }
    process.stderr.write("API Error: 429 rate limit exceeded\n");
    process.exit(1);
  }
  if (scenario === "crash") { process.stderr.write(`fatal ${adapter} crash\n`); process.exit(2); }
  if (scenario === "grandchild") {
    if (process.env.STUB_IGNORE_SIGTERM === "1") process.on("SIGTERM", () => {});
    const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    fs.writeFileSync(process.env.STUB_PID_FILE, JSON.stringify({ rootPid: process.pid, grandchildPid: gc.pid }), "utf8");
    if (adapter === "pi_local") process.stdout.write(`${JSON.stringify({ type: "session", version: 3, id: "pi-gc", cwd: process.cwd() })}\n`);
    setInterval(() => {}, 1000);
  }
}
void main();
