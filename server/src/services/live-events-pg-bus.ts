import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { getDbConnectionUrl, type Db } from "@paperclipai/db";
import type { LiveEvent } from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";
import { deliverRemoteLiveEvent, registerLiveEventTransport } from "./live-events.js";

export const DEFAULT_LIVE_EVENTS_PG_CHANNEL = "paperclip_live_events";
export const MAX_PG_NOTIFY_PAYLOAD_BYTES = 7500;

const CHANNEL_NAME_RE = /^[a-z_][a-z0-9_]{0,62}$/;

interface PgListenHandle {
  unlisten(): Promise<void>;
}

interface PgBusClient {
  listen(channel: string, onnotify: (payload: string) => void): Promise<PgListenHandle>;
  notify(channel: string, payload: string): Promise<unknown>;
  end(options?: { timeout?: number }): Promise<void>;
}

const serverRequire = createRequire(import.meta.url);
const dbRequire = createRequire(serverRequire.resolve("@paperclipai/db"));
const createPgClient = dbRequire("postgres") as (
  connectionString: string,
  options?: { max?: number; onnotice?: () => void },
) => PgBusClient;

export function isLiveEventsPgNotifyEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env.PAPERCLIP_LIVE_EVENTS_PG_NOTIFY ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true";
}

export function resolveLiveEventsPgChannel(raw?: string): string {
  const trimmed = (raw ?? "").trim();
  return CHANNEL_NAME_RE.test(trimmed) ? trimmed : DEFAULT_LIVE_EVENTS_PG_CHANNEL;
}

function parseRemoteEnvelope(raw: string): { originId: string; event: LiveEvent } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  if (obj.v !== 1 || typeof obj.originId !== "string" || obj.originId.length === 0) return null;
  const ev = obj.event;
  if (!ev || typeof ev !== "object" || Array.isArray(ev)) return null;
  const evObj = ev as Record<string, unknown>;
  if (
    typeof evObj.companyId !== "string" ||
    typeof evObj.type !== "string" ||
    typeof evObj.createdAt !== "string" ||
    !evObj.payload ||
    typeof evObj.payload !== "object" ||
    Array.isArray(evObj.payload)
  ) {
    return null;
  }
  return { originId: obj.originId, event: ev as LiveEvent };
}

/** Starts a dedicated PostgreSQL LISTEN/NOTIFY relay for cross-instance live events. */
export async function startLiveEventsPgBus(opts: {
  connectionString: string;
  channelName?: string;
  instanceId?: string;
  onRemoteEvent?: (event: LiveEvent) => void;
  registerTransport?: typeof registerLiveEventTransport;
  logger?: Pick<typeof logger, "info" | "warn" | "error">;
}) {
  const channel = resolveLiveEventsPgChannel(
    opts.channelName ?? process.env.PAPERCLIP_LIVE_EVENTS_PG_CHANNEL,
  );
  const originId = opts.instanceId ?? randomUUID();
  const log = opts.logger ?? logger;
  const onRemoteEvent = opts.onRemoteEvent ?? deliverRemoteLiveEvent;
  const registerTransport = opts.registerTransport ?? registerLiveEventTransport;
  const sql = createPgClient(opts.connectionString, { max: 1, onnotice: () => {} });

  let listenHandle: PgListenHandle;
  try {
    listenHandle = await sql.listen(channel, (payload) => {
      const envelope = parseRemoteEnvelope(payload);
      if (!envelope || envelope.originId === originId) return;
      onRemoteEvent(envelope.event);
    });
  } catch (err) {
    await sql.end({ timeout: 2 }).catch(() => {});
    throw err;
  }

  const unregister = registerTransport((event) => {
    const raw = JSON.stringify({ v: 1, originId, event });
    if (Buffer.byteLength(raw, "utf8") > MAX_PG_NOTIFY_PAYLOAD_BYTES) {
      log.warn(
        { channel, eventType: event.type, bytes: Buffer.byteLength(raw, "utf8") },
        "skipping pg live-event notify exceeding max bytes",
      );
      return;
    }
    void sql.notify(channel, raw).catch((err) => {
      log.warn({ err, channel }, "failed to publish pg live-event notify");
    });
  });

  log.info({ channel, originId }, "started live-events pg bus");

  return {
    channel,
    originId,
    stop: async () => {
      unregister();
      await listenHandle.unlisten().catch(() => {});
      await sql.end({ timeout: 2 }).catch(() => {});
    },
  };
}

/** Starts the PG live-events bus only when PAPERCLIP_LIVE_EVENTS_PG_NOTIFY is explicitly enabled. */
export function maybeStartLiveEventsPgBus(db: Db): (() => Promise<void>) | null {
  if (!isLiveEventsPgNotifyEnabled()) return null;
  const connectionString = getDbConnectionUrl(db);
  if (!connectionString) {
    logger.warn("PAPERCLIP_LIVE_EVENTS_PG_NOTIFY enabled but database connection URL is unavailable");
    return null;
  }

  let stopped = false;
  let activeBus: { stop: () => Promise<void> } | null = null;
  const startPromise = startLiveEventsPgBus({ connectionString })
    .then(async (bus) => {
      if (stopped) {
        await bus.stop();
        return;
      }
      activeBus = bus;
    })
    .catch((err) => {
      logger.warn({ err }, "failed to start live-events pg bus");
    });

  return async () => {
    stopped = true;
    await startPromise;
    if (activeBus) {
      await activeBus.stop();
      activeBus = null;
    }
  };
}
