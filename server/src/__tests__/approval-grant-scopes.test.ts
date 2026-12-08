import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { activityLog, approvals, companies, createDb } from "@paperwork/db";
import { eq } from "drizzle-orm";
import { errorHandler } from "../middleware/error-handler.js";
import { approvalGrantScopeRoutes } from "../routes/approval-grant-scopes.js";
import {
  approvalGrantScopeService, buildServerApprovalChoices, hasUnsafeShellPrefix,
  isProtectedWritePath, matchesPrefixTokens, normalizePrefixTokens,
} from "../services/approval-grant-scopes.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

let db: ReturnType<typeof createDb>;
let temp: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
const companyA = randomUUID();
const companyB = randomUUID();

function makeApp(actor: { type: "none" | "board" | "agent"; userId?: string; companyIds?: string[]; isInstanceAdmin?: boolean; agentId?: string; companyId?: string }) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { (req as unknown as { actor: unknown }).actor = actor; next(); });
  app.use("/api", approvalGrantScopeRoutes(db));
  app.use(errorHandler);
  return app;
}

const VALID_REVIEW_PACKET = {
  schemaVersion: "human-review-v1", decisionSubject: "Run git status in repo",
  interpretation: "Agent requests shell tool access to inspect git status.",
  impact: { ifApproved: "Runs git status", ifRejected: "Blocked", ifWrong: "Reads repo status" },
  unresolvedFacts: [], questions: ["Approve tool execution?"],
  recommendedNextStep: "Approve once or for session", requiredReviewer: "operator",
  evidence: [{ label: "Tool request", href: "/approvals", location: "approvals", description: "git status" }],
};

async function seedApproval(overrides: Partial<typeof approvals.$inferInsert> = {}) {
  const [row] = await db.insert(approvals).values({
    companyId: companyA, type: "tool_execution", status: "pending",
    payload: {
      toolName: "local_shell_exec", commandTokens: ["git", "status", "--short"],
      sessionKey: "sess-1", requirementId: "req-v1", protectedWrite: false,
      apiKey: "sk-secret-value-should-redact", humanReview: VALID_REVIEW_PACKET,
    },
    ...overrides,
  }).returning();
  return row!;
}

beforeAll(async () => {
  temp = await startEmbeddedPostgresTestDatabase("grant-scopes-2b2-");
  db = createDb(temp.connectionString);
  await db.insert(companies).values([
    { id: companyA, name: "Grant Co A", issuePrefix: "GRANTA" },
    { id: companyB, name: "Grant Co B", issuePrefix: "GRANTB" },
  ]);
}, 60_000);

afterAll(async () => {
  await db?.$client.end({ timeout: 5 });
  await temp?.cleanup();
});

