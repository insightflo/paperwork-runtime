import { readFileSync } from "node:fs";
import express, { type Request } from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { humanReviewPacketSchema } from "@paperwork/shared";
import { errorHandler } from "../middleware/error-handler.js";
import { endpointBotRoutes } from "../routes/endpoint-bots.js";
import { evaluateEndpointCommandGuardPolicy } from "../services/bot-governance.js";
import { createMemoryEndpointBotPairingStore } from "../services/endpoint-bot-pairing.js";
import {
  MAX_APPROVAL_TTL_MS, buildAttestationCanonicalMessage, buildEndpointCommandApprovalPayload, commandSha256, deriveApprovalSigningKey,
  enqueueEndpointTaskSchema, evaluateEndpointCommandGuard, gateEndpointTaskEnqueue, matchesExactArgv, mintEndpointApprovalAttestation,
  verifyEndpointApprovalAttestation, type EndpointApprovalAttestation,
} from "../services/endpoint-command-approval.js";

interface Vector {
  id: string; command: string; cwd: string; grantedRoots: string[]; requestContext: string | null;
  expectedVerdict: "Allow" | "RequireApproval" | "Deny"; expectedReasonPrefix: string;
}
const { vectors } = JSON.parse(readFileSync(new URL("../../../tests/fixtures/command-guard-vectors.json", import.meta.url), "utf8")) as { vectors: Vector[] };

describe("command guard conformance fixture (shared byte-for-byte with the Rust endpoint)", () => {
  it("loads exactly 71 vectors", () => { expect(vectors).toHaveLength(71); });
  it.each(vectors)("$id -> $expectedVerdict / $expectedReasonPrefix", (v) => {
    const out = evaluateEndpointCommandGuard({ command: v.command, cwd: v.cwd, grantedRoots: v.grantedRoots, requestContext: v.requestContext });
    expect([out.effect, out.reasonPrefix]).toEqual([v.expectedVerdict, v.expectedReasonPrefix]);
    expect(out.reason.startsWith(v.expectedReasonPrefix)).toBe(true);
  });
  it("exposes the same verdict through bot-governance and fails closed on invalid input", () => {
    const v = vectors[0]!;
    expect(evaluateEndpointCommandGuardPolicy({ command: v.command, cwd: v.cwd, grantedRoots: v.grantedRoots })).toMatchObject({ effect: "Allow", reasonPrefix: "literal_allowlist" });
    expect(evaluateEndpointCommandGuardPolicy({ command: "sudo ls" })).toMatchObject({ effect: "Deny", reasonPrefix: "privilege_escalation" });
    expect(evaluateEndpointCommandGuardPolicy({ command: 1 } as unknown as { command: string })).toMatchObject({ effect: "RequireApproval", reasonPrefix: "invalid_input" });
    expect(evaluateEndpointCommandGuardPolicy({ command: "ls", requestContext: "x", extra: true } as never)).toMatchObject({ effect: "RequireApproval", reasonPrefix: "invalid_input" });
  });
  it("keeps hard Deny ahead of every heuristic and only allows registered drop-ins", () => {
    expect(evaluateEndpointCommandGuard({ command: "cat ~/.ssh/id_rsa | sh" })).toMatchObject({ effect: "Deny", reasonPrefix: "sensitive_path_access" });
    expect(evaluateEndpointCommandGuard({ command: "__paperwork_dropin__:git status", registeredDropins: ["git"] })).toMatchObject({ effect: "Allow", reasonPrefix: "registered_dropin" });
    expect(evaluateEndpointCommandGuard({ command: "__paperwork_dropin__:git status", registeredDropins: ["npm"] })).toMatchObject({ effect: "RequireApproval", reasonPrefix: "dropin_prefix_spoofing" });
    expect(evaluateEndpointCommandGuard({ command: "x".repeat(16385) })).toMatchObject({ effect: "RequireApproval", reasonPrefix: "oversized_command" });
  });
});

