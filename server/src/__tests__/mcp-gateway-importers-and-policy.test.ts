import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { companies, createDb, type Db } from "@paperwork/db";
import {
  assertSafeMcpEgressSyntax, assertSafeMcpEgressTarget, assertSafeMcpStdioCommand, sanitizeStdioEnv,
} from "../services/mcp-gateway/egress-policy.js";
import { parseCliMcpConfig } from "../services/mcp-gateway/importers/four-cli.js";
import { stripJsonc } from "../services/mcp-gateway/importers/jsonc-strip.js";
import { parseToml } from "../services/mcp-gateway/importers/toml-subset.js";
import { exposedName, isValidSlug, namesOf, normalizeSlug, uniqueSlug } from "../services/mcp-gateway/names.js";
import {
  decodeParamHeader, paramHeaderMismatch, redactHeaders, redactSecretValues, resolveHeaderRefs,
} from "../services/mcp-gateway/param-headers.js";
import {
  createGatewayConnection, createGatewayToken, hashGatewayToken, listGatewayTokens,
  lookupActiveGatewayToken, revokeGatewayToken, rotateGatewayToken, softDeleteGatewayConnection,
} from "../services/mcp-gateway/store.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const SECRET = "sk-live-SUPERSECRET123";
const OFF = { env: {} as NodeJS.ProcessEnv };
const ON = { env: { PAPERWORK_MCP_GATEWAY_STDIO_ENABLED: "1", PAPERWORK_MCP_GATEWAY_STDIO_ALLOWLIST: "npx,/opt/bin/tool" } as NodeJS.ProcessEnv };

