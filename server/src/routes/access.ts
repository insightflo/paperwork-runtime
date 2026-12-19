import {
  createHash,
  randomBytes,
  timingSafeEqual
} from "node:crypto";
import { Router } from "express";
import type { Request } from "express";
import { z } from "zod";
import { and, eq, isNull, desc } from "drizzle-orm";
import type { Db } from "@paperwork/db";
import {
  agentApiKeys,
  authUsers,
  invites,
  joinRequests
} from "@paperwork/db";
import {
  acceptInviteSchema,
  claimJoinRequestApiKeySchema,
  createCompanyInviteSchema,
  listJoinRequestsQuerySchema,
  updateMemberPermissionsSchema,
  updateUserCompanyAccessSchema,
} from "@paperwork/shared";
import {
  addCompanyMemberSchema,
  searchCompanyUsersQuerySchema,
} from "@paperwork/shared/validators/access";
import type { DeploymentExposure, DeploymentMode } from "@paperwork/shared";
import {
  forbidden,
  conflict,
  notFound,
  unauthorized,
  badRequest
} from "../errors.js";
import { validate } from "../middleware/validate.js";
import {
  accessService,
  agentService,
  boardAuthService,
  deduplicateAgentName,
  logActivity,
  notifyHireApproved
} from "../services/index.js";
import {
  requireAgentApiKeyResponsibleUserBinding,
  type AgentApiKeyResponsibilityContext,
} from "../services/agent-api-key-policy.js";
import { TEAM_ROLES, assertCompanyAccess, canManageTeamRole } from "./authz.js";
import {
  claimBoardOwnership,
  inspectBoardClaimChallenge
} from "../board-claim.js";

import { toInviteSummaryResponse, buildInviteOnboardingManifest, type JoinDiagnostic } from "./access-onboarding-manifest.js";
import { buildInviteOnboardingTextDocument } from "./access-onboarding-text.js";
export { buildInviteOnboardingTextDocument } from "./access-onboarding-text.js";
import { accessAdminUserRoutes } from "./access-admin-users.js";
import { accessSkillsRoutes } from "./access-skills.js";
import { accessCliAuthRoutes } from "./access-cli-auth.js";
import { accessPermissionGroupRoutes } from "./access-permission-groups.js";
import { acceptHumanCompanyInvite } from "../services/access-auto-join.js";
import {
  assertActorCanGrantPermissions,
  assertCanManagePermissionGrantTarget,
  assertUsersManagePermissionsNotRequested,
  grantsFromDefaultsPayload,
} from "../services/access-rbac-guards.js";
import {
  agentJoinGrantsFromDefaults,
  assertInviteTargetEmailMatch,
  companyInviteExpiresAt,
  extractRequestedHumanInviteRole,
  grantsFromDefaults,
  isInviteTokenHashCollisionError,
  mergeInviteDefaults,
  normalizeInviteTargetEmail,
  type InviteHumanRole,
} from "../services/access-membership-guards.js";
export { agentJoinGrantsFromDefaults, companyInviteExpiresAt };

function hashToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

const INVITE_TOKEN_PREFIX = "pcp_invite_";
const INVITE_TOKEN_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
const INVITE_TOKEN_SUFFIX_LENGTH = 8;
const INVITE_TOKEN_MAX_RETRIES = 5;

function createInviteToken() {
  const bytes = randomBytes(INVITE_TOKEN_SUFFIX_LENGTH);
  let suffix = "";
  for (let idx = 0; idx < INVITE_TOKEN_SUFFIX_LENGTH; idx += 1) {
    suffix += INVITE_TOKEN_ALPHABET[bytes[idx]! % INVITE_TOKEN_ALPHABET.length];
  }
  return `${INVITE_TOKEN_PREFIX}${suffix}`;
}

function createClaimSecret() {
  return `pcp_claim_${randomBytes(24).toString("hex")}`;
}

function tokenHashesMatch(left: string, right: string) {
  const leftBytes = Buffer.from(left, "utf8");
  const rightBytes = Buffer.from(right, "utf8");
  return (
    leftBytes.length === rightBytes.length &&
    timingSafeEqual(leftBytes, rightBytes)
  );
}


function toJoinRequestResponse(row: typeof joinRequests.$inferSelect) {
  const { claimSecretHash: _claimSecretHash, ...safe } = row;
  return safe;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const updateCompanyMemberSchema = z
  .object({
    membershipRole: z.enum(TEAM_ROLES).optional(),
    status: z.enum(["pending", "active", "suspended"]).optional(),
  })
  .refine(
    (value) => value.membershipRole !== undefined || value.status !== undefined,
    { message: "At least one of membershipRole or status must be provided" },
  );

export function normalizeAgentDefaultsForJoin(input: {
  adapterType: string | null;
  defaultsPayload: unknown;
  deploymentMode: DeploymentMode;
  deploymentExposure: DeploymentExposure;
  bindHost: string;
  allowedHostnames: string[];
}) {
  const normalized = isPlainObject(input.defaultsPayload)
    ? (input.defaultsPayload as Record<string, unknown>)
    : null;
  return {
    normalized,
    diagnostics: [] as JoinDiagnostic[],
    fatalErrors: [] as string[],
  };
}

function requestIp(req: Request) {
  const forwarded = req.header("x-forwarded-for");
  if (forwarded) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return first;
  }
  return req.ip || "unknown";
}

function inviteExpired(invite: typeof invites.$inferSelect) {
  return invite.expiresAt.getTime() <= Date.now();
}