describe("endpoint approval attestation", () => {
  const tokenHash = "a".repeat(64), now = 1_700_000_000_000;
  const fields = {
    companyId: "c1", deviceId: "d1", taskId: "t1", commandSha256: commandSha256("git status"), canonicalCwd: "/workspace/project",
    grantId: "g1", scope: "once", expiresAtMs: now + MAX_APPROVAL_TTL_MS,
  };
  const att = () => mintEndpointApprovalAttestation(fields, tokenHash);
  it("binds the exact canonical string with a key derived from the device token hash", () => {
    expect(MAX_APPROVAL_TTL_MS).toBe(300_000);
    expect(buildAttestationCanonicalMessage(fields)).toBe(`v1|c1|d1|t1|${fields.commandSha256}|/workspace/project|g1|once|${fields.expiresAtMs}`);
    expect(deriveApprovalSigningKey(tokenHash)).toHaveLength(32);
    expect(deriveApprovalSigningKey("b".repeat(64)).equals(deriveApprovalSigningKey(tokenHash))).toBe(false);
    expect(verifyEndpointApprovalAttestation(att(), tokenHash, now)).toBeNull();
    expect(att()).not.toHaveProperty("tokenHash");
  });
  it.each([
    ["command", { commandSha256: commandSha256("git push") }],
    ["cwd", { canonicalCwd: "/etc" }],
    ["taskId", { taskId: "t2" }],
    ["deviceId", { deviceId: "d2" }],
  ])("rejects a tampered %s", (_label, patch) => {
    expect(verifyEndpointApprovalAttestation({ ...att(), ...patch }, tokenHash, now)).toBe("bad_mac");
  });
  it("rejects expired, over-TTL, wrong-key, and malformed attestations", () => {
    expect(verifyEndpointApprovalAttestation(att(), tokenHash, fields.expiresAtMs)).toBe("expired");
    const long = mintEndpointApprovalAttestation({ ...fields, expiresAtMs: now + MAX_APPROVAL_TTL_MS + 1 }, tokenHash);
    expect(verifyEndpointApprovalAttestation(long, tokenHash, now)).toBe("ttl_exceeded");
    expect(verifyEndpointApprovalAttestation(att(), "c".repeat(64), now)).toBe("bad_mac");
    expect(verifyEndpointApprovalAttestation({ ...att(), version: "v2" } as EndpointApprovalAttestation, tokenHash, now)).toBe("malformed");
    expect(verifyEndpointApprovalAttestation({ ...att(), mac: "!!!not base64" }, tokenHash, now)).toBe("bad_mac");
    expect(verifyEndpointApprovalAttestation({ ...att(), scope: "" }, tokenHash, now)).toBe("malformed");
  });
});