describe("4-CLI importers (raw secrets stripped)", () => {
  it("claude user (global + project scope) and project .mcp.json", () => {
    const text = JSON.stringify({
      mcpServers: {
        remote: { type: "http", url: "https://mcp.example.com/mcp", headers: { Authorization: `Bearer ${SECRET}` } },
        sse1: { type: "sse", url: "https://sse.example.com/s" },
        stdio1: { command: "npx", args: ["-y", "pkg"], env: { API_KEY: SECRET } },
      },
      projects: { "/work/p": { mcpServers: { scoped: { command: "npx", args: [] } } } },
    });
    const parsed = parseCliMcpConfig("claude-user", text, { ...OFF, projectPath: "/work/p" });
    expect(parsed.entries.map((e) => [e.source, e.name, e.transport])).toEqual([
      ["claude-user", "remote", "http"], ["claude-user", "sse1", "sse"], ["claude-user", "stdio1", "stdio"], ["claude-project", "scoped", "stdio"],
    ]);
    expect(parsed.entries[0]).toMatchObject({ headerNames: ["Authorization"], policyStatus: "allowed" });
    expect(parsed.entries[2]).toMatchObject({ envVarNames: ["API_KEY"], policyStatus: "requires_stdio_opt_in" });
    expect(JSON.stringify(parsed)).not.toContain(SECRET);
    const proj = parseCliMcpConfig("claude-project", text, OFF);
    expect(proj.entries).toHaveLength(3);
    expect(proj.entries[0]!.source).toBe("mcp-json");
  });

  it("codex TOML with nested env / http_headers tables, comments and inline tables", () => {
    const toml = `# codex\nmodel = "o3"\n[mcp_servers.docs]\nurl = "https://docs.example.com/mcp" # trailing\nbearer_token_env_var = "DOCS_TOKEN"\n[mcp_servers.docs.http_headers]\n"X-Api-Key" = "${SECRET}"\n[mcp_servers.fs]\ncommand = "npx"\nargs = ["-y",\n  "fs", ]\nenv_vars = ["HOME"]\n[mcp_servers.fs.env]\nEXTRA = "x"\n`;
    const parsed = parseCliMcpConfig("codex", toml, ON);
    expect(parsed.malformed).toBe(false);
    expect(parsed.entries.find((e) => e.name === "docs")!.headerNames).toEqual(["Authorization", "X-Api-Key"]);
    expect(parsed.entries.find((e) => e.name === "fs")).toMatchObject({ envVarNames: ["EXTRA", "HOME"], policyStatus: "allowed", args: ["-y", "fs"] });
    expect(JSON.stringify(parsed)).not.toContain(SECRET);
    expect(parseToml('a = { b = "x", c = [1, 2.5, true] } # c\n[[t]]\nn = 1\n[[t]]\nn = 2')).toEqual({ a: { b: "x", c: [1, 2.5, true] }, t: [{ n: 1 }, { n: 2 }] });
    expect(() => parseToml("a = 1\na = 2")).toThrow();
  });

  it("gemini httpUrl / url(sse) / command", () => {
    const text = JSON.stringify({ mcpServers: {
      a: { httpUrl: "https://a.example.com/mcp", headers: { Authorization: SECRET } },
      b: { url: "https://b.example.com/sse" }, c: { command: "npx", env: { K: SECRET } },
    } });
    const parsed = parseCliMcpConfig("gemini", text, ON);
    expect(parsed.entries.map((e) => e.transport)).toEqual(["http", "sse", "stdio"]);
    expect(JSON.stringify(parsed)).not.toContain(SECRET);
  });

  it("opencode JSONC: comments, trailing commas, https:// preserved, toggle-only entries skipped", () => {
    const text = `{\n  // servers\n  "mcp": {\n    "r": { "type": "remote", "url": "https://o.example.com/mcp", /* c */ "headers": { "Authorization": "${SECRET}", }, },\n    "l": { "type": "local", "command": ["npx", "-y", "x"], "environment": { "K": "${SECRET}" } },\n    "off": { "enabled": false },\n  },\n}`;
    const parsed = parseCliMcpConfig("opencode", text, ON);
    expect(parsed.entries.map((e) => e.name)).toEqual(["r", "l"]);
    expect(parsed.entries[0]).toMatchObject({ url: "https://o.example.com/mcp", headerNames: ["Authorization"] });
    expect(parsed.entries[1]).toMatchObject({ command: "npx", args: ["-y", "x"], envVarNames: ["K"] });
    expect(JSON.stringify(parsed)).not.toContain(SECRET);
    expect(stripJsonc('{"u": "https://x.y/*not*/", /* a */ "a": [1,2,],}')).toContain("https://x.y/*not*/");
  });

  it("malformed input never throws; blocked verdicts are annotated", () => {
    for (const src of ["claude-user", "claude-project", "codex", "gemini", "opencode"] as const) {
      expect(parseCliMcpConfig(src, "{{{ not valid", OFF)).toEqual({ entries: [], malformed: true });
    }
    expect(() => parseToml('a = "unterminated')).toThrow();
    const text = JSON.stringify({ mcpServers: {
      meta: { type: "http", url: "http://169.254.169.254/latest" }, cred: { type: "http", url: "https://x.example.com/?api_key=abc" },
      helper: { type: "http", url: "https://h.example.com/", headersHelper: "get-token.sh" }, bad: { type: "http" },
      shell: { command: "sh;rm -rf /" }, arg: { command: "npx", args: ["--api-key=abc123"] },
    } });
    const byName = Object.fromEntries(parseCliMcpConfig("claude-project", text, ON).entries.map((e) => [e.name, e]));
    expect(byName.meta).toMatchObject({ policyStatus: "blocked", policyReason: "https_required" });
    expect(byName.cred).toMatchObject({ policyStatus: "blocked", url: null });
    expect(byName.helper).toMatchObject({ policyStatus: "blocked", hasHeadersHelper: true });
    expect(byName.bad).toMatchObject({ malformed: true, policyStatus: "blocked" });
    expect(byName.shell!.policyStatus).toBe("blocked");
    expect(byName.arg).toMatchObject({ policyStatus: "blocked", args: [] });
  });
});

