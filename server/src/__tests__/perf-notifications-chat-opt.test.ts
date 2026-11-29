import { beforeEach, describe, expect, it, vi } from "vitest";
import { collabChannels, collabThreads, type Db } from "@paperclipai/db";

const channelMocks = vi.hoisted(() => ({
  getChannelRegistry: vi.fn(),
  getChatId: vi.fn(),
  loggerWarn: vi.fn(),
}));

vi.mock("../channel/index.js", () => ({
  getChannelRegistry: channelMocks.getChannelRegistry,
}));

vi.mock("../channel/telegram/outbound.js", () => ({
  getChatId: channelMocks.getChatId,
}));

vi.mock("../services/alert-rules.js", () => ({
  getAlertRules: vi.fn(() => ({
    recordSrbFailure: vi.fn(),
    recordSrbSuccess: vi.fn(),
  })),
}));

vi.mock("../middleware/logger.js", () => ({
  logger: {
    debug: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warn: channelMocks.loggerWarn,
  },
}));

import { broadcastAlert } from "../channel/telegram/alerts.js";
import { collabChannelsService } from "../services/collab-channels.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function queryRows<T>(promise: Promise<T[]>) {
  return Object.assign(promise, { limit: () => promise });
}

describe("telegram alert fanout performance", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("starts every active company send before waiting for the first one", async () => {
    const first = deferred<void>();
    const second = deferred<void>();
    const firstSender = vi.fn(() => first.promise);
    const secondSender = vi.fn(() => second.promise);
    const senders = new Map<string, typeof firstSender>([
      ["company-a", firstSender],
      ["company-b", secondSender],
    ]);

    channelMocks.getChannelRegistry.mockReturnValue({
      getActiveCompanyIds: () => ["company-a", "company-b"],
      getTelegramSender: (companyId: string) => senders.get(companyId),
    });
    channelMocks.getChatId.mockImplementation((companyId: string) => (
      companyId === "company-a" ? 101 : 202
    ));

    const pending = broadcastAlert("operator alert");

    expect(firstSender).toHaveBeenCalledWith(101, "operator alert");
    expect(secondSender).toHaveBeenCalledWith(202, "operator alert");

    first.resolve();
    second.resolve();
    await pending;
  });

  it("keeps one company's failed send from blocking another company's send", async () => {
    const first = deferred<void>();
    const second = deferred<void>();
    const firstSender = vi.fn(() => first.promise);
    const secondSender = vi.fn(() => second.promise);
    const senders = new Map<string, typeof firstSender>([
      ["company-a", firstSender],
      ["company-b", secondSender],
    ]);

    channelMocks.getChannelRegistry.mockReturnValue({
      getActiveCompanyIds: () => ["company-a", "company-b"],
      getTelegramSender: (companyId: string) => senders.get(companyId),
    });
    channelMocks.getChatId.mockImplementation((companyId: string) => (
      companyId === "company-a" ? 101 : 202
    ));

    const pending = broadcastAlert("operator alert");
    expect(secondSender).toHaveBeenCalled();

    first.reject(new Error("telegram unavailable"));
    second.resolve();
    await expect(pending).resolves.toBeUndefined();
    expect(channelMocks.loggerWarn).toHaveBeenCalledOnce();
  });
});

describe("collab channel read performance", () => {
  it("overlaps the thread and channel lookups when posting a message", async () => {
    const starts: string[] = [];
    const threadRows = deferred<unknown[]>();
    const channelRows = deferred<unknown[]>();
    const db = {
      select: vi.fn(() => ({
        from(table: unknown) {
          const isThread = table === collabThreads;
          const isChannel = table === collabChannels;
          starts.push(isThread ? "thread" : isChannel ? "channel" : "other");
          return {
            where: () => queryRows(isThread ? threadRows.promise : channelRows.promise),
          };
        },
      })),
    } as unknown as Db;

    const pending = collabChannelsService(db).postMessage("company-1", "channel-1", "thread-1", {
      body: "agent nudge",
      authorType: "agent",
      authorId: "agent-1",
      actionKind: "message",
    });

    expect(starts).toEqual(["thread", "channel"]);

    threadRows.resolve([{
      id: "thread-1",
      status: "paused",
      assignmentCount: 0,
      replyCount: 0,
      ownerAgentId: null,
    }]);
    channelRows.resolve([{
      id: "channel-1",
      memberAgentIds: [],
      leadAgentId: null,
    }]);

    await expect(pending).rejects.toMatchObject({
      status: 409,
      code: "thread_paused_for_approval",
    });
  });
});