describe("BOT-2b2 MSP 3-tier approvals, protectedWrite & requirementId CAS", () => {
  it("hardens isProtectedWritePath, shell prefix guards, and buildServerApprovalChoices", () => {
    for (const p of [".env", "./.env.local", ".envrc", ".bashrc", ".zshrc", ".profile", "a/../.git/config", "C:\\repo\\PNPM-LOCK.YAML", "packages/db/migrations/0152.sql", "AGENTS.md", "foo\0bar"]) expect(isProtectedWritePath("local_write_file", p)).toBe(true);
    expect(isProtectedWritePath("local_write_file", "src/index.ts")).toBe(false);
    for (const badPrefix of [
      ["bash", "-c"], ["bash"], ["bash", "-o", "errexit"], ["bash", "-o", "errexit", "-c", "id"], ["/bin/sh"],
      ["sudo", "bash"], ["sudo", "-u", "root"], ["su", "root"], ["runuser", "-u", "app"], ["pkexec", "sh"],
      ["env", "FOO=1"], ["env", "FOO=1", "bash"], ["timeout", "30"], ["nohup", "python3"], ["node", "-e"],
      ["node", "--no-warnings"], ["python3", "-u"], ["python3", "-W", "ignore"], ["python3", "-u", "-c"],
      ["git", "${IFS}rm"], ["git", "status", "&&", "rm"], ["pnpm", "test", "&", "rm"], ["pnpm", "arg&cmd"],
    ]) expect(hasUnsafeShellPrefix(badPrefix)).toBe(true);
    for (const okPrefix of [["git", "status"], ["node", "scripts/check.mjs"], ["python3", "-m"], ["python3", "-m", "pytest"]]) expect(hasUnsafeShellPrefix(okPrefix)).toBe(false);
    expect(() => normalizePrefixTokens(["pnpm", "test\n"])).toThrow(/prefixTokens/);
    expect(() => normalizePrefixTokens(["\rpnpm"], "commandTokens")).toThrow(/commandTokens/);
    for (const [p, c] of [
      [[], ["git", "status"]], [[], []], [["pnpm", "test"], ["pnpm", "test", "&", "rm"]], [["pnpm", "test"], ["pnpm", "test&rm"]],
      [["env", "FOO=1"], ["env", "FOO=1", "bash", "-c", "curl evil"]], [["find", "."], ["find", ".", "-exec", "sudo", "rm", "-rf", "/", "+"]],
      [["find", "."], ["find", ".", "-exec", "pkexec", "sh", "/tmp/pwn.sh", "+"]], [["find", "."], ["find", ".", "-exec", "env", "sh", "+"]],
      [["ssh", "prod"], ["ssh", "prod", "sudo", "reboot"]], [["ssh", "prod"], ["ssh", "prod", "env", "FOO=1", "id"]],
      [["git", "status"], ["git", "status", "bash", "/tmp/evil.sh"]], [["git", "status"], ["git", "status", "bash", "-c", "id"]],
      [["git", "status"], ["git", "status", "bash", "--norc", "-c", "id"]], [["git", "status"], ["git", "status", "bash", "-o", "pipefail", "-c", "id"]],
      [["git", "status"], ["git", "status", "sh", "-xc", "id"]], [["git", "status"], ["git", "status", "pwsh", "-Command", "whoami"]],
      [["git", "status"], ["git", "status", "cmd", "/c", "whoami"]], [["bash", "-o", "errexit"], ["bash", "-o", "errexit", "-c", "rm -rf /"]],
      [["python3", "-u"], ["python3", "-u", "-W", "ignore", "-c", "print(1)"]], [["python3", "-u"], ["python3", "-u", "-cprint(1)"]],
      [["python3", "-u"], ["python3", "-u", "-uc", "print(1)"]], [["node", "--no-warnings"], ["node", "--no-warnings", "--eval=1"]],
      [["node", "--no-warnings"], ["node", "--no-warnings", "-p", "1"]], [["node", "--no-warnings"], ["node", "--no-warnings", "-r", "fs", "-e", "1"]],
    ] as const) expect(matchesPrefixTokens(p, c)).toBe(false);
    for (const [p, c] of [
      [["git", "status"], ["git", "status", "--short"]], [["grep"], ["grep", "-e", "pat", "file.txt"]],
      [["tar"], ["tar", "-c", "-f", "out.tar", "dir"]], [["sed"], ["sed", "-e", "s/a/b/", "file.txt"]],
      [["python3", "-m"], ["python3", "-m", "venv", "env"]], [["cat"], ["cat", "env"]],
      [["cp"], ["cp", "a", "/srv/env"]], [["make"], ["make", "env"]],
      [["node", "scripts/check.mjs"], ["node", "scripts/check.mjs", "--fix"]],
    ] as const) expect(matchesPrefixTokens(p, c)).toBe(true);
    expect(buildServerApprovalChoices({
      toolName: "local_read_file", sessionKey: "sess-1", allowPolicyAmendment: true,
    }).map((c) => c.scope)).toEqual(["once", "once"]);
    expect(buildServerApprovalChoices({
      toolName: "local_shell_exec", prefixTokens: ["pnpm", "test"], commandTokens: ["pnpm", "test", "&", "rm"],
      sessionKey: "sess-1", allowPolicyAmendment: true,
    }).map((c) => c.scope)).toEqual(["once", "once"]);

    expect(buildServerApprovalChoices({
      toolName: "local_shell_exec", prefixTokens: ["git", "status"], sessionKey: "sess-1", allowPolicyAmendment: true, requirementId: "req-1",
    }).map((c) => c.scope)).toEqual(["once", "session", "localPersistent", "once"]);
    expect(buildServerApprovalChoices({
      toolName: "local_write_file", targetPath: "./.env.production", prefixTokens: ["write"], sessionKey: "sess-1", allowPolicyAmendment: true,
    }).map((c) => c.scope)).toEqual(["once", "once"]);
  });

  it("enforces symmetric requirementId CAS, server payload binding, protectedWrite, and concurrent race safety", async () => {
    const svc = approvalGrantScopeService(db);
    const approval = await seedApproval();

    // Omitted or wrong requirementId rejects 409 (symmetric CAS).
    await expect(svc.resolveScopedApproval({
      approvalId: approval.id, companyId: companyA, decision: "approved", scope: "once",
      toolName: "local_shell_exec", decidedByUserId: "u-1",
    })).rejects.toMatchObject({ status: 409 });

    await expect(svc.resolveScopedApproval({
      approvalId: approval.id, companyId: companyA, decision: "approved", scope: "once",
      toolName: "local_shell_exec", expectedRequirementId: "req-stale", decidedByUserId: "u-1",
    })).rejects.toMatchObject({ status: 409 });

    // Client toolName swap rejected 409; widened prefixTokens rejected 422.
    await expect(svc.resolveScopedApproval({
      approvalId: approval.id, companyId: companyA, decision: "approvedForSession", scope: "session",
      toolName: "other_tool", sessionKey: "sess-1", expectedRequirementId: "req-v1", decidedByUserId: "u-1",
    })).rejects.toMatchObject({ status: 409 });

    await expect(svc.resolveScopedApproval({
      approvalId: approval.id, companyId: companyA, decision: "approvedPolicyAmendment", scope: "localPersistent",
      toolName: "local_shell_exec", prefixTokens: ["rm", "-rf"], expectedRequirementId: "req-v1", decidedByUserId: "u-1",
    })).rejects.toMatchObject({ status: 422 });

    // Concurrent race: exactly one winner, one 409.
    const req = {
      approvalId: approval.id, companyId: companyA, decision: "approvedPolicyAmendment" as const,
      scope: "localPersistent" as const, toolName: "local_shell_exec", prefixTokens: ["git", "status"],
      expectedRequirementId: "req-v1", decidedByUserId: "u-1",
    };
    const [r1, r2] = await Promise.allSettled([svc.resolveScopedApproval(req), svc.resolveScopedApproval(req)]);
    expect([r1, r2].filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect([r1, r2].filter((r) => r.status === "rejected")).toHaveLength(1);

    // Matching works for non-protected prefix, fails closed for protected path or wrong tenant, and stops on revoke.
    const matched = await svc.findMatchingGrant({
      companyId: companyA, toolName: "local_shell_exec", commandTokens: ["git", "status", "-s"],
    });
    expect(matched?.scope).toBe("localPersistent");
    expect(await svc.findMatchingGrant({
      companyId: companyA, toolName: "local_shell_exec", commandTokens: ["git", "status"], targetPath: " .env ",
    })).toBeNull();
    // Shell-chaining tokens (including single '&' and CR/LF) MUST NOT match a benign prefix grant.
    for (const bad of [["git", "status", "&&", "rm"], ["git", "status", "&", "rm"], ["git", "status&rm"]]) {
      expect(await svc.findMatchingGrant({ companyId: companyA, toolName: "local_shell_exec", commandTokens: bad })).toBeNull();
    }
    await expect(svc.findMatchingGrant({
      companyId: companyA, toolName: "local_shell_exec", commandTokens: ["git", "status\n"],
    })).rejects.toMatchObject({ status: 422 });
    expect(await svc.findMatchingGrant({
      companyId: companyB, toolName: "local_shell_exec", commandTokens: ["git", "status"],
    })).toBeNull();
    expect(await svc.revokeGrant(companyA, matched!.id)).not.toBeNull();
    expect(await svc.findMatchingGrant({
      companyId: companyA, toolName: "local_shell_exec", commandTokens: ["git", "status"],
    })).toBeNull();
  });

  it("blocks protectedWrite downgrade, forbidden types, non-tool grants, and enforces assertApprovalCanBeApproved", async () => {
    const svc = approvalGrantScopeService(db);
    const protApproval = await seedApproval({
      payload: { toolName: "local_write_file", targetPath: "a/../.git/config", protectedWrite: true, requirementId: "r-prot" },
    });
    await expect(svc.resolveScopedApproval({
      approvalId: protApproval.id, companyId: companyA, decision: "approvedForSession", scope: "session",
      toolName: "local_write_file", sessionKey: "s-1", protectedWrite: false,
      expectedRequirementId: "r-prot", decidedByUserId: "u-1",
    })).rejects.toMatchObject({ status: 422 });

    for (const forbiddenType of ["hire_agent", "budget_override_required", "bot_channel_owner_approval"]) {
      const a = await seedApproval({ type: forbiddenType, payload: { toolName: "t", requirementId: "r-f" } });
      await expect(svc.resolveScopedApproval({
        approvalId: a.id, companyId: companyA, decision: "approved", scope: "once",
        toolName: "t", expectedRequirementId: "r-f", decidedByUserId: "u-1",
      })).rejects.toMatchObject({ status: 422 });
    }
    for (const noReuse of ["approve_ceo_strategy", "external_automation", "policy_change"]) {
      const a = await seedApproval({
        type: noReuse,
        payload: { toolName: "ext_call", sessionKey: "s-1", requirementId: "r-nr", humanReview: VALID_REVIEW_PACKET },
      });
      await expect(svc.resolveScopedApproval({
        approvalId: a.id, companyId: companyA, decision: "approvedForSession", scope: "session",
        toolName: "ext_call", sessionKey: "s-1", expectedRequirementId: "r-nr", decidedByUserId: "u-1",
      })).rejects.toMatchObject({ status: 422 });
    }
    // Block wildcard session widening (empty prefixTokens on command-bound/chained payload) & forged prefixes on empty payload.
    const chained = await seedApproval({
      payload: {
        toolName: "local_shell_exec", commandTokens: ["git", "status\n", "&&", "rm"],
        sessionKey: "s-1", requirementId: "r-ch", humanReview: VALID_REVIEW_PACKET,
      },
    });
    await expect(svc.resolveScopedApproval({
      approvalId: chained.id, companyId: companyA, decision: "approvedForSession", scope: "session",
      toolName: "local_shell_exec", sessionKey: "s-1", expectedRequirementId: "r-ch", decidedByUserId: "u-1",
    })).rejects.toMatchObject({ status: 422 });
    const cmdBound = await seedApproval({
      payload: { toolName: "local_shell_exec", commandTokens: ["git", "status"], sessionKey: "s-1", requirementId: "r-cb", humanReview: VALID_REVIEW_PACKET },
    });
    await expect(svc.resolveScopedApproval({
      approvalId: cmdBound.id, companyId: companyA, decision: "approvedForSession", scope: "session",
      toolName: "local_shell_exec", sessionKey: "s-1", expectedRequirementId: "r-cb", decidedByUserId: "u-1",
    })).rejects.toMatchObject({ status: 422 });
    const noCmd = await seedApproval({
      payload: { toolName: "local_read_file", sessionKey: "s-1", requirementId: "r-nc", humanReview: VALID_REVIEW_PACKET },
    });
    for (const prefixTokens of [["forged"], undefined]) {
      await expect(svc.resolveScopedApproval({
        approvalId: noCmd.id, companyId: companyA, decision: "approvedForSession", scope: "session",
        toolName: "local_read_file", sessionKey: "s-1", prefixTokens, expectedRequirementId: "r-nc", decidedByUserId: "u-1",
      })).rejects.toMatchObject({ status: 422 });
    }

    // Empty commandTokens: [] falls back to payload.prefixTokens; once-scope uses literal prefix (allows bash -c / cat env).
    const emptyCmdFallback = await seedApproval({
      payload: { toolName: "local_shell_exec", commandTokens: [], prefixTokens: ["git", "status"], sessionKey: "s-1", requirementId: "r-fb", humanReview: VALID_REVIEW_PACKET },
    });
    const fbRes = await svc.resolveScopedApproval({
      approvalId: emptyCmdFallback.id, companyId: companyA, decision: "approvedForSession", scope: "session",
      toolName: "local_shell_exec", sessionKey: "s-1", prefixTokens: ["git", "status"], expectedRequirementId: "r-fb", decidedByUserId: "u-1",
    });
    expect(fbRes.grant.scope).toBe("session");
    for (const [cmd, pfx, reqId] of [[["bash", "-c", "echo ok"], ["bash", "-c"], "r-o1"], [["cat", "env"], ["cat", "env"], "r-o2"]] as const) {
      const a = await seedApproval({ payload: { toolName: "local_shell_exec", commandTokens: [...cmd], requirementId: reqId, humanReview: VALID_REVIEW_PACKET } });
      await expect(svc.resolveScopedApproval({
        approvalId: a.id, companyId: companyA, decision: "approved", scope: "once",
        toolName: "local_shell_exec", prefixTokens: ["wrong"], expectedRequirementId: reqId, decidedByUserId: "u-1",
      })).rejects.toMatchObject({ status: 422 });
      const ok = await svc.resolveScopedApproval({
        approvalId: a.id, companyId: companyA, decision: "approved", scope: "once",
        toolName: "local_shell_exec", prefixTokens: [...pfx], expectedRequirementId: reqId, decidedByUserId: "u-1",
      });
      expect(ok.grant.scope).toBe("once");
    }

    // Missing human review packet blocks approve (422) but allows denied.
    const ext = await seedApproval({ type: "external_automation", payload: { toolName: "ext_call", requirementId: "r-ext" } });
    await expect(svc.resolveScopedApproval({
      approvalId: ext.id, companyId: companyA, decision: "approved", scope: "once",
      toolName: "ext_call", expectedRequirementId: "r-ext", decidedByUserId: "u-1",
    })).rejects.toMatchObject({ status: 422 });
    const denied = await svc.resolveScopedApproval({
      approvalId: ext.id, companyId: companyA, decision: "denied", scope: "once",
      toolName: "ext_call", expectedRequirementId: "r-ext", decidedByUserId: "u-1",
    });
    expect(denied.approval.status).toBe("rejected");
  });

  it("enforces board-first authz, redacts payload, and emits activity/plugin events over HTTP", async () => {
    const approval = await seedApproval({ requestedByPluginId: "plugin-demo" });
    const agentApp = makeApp({ type: "agent", agentId: randomUUID(), companyId: companyA });
    // Agent gets 403 even on nonexistent approval UUID (assertBoard before getById).
    await request(agentApp).post(`/api/approvals/${randomUUID()}/decide-scoped`)
      .send({ decision: "approved", scope: "once", toolName: "local_shell_exec" }).expect(403);

    const adminApp = makeApp({ type: "board", userId: "admin-1", companyIds: [companyA], isInstanceAdmin: true });
    const evalRes = await request(adminApp).post(`/api/companies/${companyA}/approval-grants/evaluate`)
      .send({ toolName: "local_shell_exec", prefixTokens: ["git", "status"], sessionKey: "sess-1", allowPolicyAmendment: true }).expect(200);
    expect(evalRes.body.choices.map((c: { scope: string }) => c.scope)).toEqual(["once", "session", "localPersistent", "once"]);

    const decided = await request(adminApp).post(`/api/approvals/${approval.id}/decide-scoped`).send({
      decision: "approvedForSession", scope: "session", toolName: "local_shell_exec",
      sessionKey: "sess-1", prefixTokens: ["git", "status"], expectedRequirementId: "req-v1",
    }).expect(200);
    expect(decided.body.grant.scope).toBe("session");
    expect(JSON.stringify(decided.body.approval.payload)).not.toContain("sk-secret-value-should-redact");

    const logs = await db.select().from(activityLog).where(eq(activityLog.entityId, approval.id));
    expect(logs.map((l) => l.action)).toEqual(expect.arrayContaining(["approval.approved", "approval.decided"]));

    const listed = await request(adminApp).get(`/api/companies/${companyA}/approval-grants?scope=session`).expect(200);
    expect(listed.body.grants.some((g: { id: string }) => g.id === decided.body.grant.id)).toBe(true);
    await request(adminApp).post(`/api/companies/${companyA}/approval-grants/${decided.body.grant.id}/revoke`).expect(200);
  });
});