describe("SSRF egress policy (fail closed)", () => {
  it.each([
    "http://10.0.0.1/", "https://10.0.0.1/", "https://192.168.1.1/", "https://172.16.0.1/", "http://169.254.169.254/latest/meta-data",
    "https://169.254.169.254/", "http://127.0.0.1:8080", "https://127.0.0.1/", "https://localhost/", "http://[::1]/", "https://[::1]/",
    "https://[fe80::1]/", "https://[fc00::1]/", "https://[::ffff:169.254.169.254]/", "https://[::ffff:10.0.0.1]/", "https://100.64.0.1/",
    "https://0.0.0.0/", "https://[::]/", "https://224.0.0.1/", "https://svc.internal/", "https://printer.local/", "https://a.localhost/",
    "file:///etc/passwd", "unix:///tmp/s", "data:text/plain,hi", "ftp://x.example.com/", "javascript:alert(1)", "https://user:pass@example.com/",
    "http://example.com/mcp", "not a url",
  ])("rejects %s", (url) => {
    expect(() => assertSafeMcpEgressSyntax(url, OFF)).toThrow();
  });

  it("blocks NAT64 (64:ff9b::/96) and 6to4 relay (192.88.99.0/24) targets", () => {
    for (const url of ["https://[64:ff9b::a9fe:a9fe]/", "https://192.88.99.1/"]) {
      expect(() => assertSafeMcpEgressSyntax(url, OFF)).toThrow(/blocked_ip|blocked/u);
    }
  });

  it("allows public https; loopback http only on explicit opt-in", () => {
    expect(assertSafeMcpEgressSyntax("https://mcp.example.com/x?y=1", OFF).hostname).toBe("mcp.example.com");
    expect(() => assertSafeMcpEgressSyntax("http://127.0.0.1:8080/mcp", OFF)).toThrow(/loopback/u);
    expect(() => assertSafeMcpEgressSyntax("https://localhost/", { ...OFF, allowLoopbackHttp: true })).toThrow();
    expect(assertSafeMcpEgressSyntax("http://127.0.0.1:8080/mcp", { allowLoopbackHttp: true }).port).toBe("8080");
    expect(assertSafeMcpEgressSyntax("http://localhost/mcp", { env: { PAPERWORK_MCP_GATEWAY_ALLOW_LOOPBACK_HTTP: "1" } }).hostname).toBe("localhost");
    expect(() => assertSafeMcpEgressSyntax("http://10.0.0.1/", { allowLoopbackHttp: true })).toThrow();
  });

  it("connect-time DNS re-check rejects rebinding to private addresses", async () => {
    const rebind = async () => [{ address: "93.184.216.34", family: 4 }, { address: "10.0.0.5", family: 4 }];
    await expect(assertSafeMcpEgressTarget("https://rebind.example.com/", { ...OFF, resolver: rebind })).rejects.toThrow(/blocked/u);
    await expect(assertSafeMcpEgressTarget("https://x.example.com/", { ...OFF, resolver: async () => [] })).rejects.toThrow();
    await expect(assertSafeMcpEgressTarget("https://x.example.com/", { ...OFF, resolver: async () => { throw new Error("nx"); } })).rejects.toThrow();
    const ok = await assertSafeMcpEgressTarget("https://ok.example.com/", { ...OFF, resolver: async () => [{ address: "93.184.216.34", family: 4 }] });
    expect(ok).toMatchObject({ pinnedAddresses: ["93.184.216.34"], redirect: "error" });
  });
});

