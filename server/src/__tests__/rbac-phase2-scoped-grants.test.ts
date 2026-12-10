import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, companyMemberships, createDb, principalPermissionGrants } from "@paperwork/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { accessService } from "../services/access.js";
import {
  assertActorCanGrantPermissions,
  assertActorCanModifyGroupMembers,
  type AccessActorLike,
} from "../services/access-rbac-guards.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDb = support.supported ? describe : describe.skip;
if (!support.supported) {
  console.warn(`Skipping RBAC Phase 2 scoped grants tests: ${support.reason ?? "unsupported environment"}`);
}

describeDb("RBAC Phase 2 - scoped permission grants & delegation guards", () => {
  let db: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let access: ReturnType<typeof accessService>;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperwork-rbac-p2-");
    db = createDb(tempDb.connectionString);
    access = accessService(db);
  }, 60_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function setupCompany(): Promise<string> {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: `Scoped Co ${companyId.slice(0, 8)}`,
      issuePrefix: `SC${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      timezone: "UTC",
      requireBoardApprovalForNewAgents: false,
    });
    return companyId;
  }

  async function addMember(companyId: string, userId: string, role = "member") {
    const [row] = await db
      .insert(companyMemberships)
      .values({ companyId, principalType: "user", principalId: userId, membershipRole: role, status: "active" })
      .returning();
    return row;
  }

  async function addAgent(companyId: string, name: string, reportsTo: string | null = null): Promise<string> {
    const id = randomUUID();
    await db.insert(agents).values({ id, companyId, name, reportsTo });
    return id;
  }

  it("1. prevents scope-leak to company-wide or unrelated project scopes", async () => {
    const companyId = await setupCompany();
    const userId = `user-${randomUUID()}`;
    const [p1, p2] = [randomUUID(), randomUUID()];
    const member = await addMember(companyId, userId);

    await access.setMemberPermissions(companyId, member.id, [
      { permissionKey: "tasks:assign", scope: { kind: "project", projectId: p1 } },
    ], null);

    expect(await access.canUser(companyId, userId, "tasks:assign")).toBe(false);
    expect(await access.canUserInScope(companyId, userId, "tasks:assign")).toBe(false);
    expect(await access.canUserInScope(companyId, userId, "tasks:assign", { projectId: p2 })).toBe(false);
    expect(await access.canUserInScope(companyId, userId, "tasks:assign", { projectId: p1 })).toBe(true);
  });

  it("2. allows company-wide grants (scope null or kind:company) across all targets", async () => {
    const companyId = await setupCompany();
    const [userNull, userExplicit] = [`user-${randomUUID()}`, `user-${randomUUID()}`];
    const anyProjectId = randomUUID();
    const anyAgentId = await addAgent(companyId, "Agent One");
    const m1 = await addMember(companyId, userNull);
    const m2 = await addMember(companyId, userExplicit);

    await access.setMemberPermissions(companyId, m1.id, [{ permissionKey: "tasks:assign", scope: null }], null);
    await access.setMemberPermissions(companyId, m2.id, [
      { permissionKey: "tasks:assign", scope: { kind: "company" } },
    ], null);

    for (const userId of [userNull, userExplicit]) {
      expect(await access.canUser(companyId, userId, "tasks:assign")).toBe(true);
      expect(await access.canUserInScope(companyId, userId, "tasks:assign", { projectId: anyProjectId })).toBe(true);
      expect(await access.canUserInScope(companyId, userId, "tasks:assign", { agentId: anyAgentId })).toBe(true);
    }
  });

  it("3. resolves recursive agent_subtree within company and guards against cycles", async () => {
    const [companyId, otherCompanyId] = [await setupCompany(), await setupCompany()];
    const root = await addAgent(companyId, "Root");
    const child = await addAgent(companyId, "Child", root);
    const grandchild = await addAgent(companyId, "Grandchild", child);
    const sibling = await addAgent(companyId, "Sibling");
    const otherCompanyAgent = await addAgent(otherCompanyId, "Other Co Agent");

    const userId = `user-${randomUUID()}`;
    const member = await addMember(companyId, userId);
    await access.setMemberPermissions(companyId, member.id, [
      { permissionKey: "tasks:assign", scope: { kind: "agent_subtree", rootAgentId: root } },
    ], null);

    expect(await access.canUser(companyId, userId, "tasks:assign")).toBe(false);
    expect(await access.canUserInScope(companyId, userId, "tasks:assign", { agentId: root })).toBe(true);
    expect(await access.canUserInScope(companyId, userId, "tasks:assign", { agentId: child })).toBe(true);
    expect(await access.canUserInScope(companyId, userId, "tasks:assign", { agentId: grandchild })).toBe(true);
    expect(await access.canUserInScope(companyId, userId, "tasks:assign", { agentId: sibling })).toBe(false);
    expect(await access.canUserInScope(companyId, userId, "tasks:assign", { agentId: otherCompanyAgent })).toBe(false);

    // Cycle A <-> B must terminate cleanly without infinite recursion.
    const cycleA = await addAgent(companyId, "Cycle A");
    const cycleB = await addAgent(companyId, "Cycle B", cycleA);
    await db.update(agents).set({ reportsTo: cycleB }).where(eq(agents.id, cycleA));

    const cycleUser = `user-${randomUUID()}`;
    const cycleMember = await addMember(companyId, cycleUser);
    await access.setMemberPermissions(companyId, cycleMember.id, [
      { permissionKey: "tasks:assign", scope: { kind: "agent_subtree", rootAgentId: cycleA } },
    ], null);

    expect(await access.canUserInScope(companyId, cycleUser, "tasks:assign", { agentId: cycleA })).toBe(true);
    expect(await access.canUserInScope(companyId, cycleUser, "tasks:assign", { agentId: cycleB })).toBe(true);
    expect(await access.canUserInScope(companyId, cycleUser, "tasks:assign", { agentId: sibling })).toBe(false);
  });

  it("4. supports multi-scope grants on same key with exact scopeKey and rejects duplicates with 400", async () => {
    const companyId = await setupCompany();
    const userId = `user-${randomUUID()}`;
    const [p1, p2, p3] = [randomUUID(), randomUUID(), randomUUID()];
    const member = await addMember(companyId, userId);

    await access.setMemberPermissions(companyId, member.id, [
      { permissionKey: "tasks:assign", scope: { kind: "project", projectId: p1 } },
      { permissionKey: "tasks:assign", scope: { kind: "project", projectId: p2 } },
    ], null);

    const stored = await access.listPrincipalGrants(companyId, "user", userId);
    expect(stored).toHaveLength(2);
    expect(stored.map((row) => row.scopeKey).sort()).toEqual([`project:${p1}`, `project:${p2}`].sort());
    expect(await access.canUserInScope(companyId, userId, "tasks:assign", { projectId: p1 })).toBe(true);
    expect(await access.canUserInScope(companyId, userId, "tasks:assign", { projectId: p2 })).toBe(true);
    expect(await access.canUserInScope(companyId, userId, "tasks:assign", { projectId: p3 })).toBe(false);

    await expect(
      access.setMemberPermissions(companyId, member.id, [
        { permissionKey: "tasks:assign", scope: { kind: "project", projectId: p1 } },
        { permissionKey: "tasks:assign", scope: { kind: "project", projectId: p1 } },
      ], null),
    ).rejects.toMatchObject({ status: 400 });
  });

  it("5. fails closed on malformed scope inputs (400) and invalid persisted scope_key rows", async () => {
    const companyId = await setupCompany();
    const userId = `user-${randomUUID()}`;
    const p1 = randomUUID();
    const agentId = await addAgent(companyId, "Target Agent");
    const member = await addMember(companyId, userId);

    await expect(
      access.setMemberPermissions(companyId, member.id, [
        { permissionKey: "tasks:assign", scope: { kind: "project", projectId: "not-a-uuid" } },
      ], null),
    ).rejects.toMatchObject({ status: 400 });

    await db.insert(principalPermissionGrants).values({
      companyId,
      principalType: "user",
      principalId: userId,
      permissionKey: "tasks:assign",
      scope: { kind: "broken" },
      scopeKey: "invalid:test",
    });

    expect(await access.canUser(companyId, userId, "tasks:assign")).toBe(false);
    expect(await access.canUserInScope(companyId, userId, "tasks:assign")).toBe(false);
    expect(await access.canUserInScope(companyId, userId, "tasks:assign", { projectId: p1 })).toBe(false);
    expect(await access.canUserInScope(companyId, userId, "tasks:assign", { agentId })).toBe(false);
  });

  it("6. enforces scoped delegate non-escalation on direct grants and group member updates", async () => {
    const companyId = await setupCompany();
    const [delegateId, targetUserId] = [`delegate-${randomUUID()}`, `target-${randomUUID()}`];
    const [p1, p2] = [randomUUID(), randomUUID()];
    const delegateMember = await addMember(companyId, delegateId, "member");
    await addMember(companyId, targetUserId, "member");

    await access.setMemberPermissions(companyId, delegateMember.id, [
      { permissionKey: "users:manage_permissions", scope: null },
      { permissionKey: "tasks:assign", scope: { kind: "project", projectId: p1 } },
    ], null);

    const delegateActor: AccessActorLike = { type: "board", userId: delegateId, source: "session" };

    await expect(
      assertActorCanGrantPermissions(access, companyId, delegateActor, [{ permissionKey: "tasks:assign", scope: null }]),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      assertActorCanGrantPermissions(access, companyId, delegateActor, [
        { permissionKey: "tasks:assign", scope: { kind: "project", projectId: p2 } },
      ]),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      assertActorCanGrantPermissions(access, companyId, delegateActor, [
        { permissionKey: "tasks:assign", scope: { kind: "project", projectId: p1 } },
      ]),
    ).resolves.toBeUndefined();

    const companyGroup = await access.createGroup(companyId, { name: "Company Assign" });
    const p2Group = await access.createGroup(companyId, { name: "P2 Assign" });
    const p1Group = await access.createGroup(companyId, { name: "P1 Assign" });

    await access.setPrincipalGrants(companyId, "group", companyGroup.id, [
      { permissionKey: "tasks:assign", scope: null },
    ], null);
    await access.setPrincipalGrants(companyId, "group", p2Group.id, [
      { permissionKey: "tasks:assign", scope: { kind: "project", projectId: p2 } },
    ], null);
    await access.setPrincipalGrants(companyId, "group", p1Group.id, [
      { permissionKey: "tasks:assign", scope: { kind: "project", projectId: p1 } },
    ], null);

    for (const groupId of [companyGroup.id, p2Group.id]) {
      await expect(
        assertActorCanModifyGroupMembers({
          db, access, companyId, actor: delegateActor, groupId, addUserIds: [targetUserId],
        }),
      ).rejects.toMatchObject({ status: 403 });
    }
    await expect(
      assertActorCanModifyGroupMembers({
        db, access, companyId, actor: delegateActor, groupId: p1Group.id, addUserIds: [targetUserId],
      }),
    ).resolves.toBeUndefined();
  });
});
