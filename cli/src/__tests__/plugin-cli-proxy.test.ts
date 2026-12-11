import { Command } from "commander";
import { describe, expect, it, vi } from "vitest";
import { registerPluginProxyCommand } from "../commands/plugin-proxy.js";
import {
  PLUGIN_CLI_EXECUTE_TIMEOUT_MS,
  PLUGIN_CLI_FETCH_TIMEOUTS_MS,
  PLUGIN_CLI_RETRY_BACKOFFS_MS,
  describeUnreachableServer,
  fetchPluginCliContributions,
  findDisabledPluginForCommand,
  findPluginCliCommand,
  pluginCommandLabel,
  runPluginCliCommand,
  type PluginCliContributionEntry,
} from "../client/plugin-cli-proxy.js";

const BASE = "http://127.0.0.1:3100";
const TOKEN = "tok-super-secret";
const cmd = (name: string) => ({ name, summary: "", usage: name });
const entries: PluginCliContributionEntry[] = [
  { pluginId: "acme.on", displayName: "On", status: "ready", commands: [cmd("sync"), cmd("sync-now")] },
  { pluginId: "acme.off", displayName: "Off", status: "disabled", commands: [cmd("export")] },
];
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const netErr = (code: string, name = "TypeError") => Object.assign(new TypeError("fetch failed"), { name, cause: Object.assign(new Error(code), { code }) });

describe("plugin CLI proxy client", () => {
  it("pins the documented timeout/backoff constants", () => {
    expect(PLUGIN_CLI_FETCH_TIMEOUTS_MS).toEqual([1000, 2000, 2000]);
    expect(PLUGIN_CLI_RETRY_BACKOFFS_MS).toEqual([150, 500]);
    expect(PLUGIN_CLI_EXECUTE_TIMEOUT_MS).toBe(65 * 60 * 1000);
  });

  it("retries with escalating timeouts and succeeds on attempt 3", async () => {
    const timeouts: Array<AbortSignal | undefined> = [];
    const sleeps: number[] = [];
    const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => {
      timeouts.push(init?.signal ?? undefined);
      if (fetchImpl.mock.calls.length < 3) throw netErr("ETIMEDOUT");
      return json({ contributions: entries });
    });
    const result = await fetchPluginCliContributions({
      baseUrl: BASE, companyId: "co 1", token: TOKEN, fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: async (ms) => { sleeps.push(ms); },
    });
    expect(result).toEqual({ outcome: "ok", contributions: entries });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(sleeps).toEqual([150, 500]);
    expect(timeouts.every((s) => s instanceof AbortSignal)).toBe(true);
    const [url, init] = fetchImpl.mock.calls[2]! as unknown as [string, RequestInit];
    expect(url).toBe(`${BASE}/api/plugins/cli/contributions?companyId=co%201`);
    expect((init.headers as Record<string, string>).authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("reports unreachable after 3 attempts, never retries ECONNREFUSED, and flags 401/403", async () => {
    const always = vi.fn(async () => { throw netErr("ETIMEDOUT"); });
    const noSleep = async () => undefined;
    const exhausted = await fetchPluginCliContributions({ baseUrl: BASE, companyId: "c", fetchImpl: always as unknown as typeof fetch, sleep: noSleep });
    expect(exhausted).toMatchObject({ outcome: "unreachable", attempts: 3, lastTimeoutMs: 2000 });
    const refused = vi.fn(async () => { throw netErr("ECONNREFUSED"); });
    expect(await fetchPluginCliContributions({ baseUrl: BASE, companyId: "c", fetchImpl: refused as unknown as typeof fetch, sleep: noSleep }))
      .toMatchObject({ outcome: "unreachable", attempts: 1 });
    expect(refused).toHaveBeenCalledTimes(1);
    const denied = async () => json({ error: "no" }, 403);
    expect(await fetchPluginCliContributions({ baseUrl: BASE, companyId: "c", fetchImpl: denied as unknown as typeof fetch }))
      .toEqual({ outcome: "unauthorized", status: 403 });
  });

  it("describes ECONNREFUSED, EPERM, EACCES, TimeoutError and DNS failures", () => {
    expect(describeUnreachableServer(netErr("ECONNREFUSED"), BASE)).toContain("not running");
    expect(describeUnreachableServer(netErr("EPERM"), BASE)).toContain("EPERM");
    expect(describeUnreachableServer(netErr("EACCES"), BASE)).toContain("EACCES");
    const timeout = Object.assign(new Error("timed out"), { name: "TimeoutError" });
    expect(describeUnreachableServer(timeout, BASE)).toContain("did not respond");
    expect(describeUnreachableServer(netErr("ENOTFOUND"), BASE)).toContain("DNS");
  });

  it("finds enabled commands separately from disabled ones and labels subcommands", () => {
    expect(findPluginCliCommand(entries, "sync")?.entry.pluginId).toBe("acme.on");
    expect(findPluginCliCommand(entries, "export")).toBeNull();
    expect(findDisabledPluginForCommand(entries, "export")).toBe("acme.off");
    expect(findDisabledPluginForCommand(entries, "sync")).toBeNull();
    expect(pluginCommandLabel(entries[0]!, ["sync", "now", "--x"])).toBe("acme.on sync now");
    expect(pluginCommandLabel(entries[0]!, ["other"])).toBe("acme.on");
  });

  it("posts the execute payload and propagates exit code, stdout and stderr", async () => {
    const fetchImpl = vi.fn(async () => json({ exitCode: 7, stdout: "o", stderr: "e" }));
    const result = await runPluginCliCommand({
      baseUrl: `${BASE}/`, companyId: "co-1", token: TOKEN, pluginId: "acme.on", command: "sync", args: ["--force"],
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result).toEqual({ exitCode: 7, stdout: "o", stderr: "e" });
    const [url, init] = fetchImpl.mock.calls[0]! as unknown as [string, RequestInit];
    expect(url).toBe(`${BASE}/api/plugins/cli/execute`);
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({ companyId: "co-1", pluginId: "acme.on", command: "sync", args: ["--force"] });
  });

  it("never leaks the auth token in error output", async () => {
    const leaky = async () => { throw new Error(`connect failed with Bearer ${TOKEN}`); };
    const base = { baseUrl: BASE, companyId: "c", token: TOKEN, pluginId: "p", command: "sync", args: [] };
    const unreachable = await runPluginCliCommand({ ...base, fetchImpl: leaky as unknown as typeof fetch });
    expect(unreachable.exitCode).toBe(1);
    expect(unreachable.stderr).not.toContain(TOKEN);
    const echoed = await runPluginCliCommand({ ...base, fetchImpl: (async () => json({ error: `bad ${TOKEN}` }, 500)) as unknown as typeof fetch });
    expect(echoed).toMatchObject({ exitCode: 1 });
    expect(echoed.stderr).not.toContain(TOKEN);
  });
});

describe("registerPluginProxyCommand", () => {
  it("registers on a program without enablePositionalOptions (no startup crash)", () => {
    const program = new Command();
    expect(() => registerPluginProxyCommand(program)).not.toThrow();
    expect(program.commands.map((c) => c.name())).toContain("plugin");
  });
});
