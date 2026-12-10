import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "./client";
import { enterpriseBotsApi } from "./enterprise-bots";
import {
  buildCreateBotPayload, decideApprovalWithNote, deleteTeam, restoreBot, rotateBotInboundToken,
} from "./enterprise-bots-admin";

const FROZEN_CREATE_BOT_KEYS = new Set([
  "kind", "name", "ownerUserId", "teamId", "agentId",
  "callableBy", "webhookUrl", "tokenSecretId", "mintInboundToken", "capabilities",
]);
const FROZEN_CAPABILITY_KEYS = new Set(["capabilityKey", "callableBy", "dataScope", "requiresApproval"]);

afterEach(() => { vi.restoreAllMocks(); });

describe("enterprise-bots-admin (Bot-10R R05 strict contract)", () => {
  it("buildCreateBotPayload emits only frozen .strict() keys, maps apiSecretId->tokenSecretId, and normalizes capabilities", () => {
    const payload = buildCreateBotPayload({
      name: "  Release Helper  ",
      kind: "team",
      callableBy: "team",
      dataScope: "company",
      teamId: "11111111-1111-4111-8111-111111111111",
      agentId: "22222222-2222-4222-8222-222222222222",
      webhookUrl: " https://bots.example.com/hook ",
      apiSecretId: "33333333-3333-4333-8333-333333333333",
      capabilities: [" deploy.check ", "", "logs.read"],
    });

    for (const key of Object.keys(payload)) {
      expect(FROZEN_CREATE_BOT_KEYS.has(key), `unexpected top-level key: ${key}`).toBe(true);
    }
    expect(payload).not.toHaveProperty("dataScope");
    expect(payload).not.toHaveProperty("apiSecretId");
    expect(payload).toEqual({
      kind: "team",
      name: "Release Helper",
      callableBy: "team",
      teamId: "11111111-1111-4111-8111-111111111111",
      agentId: "22222222-2222-4222-8222-222222222222",
      webhookUrl: "https://bots.example.com/hook",
      tokenSecretId: "33333333-3333-4333-8333-333333333333",
      capabilities: [
        { capabilityKey: "deploy.check", callableBy: "team", dataScope: "company", requiresApproval: false },
        { capabilityKey: "logs.read", callableBy: "team", dataScope: "company", requiresApproval: false },
      ],
    });
    for (const cap of payload.capabilities ?? []) {
      for (const key of Object.keys(cap)) {
        expect(FROZEN_CAPABILITY_KEYS.has(key), `unexpected capability key: ${key}`).toBe(true);
      }
    }
  });

  it("omits empty tokenSecretId/agentId and preserves explicit capability object rules", () => {
    const payload = buildCreateBotPayload({
      name: "Ops Bot",
      kind: "company",
      callableBy: "company",
      apiSecretId: "   ",
      agentId: "",
      capabilities: [{ capabilityKey: "web.search", callableBy: "team", dataScope: "self", requiresApproval: true }],
    });

    expect(payload).not.toHaveProperty("tokenSecretId");
    expect(payload).not.toHaveProperty("agentId");
    expect(payload.capabilities).toEqual([
      { capabilityKey: "web.search", callableBy: "team", dataScope: "self", requiresApproval: true },
    ]);
  });

  it("enterpriseBotsApi.createBot sends strict payload without disallowed dataScope or apiSecretId", async () => {
    const postSpy = vi.spyOn(api, "post").mockResolvedValue({
      bot: { id: "b1", name: "Audit Bot", kind: "company", status: "active", callableBy: "company" },
      inboundToken: "pcp_bot_123",
    });

    await enterpriseBotsApi.createBot("co-1", {
      name: "Audit Bot", kind: "company", callableBy: "company",
      dataScope: "team", apiSecretId: "sec-1", capabilities: ["audit.read"],
    });

    expect(postSpy).toHaveBeenCalledWith("/enterprise-bots/companies/co-1/bots", {
      kind: "company", name: "Audit Bot", callableBy: "company", tokenSecretId: "sec-1",
      capabilities: [{ capabilityKey: "audit.read", callableBy: "company", dataScope: "team", requiresApproval: false }],
    });
  });

  it("rotateBotInboundToken patches rotateInboundToken: true", async () => {
    const patchSpy = vi.spyOn(api, "patch").mockResolvedValue({
      bot: { id: "b1", name: "Bot", kind: "company", status: "active", callableBy: "company" },
      inboundToken: "pcp_bot_rotated",
    });
    const res = await rotateBotInboundToken("co-1", "bot-1");
    expect(patchSpy).toHaveBeenCalledWith("/enterprise-bots/companies/co-1/bots/bot-1", { rotateInboundToken: true });
    expect(res.inboundToken).toBe("pcp_bot_rotated");
  });

  it("restoreBot calls the frozen bot-proactive restore endpoint", async () => {
    const postSpy = vi.spyOn(api, "post").mockResolvedValue({ id: "bot-1", status: "active" });
    await restoreBot("co-1", "bot-1");
    expect(postSpy).toHaveBeenCalledWith("/companies/co-1/enterprise-bots/bots/bot-1/restore", {});
  });

  it("deleteTeam sends DELETE to the company team endpoint", async () => {
    const deleteSpy = vi.spyOn(api, "delete").mockResolvedValue({ deleted: true, teamId: "team-1" });
    await deleteTeam("co-1", "team-1");
    expect(deleteSpy).toHaveBeenCalledWith("/enterprise-bots/companies/co-1/teams/team-1");
  });

  it("decideApprovalWithNote sends strict { decision, note? } and omits blank notes", async () => {
    const postSpy = vi.spyOn(api, "post").mockResolvedValue({ ok: true, decision: "approved" });

    await decideApprovalWithNote("co-1", "apr-1", "approved", "  Verified by owner  ");
    expect(postSpy).toHaveBeenNthCalledWith(1, "/enterprise-bots/companies/co-1/approvals/apr-1/decision", {
      decision: "approve", note: "Verified by owner",
    });

    await decideApprovalWithNote("co-1", "apr-2", "deny", "   ");
    expect(postSpy).toHaveBeenNthCalledWith(2, "/enterprise-bots/companies/co-1/approvals/apr-2/decision", {
      decision: "deny",
    });
  });
});