function isLocalImplicit(req: Request) {
  return req.actor.type === "board" && req.actor.source === "local_implicit";
}

async function resolveActorEmail(db: Db, req: Request): Promise<string | null> {
  if (isLocalImplicit(req)) return "local@paperclip.local";
  const userId = req.actor.userId;
  if (!userId) return null;
  const user = await db
    .select({ email: authUsers.email })
    .from(authUsers)
    .where(eq(authUsers.id, userId))
    .then((rows) => rows[0] ?? null);
  return user?.email ?? null;
}

type JoinRequestManagerCandidate = {
  id: string;
  role: string;
  reportsTo: string | null;
};

export function resolveJoinRequestAgentManagerId(
  candidates: JoinRequestManagerCandidate[]
): string | null {
  const ceoCandidates = candidates.filter(
    (candidate) => candidate.role === "ceo"
  );
  if (ceoCandidates.length === 0) return null;
  const rootCeo = ceoCandidates.find(
    (candidate) => candidate.reportsTo === null
  );
  return (rootCeo ?? ceoCandidates[0] ?? null)?.id ?? null;
}

function isAbortError(error: unknown) {
  return error instanceof Error && error.name === "AbortError";
}

type InviteResolutionProbe = {
  status: "reachable" | "timeout" | "unreachable";
  method: "HEAD";
  durationMs: number;
  httpStatus: number | null;
  message: string;
};

async function probeInviteResolutionTarget(
  url: URL,
  timeoutMs: number
): Promise<InviteResolutionProbe> {
  const startedAt = Date.now();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      method: "HEAD",
      redirect: "manual",
      signal: controller.signal
    });
    const durationMs = Date.now() - startedAt;
    if (
      response.ok ||
      response.status === 401 ||
      response.status === 403 ||
      response.status === 404 ||
      response.status === 405 ||
      response.status === 422 ||
      response.status === 500 ||
      response.status === 501
    ) {
      return {
        status: "reachable",
        method: "HEAD",
        durationMs,
        httpStatus: response.status,
        message: `Webhook endpoint responded to HEAD with HTTP ${response.status}.`
      };
    }
    return {
      status: "unreachable",
      method: "HEAD",
      durationMs,
      httpStatus: response.status,
      message: `Webhook endpoint probe returned HTTP ${response.status}.`
    };
  } catch (error) {
    const durationMs = Date.now() - startedAt;
    if (isAbortError(error)) {
      return {
        status: "timeout",
        method: "HEAD",
        durationMs,
        httpStatus: null,
        message: `Webhook endpoint probe timed out after ${timeoutMs}ms.`
      };
    }
    return {
      status: "unreachable",
      method: "HEAD",
      durationMs,
      httpStatus: null,
      message:
        error instanceof Error
          ? error.message
          : "Webhook endpoint probe failed."
    };
  } finally {
    clearTimeout(timeout);
  }
}