describe("stdio policy", () => {
  it("is disabled by default and requires an explicit allowlist", () => {
    expect(() => assertSafeMcpStdioCommand("npx", { env: { PAPERWORK_MCP_GATEWAY_STDIO_ENABLED: "0" } })).toThrow(/stdio_disabled_by_policy/u);
    expect(() => assertSafeMcpStdioCommand("npx", { env: {} })).toThrow(/stdio_disabled_by_policy/u);
    expect(() => assertSafeMcpStdioCommand("bash", ON)).toThrow(/not_allowlisted/u);
    expect(() => assertSafeMcpStdioCommand("/usr/bin/npx", ON)).toThrow(/not_allowlisted/u);
    for (const bad of ["npx;id", "npx|cat", "npx&&id", "$(id)", "`id`", "a>b", "../npx", "/opt/bin/../tool", "npx\nid", ""]) {
      expect(() => assertSafeMcpStdioCommand(bad, ON)).toThrow();
    }
    for (const bad of ["npx (id)", "npx id", "np(x", "npx)", "np*", "npx?", "npx!", "npx\tid"]) {
      expect(() => assertSafeMcpStdioCommand(bad, ON)).toThrow(/stdio_command_rejected/u);
    }
    expect(assertSafeMcpStdioCommand("npx", ON)).toEqual({ command: "npx", shell: false });
    expect(assertSafeMcpStdioCommand("/opt/bin/tool", ON).shell).toBe(false);
  });

  it("sanitizeStdioEnv strips host secrets, keeps baseline + bound secrets", () => {
    const env = sanitizeStdioEnv(
      { PATH: "/bin", HOME: "/h", LANG: "C", TMPDIR: "/t", DATABASE_URL: "pg://x", BETTER_AUTH_SECRET: "s", OPENAI_API_KEY: "k", AWS_SECRET_ACCESS_KEY: "a", PAPERWORK_SECRETS_MASTER_KEY: "m", GITHUB_TOKEN: "g", RANDOM: "r" },
      { MY_API_KEY: "bound" },
    );
    expect(env).toEqual({ PATH: "/bin", HOME: "/h", LANG: "C", TMPDIR: "/t", MY_API_KEY: "bound" });
  });
});

describe("names + param-headers", () => {
  it("collision-free <slug>__<tool> qualification with reverse lookup", () => {
    expect(normalizeSlug("My Server!")).toBe("my_server");
    expect(normalizeSlug("1abc")).toBe("c_1abc");
    expect(normalizeSlug("***")).toBe("mcp");
    expect(isValidSlug("a__b")).toBe(false);
    expect(uniqueSlug("Docs", new Set(["docs", "docs_2"]))).toBe("docs_3");
    expect(exposedName("gh", "search")).toBe("gh__search");
    const long = "x".repeat(100);
    expect(exposedName("gh", long).length).toBeLessThanOrEqual(64);
    const a = namesOf("gh");
    a.register(["a.b", "a_b", "a b", long, `${long}y`]);
    const exposed = ["a.b", "a_b", "a b", long, `${long}y`].map((t) => a.name(t));
    expect(new Set(exposed).size).toBe(5);
    expect(exposed.map((e) => a.resolve(e))).toEqual(["a.b", "a_b", "a b", long, `${long}y`]);
    expect(a.resolve("gh__nope")).toBeUndefined();
  });

  it("param-headers: mismatch detection, secret resolution, and redaction", async () => {
    const schema = { type: "object", properties: { region: { type: "string", "x-mcp-header": "Region" } } };
    expect(paramHeaderMismatch(schema, { region: "eu" }, new Headers())?.cell).toBe("param-header-missing");
    expect(paramHeaderMismatch(schema, { region: "eu" }, new Headers({ "Mcp-Param-Region": "us" }))?.cell).toBe("param-header-mismatch");
    expect(paramHeaderMismatch(schema, { region: "eu" }, new Headers({ "Mcp-Param-Region": "=?base64?ZXU=?=" }))).toBeNull();
    expect(decodeParamHeader("=?base64?!!?=")).toBeUndefined();
    const resolved = await resolveHeaderRefs({ Authorization: "id-1" }, async () => `Bearer ${SECRET}`);
    expect(resolved.Authorization).toContain(SECRET);
    await expect(resolveHeaderRefs({ Host: "id" }, async () => "x")).rejects.toThrow();
    await expect(resolveHeaderRefs({ "X-A": "id" }, async () => "a\r\nX-Evil: 1")).rejects.toThrow();
    expect(JSON.stringify(redactHeaders(resolved))).not.toContain(SECRET);
    expect(redactSecretValues(`failed with ${SECRET}!`, [SECRET])).toBe("failed with [redacted]!");
  });
});

