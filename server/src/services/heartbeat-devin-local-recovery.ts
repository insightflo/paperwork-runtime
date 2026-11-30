import type { agents, heartbeatRuns } from "@paperclipai/db";
import { enqueueAdapterFallbackRun, type HeartbeatRetryEnqueueDeps } from "./heartbeat-retry-enqueue.js";
import type { resolveDevinLocalRoutingRecovery } from "./heartbeat-adapter-routing.js";

type DevinLocalRoutingRecovery = NonNullable<ReturnType<typeof resolveDevinLocalRoutingRecovery>>;

export async function enqueueDevinLocalRoutingRecoveryFallback(input: {
  deps: HeartbeatRetryEnqueueDeps;
  run: typeof heartbeatRuns.$inferSelect;
  agent: typeof agents.$inferSelect;
  seq: number;
  recovery: DevinLocalRoutingRecovery;
  errorMessage?: string | null;
  exitCode?: number | null;
}) {
  const fallbackRun = await enqueueAdapterFallbackRun(input.deps, input.run, input.agent, new Date(), {
    fallbackAdapterType: input.recovery.fallbackAdapterType,
    fallbackReason: "devin_local_routing_failed",
  });
  await input.deps.appendRunEvent(input.run, input.seq, {
    eventType: "lifecycle",
    stream: "system",
    level: "warn",
    message: `Run failed — queued routed-primary fallback ${fallbackRun?.id ?? ""}`.trim(),
    payload: {
      ...(input.exitCode !== undefined ? { exitCode: input.exitCode } : {}),
      errorMessage: input.errorMessage ?? null,
      fallbackRunId: fallbackRun?.id ?? null,
      routedFromAdapterType: input.recovery.routedFromAdapterType,
      routingReason: input.recovery.routingReason,
    },
  });
  return fallbackRun;
}
