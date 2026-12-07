/**
 * Channel registry — starts and manages channel integrations (Telegram v1).
 * Loads enabled configs, starts long-poll bots, and routes live events outbound.
 */
import { and, eq } from "drizzle-orm";
import { channelConfigs, type Db } from "@paperwork/db";
import { setDefaultAutoSelectFamily } from "node:net";
import { createTelegramBot, loadTelegramBotConfigs, type TelegramSender, type TelegramBot } from "./telegram/bot.js";
import type { TelegramMessage } from "./telegram/types.js";
import { subscribeCompanyLiveEvents } from "../services/live-events.js";
import { logger } from "../middleware/logger.js";
import * as telegramOutbound from "./telegram/outbound.js";

type LiveEventHandler = (event: { type: string; payload?: Record<string, unknown> }) => void;

export class ChannelRegistry {
  private bots: Map<string, TelegramBot> = new Map();
  private unsubscribers: Array<() => void> = [];
  private liveEventHandlers: Map<string, LiveEventHandler> = new Map();
  private companyMutatedEpoch = new Map<string, number>();
  private companyLocks = new Map<string, Promise<void>>();
  private mutationEpoch = 0;
  private db: Db;
  private initialized = false;

  constructor(db: Db) {
    this.db = db;
  }

  getMutationEpoch(): number {
    return this.mutationEpoch;
  }