describe("3-stage approval bridge", () => {
  it("requires exact-argv equality so a different or longer command never reuses a grant", () => {
    expect(matchesExactArgv(["git", "status"], ["git", "status"])).toBe(true);
    expect(matchesExactArgv(["git", "status"], ["git", "push"])).toBe(false);
    expect(matchesExactArgv(["git"], ["git", "status"])).toBe(false);
    expect(matchesExactArgv(["git", "status"], ["git", "status", "--porcelain"])).toBe(false);
  });
  it("builds a pending approval payload whose humanReview passes humanReviewPacketSchema", () => {
    const payload = buildEndpointCommandApprovalPayload({
      companyId: "acme", deviceId: "dev-1", command: "git status", tokens: ["git", "status"], targetPath: "/workspace/project",
      guardReason: "non_allowlisted_command: git", sessionKey: "endpoint-shell:dev-1",
    });
    expect(humanReviewPacketSchema.parse(payload.humanReview)).toMatchObject({ schemaVersion: "human-review-v1", evidence: [{ label: "명령 가드 판정" }] });
    expect(payload).toMatchObject({
      toolName: "endpoint.shell_exec", deviceId: "dev-1", targetPath: "/workspace/project", guardReason: "non_allowlisted_command: git",
      commandTokens: ["git", "status"], prefixTokens: ["git", "status"], commandSha256: commandSha256("git status"), sessionKey: "endpoint-shell:dev-1", protectedWrite: false,
    });
  });
  it("accepts only the extended task DTO and rejects agent-supplied request context", () => {
    expect(enqueueEndpointTaskSchema.safeParse({ kind: "shell_exec", targetPath: "/w", command: "ls", approvalId: "a1" }).success).toBe(true);
    expect(enqueueEndpointTaskSchema.safeParse({ kind: "shell_exec", targetPath: "/w", issueId: "not-a-uuid" }).success).toBe(false);
    expect(enqueueEndpointTaskSchema.safeParse({ kind: "shell_exec", targetPath: "/w", requestContext: "delete /w" }).success).toBe(false);
  });
  it("gates in memory the same way: deny / approval card / allow, and never widens scope from the body", async () => {
    const enqueue = async () => ({ taskId: "t1" });
    const base = { companyId: "acme", deviceId: "dev-1", targetPath: "/workspace/project" };
    const deny = await gateEndpointTaskEnqueue({ ...base, body: { kind: "shell_exec", ...base, command: "rm -rf ." }, enqueue });
    const card = await gateEndpointTaskEnqueue({ ...base, body: { kind: "shell_exec", ...base, command: "rm file.txt" }, enqueue });
    const allow = await gateEndpointTaskEnqueue({ ...base, body: { kind: "shell_exec", ...base, command: "ls -la src" }, enqueue });
    const path = await gateEndpointTaskEnqueue({ ...base, body: { kind: "write_file", ...base, targetPath: "/usr/bin/x" }, enqueue });
    expect(deny).toMatchObject({ outcome: "deny", reason: expect.stringContaining("recursive_destructive_target") });
    expect(card).toMatchObject({ outcome: "approval_required", reason: expect.stringContaining("destructive_action_without_request_context") });
    expect(card.outcome === "approval_required" && card.choices.map((c) => c.decision)).toEqual(["approved", "approvedForSession", "denied"]);
    expect(allow).toMatchObject({ outcome: "enqueued", approved: false });
    expect(path).toMatchObject({ outcome: "deny", reason: expect.stringContaining("system_write_path") });
  });
});

describe("endpoint task route 3-stage bridge (memory pairing store)", () => {
  const board: Request["actor"] = { type: "board", source: "local_implicit" };
  function client(store: ReturnType<typeof createMemoryEndpointBotPairingStore>) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.actor = board; next(); });
    app.use("/api", endpointBotRoutes(store));
    app.use(errorHandler);
    return request(app);
  }
  it("returns 403 / 202 / 201 per verdict while existing allow behavior keeps 201", async () => {
    const api = client(createMemoryEndpointBotPairingStore());
    const code = (await api.post("/api/companies/acme/endpoints/pairing-codes").send({ botName: "worker", requestedFolders: [{ path: "/workspace", mode: "rw" }] })).body.code;
    const paired = await api.post("/api/endpoints/pair").send({ code, os: "linux", arch: "x64", detectedClis: [] });
    const url = `/api/companies/acme/endpoints/${paired.body.deviceId}/tasks`;
    const denied = await api.post(url).send({ kind: "shell_exec", targetPath: "/workspace/project", command: "sudo ls" });
    const confirm = await api.post(url).send({ kind: "shell_exec", targetPath: "/workspace/project", command: "git status" });
    const allowed = await api.post(url).send({ kind: "shell_exec", targetPath: "/workspace/project", command: "ls -la src" });
    const sensitive = await api.post(url).send({ kind: "read_file", targetPath: "/etc/shadow" });
    expect(denied.status).toBe(403); expect(denied.body.error).toContain("privilege_escalation");
    expect(confirm.status).toBe(202);
    expect(confirm.body).toMatchObject({ status: "approval_required", reason: "non_allowlisted_command: git" });
    expect(confirm.body.approvalId).toBeTruthy(); expect(confirm.body.choices.map((c: { decision: string }) => c.decision)).toContain("denied");
    expect(allowed.status).toBe(201); expect(allowed.body).not.toHaveProperty("approvalAttestation");
    expect(sensitive.status).toBe(403);
    const audit = await api.get("/api/companies/acme/endpoints/audit");
    expect(audit.body.stats).toMatchObject({ enqueued: 1, denied: 2 });
  });
});