export function accessRoutes(
  db: Db,
  opts: {
    deploymentMode: DeploymentMode;
    deploymentExposure: DeploymentExposure;
    bindHost: string;
    allowedHostnames: string[];
  }
) {
  const router = Router();
  const access = accessService(db);
  const boardAuth = boardAuthService(db);
  const agents = agentService(db);

  router.use(accessAdminUserRoutes(db));

  async function assertInstanceAdmin(req: Request) {
    if (req.actor.type !== "board") throw unauthorized();
    if (isLocalImplicit(req)) return;
    const allowed = await access.isInstanceAdmin(req.actor.userId);
    if (!allowed) throw forbidden("Instance admin required");
  }

  router.get("/board-claim/:token", async (req, res) => {
    const token = (req.params.token as string).trim();
    const code =
      typeof req.query.code === "string" ? req.query.code.trim() : undefined;
    if (!token) throw notFound("Board claim challenge not found");
    const challenge = inspectBoardClaimChallenge(token, code);
    if (challenge.status === "invalid")
      throw notFound("Board claim challenge not found");
    res.json(challenge);
  });

  router.post("/board-claim/:token/claim", async (req, res) => {
    const token = (req.params.token as string).trim();
    const code =
      typeof req.body?.code === "string" ? req.body.code.trim() : undefined;
    if (!token) throw notFound("Board claim challenge not found");
    if (!code) throw badRequest("Claim code is required");
    if (
      req.actor.type !== "board" ||
      req.actor.source !== "session" ||
      !req.actor.userId
    ) {
      throw unauthorized("Sign in before claiming board ownership");
    }

    const claimed = await claimBoardOwnership(db, {
      token,
      code,
      userId: req.actor.userId
    });

    if (claimed.status === "invalid")
      throw notFound("Board claim challenge not found");
    if (claimed.status === "expired")
      throw conflict(
        "Board claim challenge expired. Restart server to generate a new one."
      );
    if (claimed.status === "claimed") {
      res.json({
        claimed: true,
        userId: claimed.claimedByUserId ?? req.actor.userId
      });
      return;
    }

    throw conflict("Board claim challenge is no longer available");
  });

  router.use(accessCliAuthRoutes({ db, boardAuth }));

  async function assertCompanyPermission(
    req: Request,
    companyId: string,
    permissionKey: any
  ) {
    assertCompanyAccess(req, companyId);
    if (req.actor.type === "agent") {
      if (!req.actor.agentId) throw forbidden();
      const allowed = await access.hasPermission(
        companyId,
        "agent",
        req.actor.agentId,
        permissionKey
      );
      if (!allowed) throw forbidden("Permission denied");
      return;
    }
    if (req.actor.type !== "board") throw unauthorized();
    if (isLocalImplicit(req)) return;
    // Instance admins have full control; bypass the named-permission check without a canUser round-trip.
    if (req.actor.isInstanceAdmin) return;
    const allowed = await access.canUser(
      companyId,
      req.actor.userId,
      permissionKey
    );
    if (!allowed) throw forbidden("Permission denied");
  }

  async function createCompanyInviteForCompany(input: {
    req: Request;
    companyId: string;
    allowedJoinTypes: "human" | "agent" | "both";
    targetEmail?: string | null;
    defaultsPayload?: Record<string, unknown> | null;
    agentMessage?: string | null;
    expiresInHours?: number;
    humanRole?: InviteHumanRole;
  }) {
    const requestedRole = extractRequestedHumanInviteRole({
      humanRole: input.humanRole,
      defaultsPayload: input.defaultsPayload ?? null,
    });
    if (requestedRole.explicit) {
      await assertCanManageTargetMemberRole(input.req, input.companyId, requestedRole.role);
    }
    const humanGrants = grantsFromDefaultsPayload(input.defaultsPayload ?? null, "human");
    assertUsersManagePermissionsNotRequested(humanGrants.map((grant) => grant.permissionKey));
    await assertActorCanGrantPermissions(access, input.companyId, input.req.actor, humanGrants);
    const normalizedTargetEmail = normalizeInviteTargetEmail(
      input.targetEmail,
      input.allowedJoinTypes,
    );
    const normalizedAgentMessage =
      typeof input.agentMessage === "string"
        ? input.agentMessage.trim() || null
        : null;
    const insertValues = {
      companyId: input.companyId,
      inviteType: "company_join" as const,
      allowedJoinTypes: input.allowedJoinTypes,
      targetEmail: normalizedTargetEmail,
      defaultsPayload: mergeInviteDefaults(
        input.defaultsPayload ?? null,
        normalizedAgentMessage,
        requestedRole.explicit ? requestedRole.role : undefined,
      ),
      expiresAt: companyInviteExpiresAt(Date.now(), {
        allowedJoinTypes: input.allowedJoinTypes,
        expiresInHours: input.expiresInHours,
      }),
      invitedByUserId: input.req.actor.userId ?? null
    };

    let token: string | null = null;
    let created: typeof invites.$inferSelect | null = null;
    for (let attempt = 0; attempt < INVITE_TOKEN_MAX_RETRIES; attempt += 1) {
      const candidateToken = createInviteToken();
      try {
        const row = await db
          .insert(invites)
          .values({
            ...insertValues,
            tokenHash: hashToken(candidateToken)
          })
          .returning()
          .then((rows) => rows[0]);
        token = candidateToken;
        created = row;
        break;
      } catch (error) {
        if (!isInviteTokenHashCollisionError(error)) {
          throw error;
        }
      }
    }
    if (!token || !created) {
      throw conflict("Failed to generate a unique invite token. Please retry.");
    }

    return { token, created, normalizedAgentMessage };
  }

  router.use(accessSkillsRoutes());

  router.get("/companies/:companyId/invites", async (req, res) => {
    const companyId = req.params.companyId as string;
    await assertCompanyPermission(req, companyId, "users:invite");
    const rows = await db
      .select()
      .from(invites)
      .where(eq(invites.companyId, companyId))
      .orderBy(desc(invites.createdAt));
    res.json(
      rows.map(({ tokenHash: _tokenHash, ...safe }) => safe),
    );
  });

  router.post(
    "/companies/:companyId/invites",
    validate(createCompanyInviteSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      await assertCompanyPermission(req, companyId, "users:invite");
      const { token, created, normalizedAgentMessage } =
        await createCompanyInviteForCompany({
          req,
          companyId,
          allowedJoinTypes: req.body.allowedJoinTypes,
          targetEmail: req.body.targetEmail ?? null,
          defaultsPayload: req.body.defaultsPayload ?? null,
          agentMessage: req.body.agentMessage ?? null,
          expiresInHours: req.body.expiresInHours,
          humanRole: req.body.humanRole,
        });

      await logActivity(db, {
        companyId,
        actorType: req.actor.type === "agent" ? "agent" : "user",
        actorId:
          req.actor.type === "agent"
            ? req.actor.agentId ?? "unknown-agent"
            : req.actor.userId ?? "board",
        action: "invite.created",
        entityType: "invite",
        entityId: created.id,
        details: {
          inviteType: created.inviteType,
          allowedJoinTypes: created.allowedJoinTypes,
          expiresAt: created.expiresAt.toISOString(),
          hasAgentMessage: Boolean(normalizedAgentMessage),
          hasTargetEmail: Boolean(created.targetEmail),
        }
      });

      const inviteSummary = toInviteSummaryResponse(req, token, created);
      const { tokenHash: _tokenHash, ...safeCreated } = created;
      res.status(201).json({
        ...safeCreated,
        token,
        inviteUrl: `/invite/${token}`,
        onboardingTextPath: inviteSummary.onboardingTextPath,
        onboardingTextUrl: inviteSummary.onboardingTextUrl,
        inviteMessage: inviteSummary.inviteMessage
      });
    }
  );

  router.get("/invites/:token", async (req, res) => {
    const token = (req.params.token as string).trim();
    if (!token) throw notFound("Invite not found");
    const invite = await db
      .select()
      .from(invites)
      .where(eq(invites.tokenHash, hashToken(token)))
      .then((rows) => rows[0] ?? null);
    if (
      !invite ||
      invite.revokedAt ||
      invite.acceptedAt ||
      inviteExpired(invite)
    ) {
      throw notFound("Invite not found");
    }

    res.json(toInviteSummaryResponse(req, token, invite));
  });

  router.get("/invites/:token/onboarding", async (req, res) => {
    const token = (req.params.token as string).trim();
    if (!token) throw notFound("Invite not found");
    const invite = await db
      .select()
      .from(invites)
      .where(eq(invites.tokenHash, hashToken(token)))
      .then((rows) => rows[0] ?? null);
    if (!invite || invite.revokedAt || inviteExpired(invite)) {
      throw notFound("Invite not found");
    }

    res.json(buildInviteOnboardingManifest(req, token, invite, opts));
  });

  router.get("/invites/:token/onboarding.txt", async (req, res) => {
    const token = (req.params.token as string).trim();
    if (!token) throw notFound("Invite not found");
    const invite = await db
      .select()
      .from(invites)
      .where(eq(invites.tokenHash, hashToken(token)))
      .then((rows) => rows[0] ?? null);
    if (!invite || invite.revokedAt || inviteExpired(invite)) {
      throw notFound("Invite not found");
    }

    res
      .type("text/plain; charset=utf-8")
      .send(buildInviteOnboardingTextDocument(req, token, invite, opts));
  });

  router.get("/invites/:token/test-resolution", async (req, res) => {
    const token = (req.params.token as string).trim();
    if (!token) throw notFound("Invite not found");
    const invite = await db
      .select()
      .from(invites)
      .where(eq(invites.tokenHash, hashToken(token)))
      .then((rows) => rows[0] ?? null);
    if (!invite || invite.revokedAt || inviteExpired(invite)) {
      throw notFound("Invite not found");
    }

    const rawUrl =
      typeof req.query.url === "string" ? req.query.url.trim() : "";
    if (!rawUrl) throw badRequest("url query parameter is required");
    let target: URL;
    try {
      target = new URL(rawUrl);
    } catch {
      throw badRequest("url must be an absolute http(s) URL");
    }
    if (target.protocol !== "http:" && target.protocol !== "https:") {
      throw badRequest("url must use http or https");
    }

    const parsedTimeoutMs =
      typeof req.query.timeoutMs === "string"
        ? Number(req.query.timeoutMs)
        : NaN;
    const timeoutMs = Number.isFinite(parsedTimeoutMs)
      ? Math.max(1000, Math.min(15000, Math.floor(parsedTimeoutMs)))
      : 5000;
    const probe = await probeInviteResolutionTarget(target, timeoutMs);
    res.json({
      inviteId: invite.id,
      testResolutionPath: `/api/invites/${token}/test-resolution`,
      requestedUrl: target.toString(),
      timeoutMs,
      ...probe
    });
  });

  router.post(
    "/invites/:token/accept",
    validate(acceptInviteSchema),
    async (req, res) => {
      const token = (req.params.token as string).trim();
      if (!token) throw notFound("Invite not found");

      const invite = await db
        .select()
        .from(invites)
        .where(eq(invites.tokenHash, hashToken(token)))
        .then((rows) => rows[0] ?? null);
      if (!invite) throw notFound("Invite not found");
      const requestType = req.body.requestType as "human" | "agent";
      const atomicHumanJoin = invite.inviteType === "company_join" && requestType === "human";
      if (!atomicHumanJoin && (invite.revokedAt || invite.acceptedAt || inviteExpired(invite))) {
        throw notFound("Invite not found");
      }

      if (invite.inviteType === "bootstrap_ceo") {
        if (requestType !== "human") throw badRequest("Bootstrap invite requires human request type");
        if (req.actor.type !== "board" || (!req.actor.userId && !isLocalImplicit(req))) {
          throw unauthorized("Authenticated user required for bootstrap acceptance");
        }
        const userId = req.actor.userId ?? "local-board";
        if (!(await access.isInstanceAdmin(userId))) await access.promoteInstanceAdmin(userId);
        const updatedInvite = await db
          .update(invites)
          .set({ acceptedAt: new Date(), updatedAt: new Date() })
          .where(eq(invites.id, invite.id))
          .returning()
          .then((rows) => rows[0] ?? invite);
        res.status(202).json({
          inviteId: updatedInvite.id,
          inviteType: updatedInvite.inviteType,
          bootstrapAccepted: true,
          userId
        });
        return;
      }

      const companyId = invite.companyId;
      if (!companyId) throw conflict("Invite is missing company scope");
      if (invite.allowedJoinTypes !== "both" && invite.allowedJoinTypes !== requestType) {
        throw badRequest(`Invite does not allow ${requestType} joins`);
      }
      if (requestType === "human" && req.actor.type !== "board") {
        throw unauthorized("Human invite acceptance requires authenticated user");
      }
      if (requestType === "human" && !req.actor.userId && !isLocalImplicit(req)) {
        throw unauthorized("Authenticated user is required");
      }
      if (requestType === "agent" && !req.body.agentName) {
        throw badRequest("agentName is required for agent join requests");
      }

      if (requestType === "human") {
        const actorEmail = await resolveActorEmail(db, req);
        assertInviteTargetEmailMatch(invite.targetEmail, requestType, actorEmail);
        const accepted = await acceptHumanCompanyInvite(db, {
          invite,
          userId: req.actor.userId ?? "local-board",
          requestEmailSnapshot: actorEmail,
          requestIp: requestIp(req),
        });
        res.status(202).json({ ...toJoinRequestResponse(accepted.joinRequest), autoApproved: true });
        return;
      }

      const adapterType = req.body.adapterType ?? null;
      const joinDefaults = normalizeAgentDefaultsForJoin({
        adapterType,
        defaultsPayload: req.body.agentDefaultsPayload ?? null,
        deploymentMode: opts.deploymentMode,
        deploymentExposure: opts.deploymentExposure,
        bindHost: opts.bindHost,
        allowedHostnames: opts.allowedHostnames
      });
      if (joinDefaults.fatalErrors.length > 0) throw badRequest(joinDefaults.fatalErrors.join("; "));

      const claimSecret = createClaimSecret();
      const claimSecretHash = hashToken(claimSecret);
      const claimSecretExpiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
      assertInviteTargetEmailMatch(invite.targetEmail, "agent", null);
      const created = await db.transaction(async (tx) => {
        await tx
          .update(invites)
          .set({ acceptedAt: new Date(), updatedAt: new Date() })
          .where(and(eq(invites.id, invite.id), isNull(invites.acceptedAt), isNull(invites.revokedAt)));
        return tx
          .insert(joinRequests)
          .values({
            inviteId: invite.id,
            companyId,
            requestType,
            status: "pending_approval",
            requestIp: requestIp(req),
            requestingUserId: null,
            requestEmailSnapshot: null,
            agentName: req.body.agentName,
            adapterType,
            capabilities: req.body.capabilities ?? null,
            agentDefaultsPayload: joinDefaults.normalized,
            claimSecretHash,
            claimSecretExpiresAt
          })
          .returning()
          .then((rows) => rows[0]);
      });
      if (!created) throw conflict("Join request not found");

      await logActivity(db, {
        companyId,
        actorType: req.actor.type === "agent" ? "agent" : "user",
        actorId:
          req.actor.type === "agent"
            ? req.actor.agentId ?? "invite-agent"
            : req.actor.userId ?? "invite-anon",
        action: "join.requested",
        entityType: "join_request",
        entityId: created.id,
        details: { requestType, requestIp: created.requestIp }
      });

      const onboardingManifest = buildInviteOnboardingManifest(req, token, invite, opts);
      res.status(202).json({
        ...toJoinRequestResponse(created),
        claimSecret,
        claimApiKeyPath: `/api/join-requests/${created.id}/claim-api-key`,
        onboarding: onboardingManifest.onboarding,
        diagnostics: joinDefaults.diagnostics
      });
    }
  );

  router.post("/invites/:inviteId/revoke", async (req, res) => {
    const id = req.params.inviteId as string;
    const invite = await db
      .select()
      .from(invites)
      .where(eq(invites.id, id))
      .then((rows) => rows[0] ?? null);
    if (!invite) throw notFound("Invite not found");
    if (invite.inviteType === "bootstrap_ceo") {
      await assertInstanceAdmin(req);
    } else {
      if (!invite.companyId) throw conflict("Invite is missing company scope");
      await assertCompanyPermission(req, invite.companyId, "users:invite");
    }
    if (invite.acceptedAt) throw conflict("Invite already consumed");
    if (invite.revokedAt) return res.json(invite);

    const revoked = await db
      .update(invites)
      .set({ revokedAt: new Date(), updatedAt: new Date() })
      .where(eq(invites.id, id))
      .returning()
      .then((rows) => rows[0]);

    if (invite.companyId) {
      await logActivity(db, {
        companyId: invite.companyId,
        actorType: req.actor.type === "agent" ? "agent" : "user",
        actorId:
          req.actor.type === "agent"
            ? req.actor.agentId ?? "unknown-agent"
            : req.actor.userId ?? "board",
        action: "invite.revoked",
        entityType: "invite",
        entityId: id
      });
    }

    res.json(revoked);
  });

  router.get("/companies/:companyId/join-requests", async (req, res) => {
    const companyId = req.params.companyId as string;
    await assertCompanyPermission(req, companyId, "joins:approve");
    const query = listJoinRequestsQuerySchema.parse(req.query);
    const all = await db
      .select()
      .from(joinRequests)
      .where(eq(joinRequests.companyId, companyId))
      .orderBy(desc(joinRequests.createdAt));
    const filtered = all.filter((row) => {
      if (query.status && row.status !== query.status) return false;
      if (query.requestType && row.requestType !== query.requestType)
        return false;
      return true;
    });
    res.json(filtered.map(toJoinRequestResponse));
  });

  router.post(
    "/companies/:companyId/join-requests/:requestId/approve",
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const requestId = req.params.requestId as string;
      await assertCompanyPermission(req, companyId, "joins:approve");
      if (req.body?.reviewAcknowledged !== true) {
        throw badRequest("Review the requester identity, requested permissions, source, and impact before approval");
      }

      const existing = await db
        .select()
        .from(joinRequests)
        .where(
          and(
            eq(joinRequests.companyId, companyId),
            eq(joinRequests.id, requestId)
          )
        )
        .then((rows) => rows[0] ?? null);
      if (!existing) throw notFound("Join request not found");
      if (existing.status !== "pending_approval")
        throw conflict("Join request is not pending");

      const invite = await db
        .select()
        .from(invites)
        .where(eq(invites.id, existing.inviteId))
        .then((rows) => rows[0] ?? null);
      if (!invite) throw notFound("Invite not found");

      let createdAgentId: string | null = existing.createdAgentId ?? null;
      if (existing.requestType === "human") {
        if (!existing.requestingUserId)
          throw conflict("Join request missing user identity");
        const { role: targetRole } = extractRequestedHumanInviteRole({
          defaultsPayload: invite.defaultsPayload as Record<string, unknown> | null,
        });
        if (targetRole === "admin") {
          await assertCanManageTargetMemberRole(req, companyId, "admin");
        }
        const existingMember = await access.getMembership(
          companyId,
          "user",
          existing.requestingUserId
        );
        if (existingMember) {
          await assertCanManageTargetMemberRole(
            req,
            companyId,
            existingMember.membershipRole,
            targetRole
          );
        }
        await access.ensureMembership(
          companyId,
          "user",
          existing.requestingUserId,
          targetRole,
          "active"
        );
        const grants = grantsFromDefaults(
          invite.defaultsPayload as Record<string, unknown> | null,
          "human"
        );
        await access.setPrincipalGrants(
          companyId,
          "user",
          existing.requestingUserId,
          grants,
          req.actor.userId ?? null
        );
      } else {
        const existingAgents = await agents.list(companyId);
        const managerId = resolveJoinRequestAgentManagerId(existingAgents);
        if (!managerId) {
          throw conflict(
            "Join request cannot be approved because this company has no active CEO"
          );
        }

        const agentName = deduplicateAgentName(
          existing.agentName ?? "New Agent",
          existingAgents.map((a) => ({
            id: a.id,
            name: a.name,
            status: a.status
          }))
        );

        const created = await agents.create(companyId, {
          name: agentName,
          role: "general",
          title: null,
          status: "idle",
          reportsTo: managerId,
          capabilities: existing.capabilities ?? null,
          adapterType: existing.adapterType ?? "process",
          adapterConfig:
            existing.agentDefaultsPayload &&
            typeof existing.agentDefaultsPayload === "object"
              ? (existing.agentDefaultsPayload as Record<string, unknown>)
              : {},
          runtimeConfig: {},
          budgetMonthlyCents: 0,
          spentMonthlyCents: 0,
          permissions: {},
          lastHeartbeatAt: null,
          metadata: null
        });
        createdAgentId = created.id;
        await access.ensureMembership(
          companyId,
          "agent",
          created.id,
          "member",
          "active"
        );
        await access.setPrincipalPermission(
          companyId,
          "agent",
          created.id,
          "tasks:assign",
          true,
          req.actor.userId ?? null
        );
        const grants = grantsFromDefaults(
          invite.defaultsPayload as Record<string, unknown> | null,
          "agent"
        );
        await access.setPrincipalGrants(
          companyId,
          "agent",
          created.id,
          grants,
          req.actor.userId ?? null
        );
      }

      const approved = await db
        .update(joinRequests)
        .set({
          status: "approved",
          approvedByUserId:
            req.actor.userId ?? (isLocalImplicit(req) ? "local-board" : null),
          approvedAt: new Date(),
          createdAgentId,
          updatedAt: new Date()
        })
        .where(eq(joinRequests.id, requestId))
        .returning()
        .then((rows) => rows[0]);

      await logActivity(db, {
        companyId,
        actorType: "user",
        actorId: req.actor.userId ?? "board",
        action: "join.approved",
        entityType: "join_request",
        entityId: requestId,
        details: { requestType: existing.requestType, createdAgentId }
      });

      if (createdAgentId) {
        void notifyHireApproved(db, {
          companyId,
          agentId: createdAgentId,
          source: "join_request",
          sourceId: requestId,
          approvedAt: new Date()
        }).catch(() => {});
      }

      res.json(toJoinRequestResponse(approved));
    }
  );

  router.post(
    "/companies/:companyId/join-requests/:requestId/reject",
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const requestId = req.params.requestId as string;
      await assertCompanyPermission(req, companyId, "joins:approve");

      const existing = await db
        .select()
        .from(joinRequests)
        .where(
          and(
            eq(joinRequests.companyId, companyId),
            eq(joinRequests.id, requestId)
          )
        )
        .then((rows) => rows[0] ?? null);
      if (!existing) throw notFound("Join request not found");
      if (existing.status !== "pending_approval")
        throw conflict("Join request is not pending");

      const rejected = await db
        .update(joinRequests)
        .set({
          status: "rejected",
          rejectedByUserId:
            req.actor.userId ?? (isLocalImplicit(req) ? "local-board" : null),
          rejectedAt: new Date(),
          updatedAt: new Date()
        })
        .where(eq(joinRequests.id, requestId))
        .returning()
        .then((rows) => rows[0]);

      await logActivity(db, {
        companyId,
        actorType: "user",
        actorId: req.actor.userId ?? "board",
        action: "join.rejected",
        entityType: "join_request",
        entityId: requestId,
        details: { requestType: existing.requestType }
      });

      res.json(toJoinRequestResponse(rejected));
    }
  );

  router.post(
    "/join-requests/:requestId/claim-api-key",
    validate(claimJoinRequestApiKeySchema),
    async (req, res) => {
      const requestId = req.params.requestId as string;
      const presentedClaimSecretHash = hashToken(req.body.claimSecret);
      const joinRequest = await db
        .select()
        .from(joinRequests)
        .where(eq(joinRequests.id, requestId))
        .then((rows) => rows[0] ?? null);
      if (!joinRequest) throw notFound("Join request not found");
      if (joinRequest.requestType !== "agent")
        throw badRequest("Only agent join requests can claim API keys");
      if (joinRequest.status !== "approved")
        throw conflict("Join request must be approved before key claim");
      if (!joinRequest.createdAgentId)
        throw conflict("Join request has no created agent");
      if (!joinRequest.claimSecretHash)
        throw conflict("Join request is missing claim secret metadata");
      if (
        !tokenHashesMatch(joinRequest.claimSecretHash, presentedClaimSecretHash)
      ) {
        throw forbidden("Invalid claim secret");
      }
      if (
        joinRequest.claimSecretExpiresAt &&
        joinRequest.claimSecretExpiresAt.getTime() <= Date.now()
      ) {
        throw conflict("Claim secret expired");
      }
      if (joinRequest.claimSecretConsumedAt)
        throw conflict("Claim secret already used");

      const existingKey = await db
        .select({ id: agentApiKeys.id })
        .from(agentApiKeys)
        .where(eq(agentApiKeys.agentId, joinRequest.createdAgentId))
        .then((rows) => rows[0] ?? null);
      if (existingKey) throw conflict("API key already claimed");

      const responsibilityContext: AgentApiKeyResponsibilityContext =
        opts.deploymentMode === "local_trusted" &&
        joinRequest.status === "approved" &&
        joinRequest.approvedAt !== null &&
        joinRequest.approvedByUserId === "local-board"
          ? { authority: "local_implicit_board" }
          : { authority: "authenticated_user" };

      const responsibleUserId = await requireAgentApiKeyResponsibleUserBinding(
        db,
        joinRequest.companyId,
        joinRequest.approvedByUserId,
        responsibilityContext,
      );

      const consumed = await db
        .update(joinRequests)
        .set({ claimSecretConsumedAt: new Date(), updatedAt: new Date() })
        .where(
          and(
            eq(joinRequests.id, requestId),
            isNull(joinRequests.claimSecretConsumedAt)
          )
        )
        .returning({ id: joinRequests.id })
        .then((rows) => rows[0] ?? null);
      if (!consumed) throw conflict("Claim secret already used");

      const created = await agents.createApiKey(
        joinRequest.createdAgentId,
        "initial-join-key",
        responsibleUserId,
        responsibilityContext,
      );

      await logActivity(db, {
        companyId: joinRequest.companyId,
        actorType: "system",
        actorId: "join-claim",
        action: "agent_api_key.claimed",
        entityType: "agent_api_key",
        entityId: created.id,
        details: {
          agentId: joinRequest.createdAgentId,
          joinRequestId: requestId
        }
      });

      res.status(201).json({
        keyId: created.id,
        token: created.token,
        agentId: joinRequest.createdAgentId,
        createdAt: created.createdAt
      });
    }
  );

  router.get("/companies/:companyId/members", async (req, res) => {
    const companyId = req.params.companyId as string;
    await assertCompanyPermission(req, companyId, "users:manage_permissions");
    const members = await access.listMembers(companyId);
    const enriched = await Promise.all(
      members.map(async (member) => ({
        ...member,
        grants: await access.listPrincipalGrants(
          companyId,
          member.principalType as Parameters<typeof access.listPrincipalGrants>[1],
          member.principalId,
        ),
        groupMemberships:
          member.principalType === "user"
            ? await access.listUserGroupMemberships(companyId, member.principalId)
            : [],
      })),
    );
    res.json(enriched);
  });

  router.get("/companies/:companyId/users/search", async (req, res) => {
    const companyId = req.params.companyId as string;
    await assertCompanyPermission(req, companyId, "users:manage_permissions");
    const query = searchCompanyUsersQuerySchema.parse(req.query);
    res.json(await access.searchAvailableUsers(
      companyId,
      query.q,
      query.limit,
      !req.actor.isInstanceAdmin && req.actor.source !== "local_implicit",
    ));
  });

  router.post(
    "/companies/:companyId/members",
    validate(addCompanyMemberSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      await assertCompanyPermission(req, companyId, "users:manage_permissions");
      const result = await access.addUserMember(companyId, req.body.userId);
      if (!result) throw notFound("User not found");
      if (result.change !== "unchanged") {
        await logActivity(db, {
          companyId,
          actorType: "user",
          actorId: req.actor.userId ?? "board",
          action: result.change === "created" ? "company_member.added" : "company_member.reactivated",
          entityType: "company_membership",
          entityId: result.membership.id,
          details: { userId: result.membership.principalId },
        });
      }
      res.status(result.change === "created" ? 201 : 200).json(result.membership);
    },
  );

  async function assertCanManageTargetMemberRole(
    req: Request,
    companyId: string,
    targetCurrentRole: string | null | undefined,
    targetNextRole?: string | null,
  ) {
    if (isLocalImplicit(req) || req.actor.isInstanceAdmin) return;
    if (req.actor.type !== "board" || !req.actor.userId) {
      throw forbidden("Insufficient role to manage this member");
    }
    const actorMembership = await access.getMembership(companyId, "user", req.actor.userId);
    const actorRole = actorMembership?.status === "active" ? actorMembership.membershipRole : null;
    const currentRole = targetCurrentRole ?? "member";
    if (!canManageTeamRole(actorRole, currentRole)) {
      throw forbidden("Insufficient role to manage this member");
    }
    if (targetNextRole !== undefined && targetNextRole !== null && !canManageTeamRole(actorRole, targetNextRole)) {
      throw forbidden("Insufficient role to assign target role");
    }
  }

  router.patch(
    "/companies/:companyId/members/:memberId",
    validate(updateCompanyMemberSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const memberId = req.params.memberId as string;
      await assertCompanyPermission(req, companyId, "users:manage_permissions");
      const target = await access.getMemberById(companyId, memberId);
      if (!target) throw notFound("Member not found");
      await assertCanManageTargetMemberRole(
        req,
        companyId,
        target.membershipRole,
        req.body.membershipRole,
      );
      const updated = await access.updateCompanyMember(companyId, memberId, {
        membershipRole: req.body.membershipRole,
        status: req.body.status,
      });
      if (!updated) throw notFound("Member not found");
      await logActivity(db, {
        companyId,
        actorType: "user",
        actorId: req.actor.userId ?? "board",
        action: "company_member.updated",
        entityType: "company_membership",
        entityId: updated.id,
        details: {
          principalType: updated.principalType,
          principalId: updated.principalId,
          previousRole: target.membershipRole,
          membershipRole: updated.membershipRole,
          previousStatus: target.status,
          status: updated.status,
        },
      });
      res.json(updated);
    },
  );

  router.delete("/companies/:companyId/members/:memberId", async (req, res) => {
    const companyId = req.params.companyId as string;
    const memberId = req.params.memberId as string;
    await assertCompanyPermission(req, companyId, "users:manage_permissions");
    const target = await access.getMemberById(companyId, memberId);
    if (!target) throw notFound("Member not found");
    await assertCanManageTargetMemberRole(req, companyId, target.membershipRole);
    const removed = await access.removeCompanyMember(companyId, memberId);
    if (!removed) throw notFound("Member not found");
    await logActivity(db, {
      companyId,
      actorType: "user",
      actorId: req.actor.userId ?? "board",
      action: "company_member.removed",
      entityType: "company_membership",
      entityId: removed.id,
      details: {
        principalType: removed.principalType,
        principalId: removed.principalId,
        membershipRole: removed.membershipRole,
      },
    });
    res.json({ ok: true, id: removed.id });
  });

  router.patch(
    "/companies/:companyId/members/:memberId/permissions",
    validate(updateMemberPermissionsSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      const memberId = req.params.memberId as string;
      await assertCompanyPermission(req, companyId, "users:manage_permissions");
      const target = await access.getMemberById(companyId, memberId);
      if (!target) throw notFound("Member not found");
      await assertCanManagePermissionGrantTarget({
        access,
        companyId,
        actor: req.actor,
        targetCurrentRole: target.membershipRole,
      });
      await assertActorCanGrantPermissions(access, companyId, req.actor, req.body.grants ?? []);
      const updated = await access.setMemberPermissions(
        companyId,
        memberId,
        req.body.grants ?? [],
        req.actor.userId ?? null
      );
      if (!updated) throw notFound("Member not found");
      await logActivity(db, {
        companyId,
        actorType: "user",
        actorId: req.actor.userId ?? "board",
        action: "company_member.permissions_updated",
        entityType: "company_membership",
        entityId: memberId,
        details: {
          principalId: updated.principalId,
          grantCount: (req.body.grants ?? []).length,
        },
      });
      res.json(updated);
    }
  );

  router.post(
    "/admin/users/:userId/promote-instance-admin",
    async (req, res) => {
      await assertInstanceAdmin(req);
      const userId = req.params.userId as string;
      const result = await access.promoteInstanceAdmin(userId);
      const userCompanies = await access.listUserCompanyAccess(userId);
      for (const membership of userCompanies) {
        await logActivity(db, {
          companyId: membership.companyId,
          actorType: "user",
          actorId: req.actor.userId ?? "board",
          action: "instance_admin.promoted",
          entityType: "user",
          entityId: userId,
          details: { targetUserId: userId },
        });
      }
      res.status(201).json(result);
    }
  );

  router.post(
    "/admin/users/:userId/demote-instance-admin",
    async (req, res) => {
      await assertInstanceAdmin(req);
      const userId = req.params.userId as string;
      const removed = await access.demoteInstanceAdmin(userId);
      if (!removed) throw notFound("Instance admin role not found");
      const userCompanies = await access.listUserCompanyAccess(userId);
      for (const membership of userCompanies) {
        await logActivity(db, {
          companyId: membership.companyId,
          actorType: "user",
          actorId: req.actor.userId ?? "board",
          action: "instance_admin.demoted",
          entityType: "user",
          entityId: userId,
          details: { targetUserId: userId },
        });
      }
      res.json(removed);
    }
  );

  router.get("/admin/users/:userId/company-access", async (req, res) => {
    await assertInstanceAdmin(req);
    const userId = req.params.userId as string;
    const memberships = await access.listUserCompanyAccess(userId);
    res.json(memberships);
  });

  router.put(
    "/admin/users/:userId/company-access",
    validate(updateUserCompanyAccessSchema),
    async (req, res) => {
      await assertInstanceAdmin(req);
      const userId = req.params.userId as string;
      const previous = await access.listUserCompanyAccess(userId);
      const nextCompanyIds: string[] = req.body.companyIds ?? [];
      const memberships = await access.setUserCompanyAccess(userId, nextCompanyIds);
      const affectedCompanyIds = new Set<string>([
        ...previous.map((m) => m.companyId),
        ...nextCompanyIds,
      ]);
      for (const companyId of affectedCompanyIds) {
        await logActivity(db, {
          companyId,
          actorType: "user",
          actorId: req.actor.userId ?? "board",
          action: "user.company_access_updated",
          entityType: "user",
          entityId: userId,
          details: {
            targetUserId: userId,
            granted: nextCompanyIds.includes(companyId),
          },
        });
      }
      res.json(memberships);
    }
  );

  router.use(accessPermissionGroupRoutes({ db, access, assertCompanyPermission }));

  return router;
}