  /** Serialize mutations for one company while allowing different companies to proceed. */
  private async withCompanyLock<T>(companyId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.companyLocks.get(companyId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const tail = previous.then(() => gate, () => gate);
    this.companyLocks.set(companyId, tail);

    await previous.catch(() => undefined);
    try {
      return await task();
    } finally {
      release();
      if (this.companyLocks.get(companyId) === tail) this.companyLocks.delete(companyId);
    }
  }

  /** Initialize all channels. Safe to call multiple times. */
  async start(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;

    // IPv6-less hosts: sequential connect avoids Happy Eyeballs killing fresh TLS sockets.
    setDefaultAutoSelectFamily(false);

    await this.startTelegramBots();
    this.subscribeToLiveEvents();
    await telegramOutbound.initOutboundNotifier(this.db);

    logger.info({ msg: "Channel registry started" });
  }

  /** Stop all channels gracefully. */
  async stop(): Promise<void> {
    for (const [companyId, bot] of this.bots) {
      try {
        await bot.stop();
        logger.info({ msg: "Telegram bot stopped", companyId });
      } catch (err) {
        logger.warn({ msg: "Error stopping Telegram bot", companyId, error: err });
      }
    }
    this.bots.clear();

    for (const unsub of this.unsubscribers) unsub();
    this.unsubscribers = [];

    this.initialized = false;
    logger.info({ msg: "Channel registry stopped" });
  }

  /** Start Telegram bots for enabled companies, skipping companies mutated after the config snapshot. */
  private async startTelegramBots(): Promise<void> {
    const snapshotEpoch = this.mutationEpoch;
    const configs = await loadTelegramBotConfigs(this.db);

    for (const config of configs) {
      try {
        await this.withCompanyLock(config.companyId, async () => {
          if ((this.companyMutatedEpoch.get(config.companyId) ?? 0) > snapshotEpoch || this.bots.has(config.companyId)) return;
          const bot = await createTelegramBot(
            this.db,
            config.companyId,
            config.botTokenSecretId,
            config.botUsername,
          );
          bot.start((message, ctx) => this.defaultMessageHandler(message, ctx));
          this.bots.set(config.companyId, bot);
          logger.info({ msg: "Telegram bot started", companyId: config.companyId });
        });
      } catch (err) {
        logger.error({ msg: "Failed to start Telegram bot", companyId: config.companyId, error: err });
      }
    }
  }

  /** Subscribe once to live events for outbound notifications. */
  private subscribeToLiveEvents(): void {
    if (this.unsubscribers.length > 0) return;
    const unsub = subscribeCompanyLiveEvents("*", (event) => {
      this.handleLiveEvent(event);
    });
    this.unsubscribers.push(unsub);
  }

  private handleLiveEvent(event: { companyId: string; type: string; payload?: Record<string, unknown> }): void {
    this.liveEventHandlers.get(event.companyId)?.(event);
  }

  /** Register the command handler for a company's bot. */
  registerTelegramHandler(
    companyId: string,
    handler: (message: TelegramMessage, context: { companyId: string; botJwt: string }) => Promise<void>,
  ): void {
    const bot = this.bots.get(companyId);
    if (bot) {
      bot.setHandler(handler);
      logger.info({ msg: "Telegram command handler registered", companyId });
    } else {
      logger.warn({ msg: "No Telegram bot found for company", companyId });
    }
  }

  /** Register an outbound handler; returns false when skipped due to stale startup epoch. */
  registerOutboundHandler(companyId: string, handler: LiveEventHandler, snapshotEpoch?: number): boolean {
    if (snapshotEpoch !== undefined && (this.companyMutatedEpoch.get(companyId) ?? 0) > snapshotEpoch) return false;
    this.liveEventHandlers.set(companyId, handler);
    return true;
  }

  getTelegramSender(companyId: string): TelegramSender | null {
    const bot = this.bots.get(companyId);
    return bot ? bot.sendMessage.bind(bot) : null;
  }

  getActiveCompanyIds(): string[] {
    return Array.from(this.bots.keys());
  }

  private clearOutboundChatId(companyId: string): void {
    if (Object.prototype.hasOwnProperty.call(telegramOutbound, "clearChatId")) {
      telegramOutbound.clearChatId(companyId);
    }
  }

  /** Remove live Telegram state. Caller must already hold the company lock. */
  private async teardownCompanyUnlocked(companyId: string): Promise<boolean> {
    const bot = this.bots.get(companyId);
    const hadHandler = this.liveEventHandlers.delete(companyId);
    const hadBot = this.bots.delete(companyId);
    this.clearOutboundChatId(companyId);

    if (bot) {
      try {
        await bot.stop();
        logger.info({ msg: "Telegram bot disconnected", companyId });
      } catch (err) {
        logger.warn({ msg: "Error disconnecting Telegram bot", companyId, error: err });
      }
    }
    return hadBot || hadHandler;
  }

  /** Disconnect a company's live Telegram bot and outbound handler. */
  async disconnectTelegramCompany(companyId: string): Promise<boolean> {
    return this.withCompanyLock(companyId, async () => {
      this.mutationEpoch += 1;
      this.companyMutatedEpoch.set(companyId, this.mutationEpoch);
      return this.teardownCompanyUnlocked(companyId);
    });
  }

  /** Reconcile live Telegram state with the latest committed channel config row. */
  async syncTelegramCompany(companyId: string): Promise<"connected" | "disconnected"> {
    return this.withCompanyLock(companyId, async () => {
      this.mutationEpoch += 1;
      this.companyMutatedEpoch.set(companyId, this.mutationEpoch);
      await this.teardownCompanyUnlocked(companyId);

      const [row] = await this.db
        .select()
        .from(channelConfigs)
        .where(and(eq(channelConfigs.companyId, companyId), eq(channelConfigs.kind, "telegram")))
        .limit(1);
      if (!row || !row.enabled) return "disconnected";
      const cfg = (row.configJson as { botTokenSecretId?: unknown; botUsername?: unknown; telegramChatId?: unknown } | null) ?? null;
      const botTokenSecretId = typeof cfg?.botTokenSecretId === "string" ? cfg.botTokenSecretId.trim() : "";
      const botUsername = typeof cfg?.botUsername === "string" ? cfg.botUsername.trim() : "";
      if (!botTokenSecretId || !botUsername) {
        logger.warn({ msg: "Telegram channel config missing botUsername or botTokenSecretId, skipping live sync", companyId });
        return "disconnected";
      }

      const bot = await createTelegramBot(this.db, companyId, botTokenSecretId, botUsername);
      try {
        bot.start((message, ctx) => this.defaultMessageHandler(message, ctx));
        this.bots.set(companyId, bot);
        this.subscribeToLiveEvents();
        const { registerTelegramCommands } = await import("./telegram/commands.js");
        registerTelegramCommands(this.db, companyId);
        telegramOutbound.registerOutboundNotifierForCompany(this.db, companyId, cfg?.telegramChatId);
      } catch (err) {
        this.liveEventHandlers.delete(companyId);
        this.bots.delete(companyId);
        this.clearOutboundChatId(companyId);
        try {
          await bot.stop();
        } catch (stopErr) {
          logger.warn({ msg: "Error stopping partial Telegram bot", companyId, error: stopErr });
        }
        throw err;
      }
      return "connected";
    });
  }

  private async defaultMessageHandler(
    message: TelegramMessage,
    context: { companyId: string; botJwt: string },
  ): Promise<void> {
    logger.debug({
      msg: "Telegram inbound message (no handler registered)",
      companyId: context.companyId,
      command: message.command,
      text: message.text,
      chatId: message.chat.id,
    });
  }
}

let registry: ChannelRegistry | null = null;

export function getChannelRegistry(): ChannelRegistry {
  if (!registry) throw new Error("Channel registry not initialized — call createChannelRegistry first");
  return registry;
}

export function getOptionalChannelRegistry(): ChannelRegistry | null {
  return registry;
}

/** Create the global channel registry. Called from app.ts on server startup. */
export function createChannelRegistry(db: Db): ChannelRegistry {
  if (registry) return registry;
  registry = new ChannelRegistry(db);
  return registry;
}