describe("token hashing (pure)", () => {
  it("hashes to deterministic sha256 hex", () => {
    expect(hashGatewayToken("pw_mcp_x")).toMatch(/^[0-9a-f]{64}$/u);
    expect(hashGatewayToken("pw_mcp_x")).toBe(hashGatewayToken("pw_mcp_x"));
    expect(hashGatewayToken("pw_mcp_x")).not.toBe(hashGatewayToken("pw_mcp_y"));
  });
});

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;

describeDb("gateway store (embedded postgres)", () => {
  let db: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const companyId = randomUUID();
  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("mcp-gateway-store-");
    db = createDb(tempDb.connectionString);
    await db.insert(companies).values({ id: companyId, name: "GW Co", issuePrefix: randomUUID(), requireBoardApprovalForNewAgents: false });
  }, 60_000);
  afterAll(async () => { await db?.$client.end({ timeout: 5 }); await tempDb?.cleanup(); });

  it("token lifecycle: hash-only persistence, expiry, revoke, rotate", async () => {
    const { token, record } = await createGatewayToken(db, companyId, { name: "ci" });
    expect(token).toMatch(/^pw_mcp_[A-Za-z0-9_-]{43}$/u);
    expect(JSON.stringify(record)).not.toContain(token);
    const listed = await listGatewayTokens(db, companyId);
    expect(listed.length).toBeGreaterThan(0);
    for (const row of listed) expect("tokenHash" in row).toBe(false);
    expect((await lookupActiveGatewayToken(db, token))?.id).toBe(record.id);
    expect(await lookupActiveGatewayToken(db, `${token}x`)).toBeNull();
    expect(await lookupActiveGatewayToken(db, "no-prefix")).toBeNull();
    const rotated = await rotateGatewayToken(db, companyId, record.id);
    expect(await lookupActiveGatewayToken(db, token)).toBeNull();
    expect((await lookupActiveGatewayToken(db, rotated!.token))?.name).toBe("ci");
    expect(await revokeGatewayToken(db, companyId, rotated!.record.id)).toBe(true);
    expect(await lookupActiveGatewayToken(db, rotated!.token)).toBeNull();
    const expired = await createGatewayToken(db, companyId, { name: "old", expiresAt: new Date(Date.now() - 1000) });
    expect(await lookupActiveGatewayToken(db, expired.token)).toBeNull();
  });

  it("connection store enforces egress/stdio policy, secret refs only, soft delete frees the slug", async () => {
    const base = { slug: "docs", displayName: "Docs", transport: "http" as const };
    await expect(createGatewayConnection(db, companyId, { ...base, endpointUrl: "http://10.0.0.1/" }, OFF)).rejects.toThrow();
    await expect(createGatewayConnection(db, companyId, { ...base, slug: "a__b", endpointUrl: "https://x.example.com/" }, OFF)).rejects.toThrow(/slug/u);
    await expect(createGatewayConnection(db, companyId, { ...base, endpointUrl: "https://x.example.com/", headerSecretRefs: { Authorization: SECRET } }, OFF)).rejects.toThrow(/secret_ref/u);
    await expect(createGatewayConnection(db, companyId, { ...base, transport: "stdio", command: "npx" }, OFF)).rejects.toThrow(/stdio_disabled/u);
    const ref = randomUUID();
    const row = await createGatewayConnection(db, companyId, { ...base, endpointUrl: "https://x.example.com/", headerSecretRefs: { Authorization: ref } }, OFF);
    expect(row.headerSecretRefsJson).toEqual({ Authorization: ref });
    await expect(createGatewayConnection(db, companyId, { ...base, endpointUrl: "https://y.example.com/" }, OFF)).rejects.toThrow();
    expect(await softDeleteGatewayConnection(db, companyId, row.id)).toBe(true);
    const again = await createGatewayConnection(db, companyId, { ...base, transport: "stdio", command: "npx" }, ON);
    expect(again.command).toBe("npx");
  });
});
