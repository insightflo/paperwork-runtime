/**
 * Edit-mode overlay (dirty tracking) state and pure config helpers for AgentConfigForm.
 * Extracted from AgentConfigForm.tsx (Wave B-3C); behaviour is unchanged.
 */
import { useState, useEffect, useRef, useCallback } from "react";
import type { Agent, EnvBinding } from "@paperwork/shared";
import { heartbeatWithClampedMaxConcurrentRuns } from "../lib/agent-concurrency";

/** Tactile input styling shared by the form's monospace config inputs (identity/advanced/run policy). */
export const tactileInputClass = "w-full rounded-md border border-slate-200/90 bg-white px-2.5 py-1.5 text-sm font-mono text-slate-900 shadow-[inset_0_1px_0_rgba(255,255,255,0.85)] outline-none transition-[border-color,box-shadow] placeholder:text-slate-400 focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20 dark:border-white/[0.1] dark:bg-[#090c12] dark:text-[#eef2f8] dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.04)] dark:placeholder:text-[#627089] dark:focus:border-[#60a5fa] dark:focus:ring-[#60a5fa]/25";

/** Structural subset of AgentConfigFormProps consumed by the overlay hook; the full form
 *  props type is assignable to it, so the form can pass its props through unchanged. */
export type AgentConfigOverlayProps = {
  onDirtyChange?: (dirty: boolean) => void;
  onSaveActionChange?: (save: (() => void) | null) => void;
  onCancelActionChange?: (cancel: (() => void) | null) => void;
} & (
  | { mode: "create" }
  | {
      mode: "edit";
      agent: Agent;
      onSave: (patch: Record<string, unknown>) => void;
      isSaving?: boolean;
    }
);

/* ---- Edit mode overlay (dirty tracking) ---- */

export interface Overlay {
  identity: Record<string, unknown>;
  adapterType?: string;
  adapterConfig: Record<string, unknown>;
  heartbeat: Record<string, unknown>;
  runtime: Record<string, unknown>;
}

export const emptyOverlay: Overlay = {
  identity: {},
  adapterConfig: {},
  heartbeat: {},
  runtime: {},
};

/** Stable empty object used as fallback for missing env config to avoid new-object-per-render. */
export const EMPTY_ENV: Record<string, EnvBinding> = {};

/** Merge config columns with env merged at the env-key level (server mergeAgentConfig parity). */
export function mergeConfigColumns(adapterConfig: unknown, agentConfig: unknown): Record<string, unknown> {
  const adapter = (adapterConfig ?? {}) as Record<string, unknown>;
  const agent = (agentConfig ?? {}) as Record<string, unknown>;
  const merged = { ...adapter, ...agent };
  const asEnv = (value: unknown): Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const adapterEnv = asEnv(adapter.env);
  const agentEnv = asEnv(agent.env);
  if (Object.keys(adapterEnv).length > 0 || Object.keys(agentEnv).length > 0) {
    merged.env = { ...adapterEnv, ...agentEnv };
  }
  return merged;
}

function isOverlayDirty(o: Overlay): boolean {
  return (
    Object.keys(o.identity).length > 0 ||
    o.adapterType !== undefined ||
    Object.keys(o.adapterConfig).length > 0 ||
    Object.keys(o.heartbeat).length > 0 ||
    Object.keys(o.runtime).length > 0
  );
}

export function parseCommaArgs(value: string): string[] {
  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

export function formatArgList(value: unknown): string {
  if (Array.isArray(value)) {
    return value
      .filter((item): item is string => typeof item === "string")
      .join(", ");
  }
  return typeof value === "string" ? value : "";
}

export function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/* ---- Overlay state hook ---- */

/** Edit-mode overlay state: dirty tracking, effective-value reads, and accumulated patch save. */
export function useAgentConfigOverlay(props: AgentConfigOverlayProps) {
  const { mode } = props;
  const isCreate = mode === "create";

  // ---- Edit mode: overlay for dirty tracking ----
  const [overlay, setOverlay] = useState<Overlay>(emptyOverlay);
  const agentRef = useRef<Agent | null>(null);

  // Clear overlay when agent data refreshes (after save)
  useEffect(() => {
    if (!isCreate) {
      if (agentRef.current !== null && props.agent !== agentRef.current) {
        setOverlay({ ...emptyOverlay });
      }
      agentRef.current = props.agent;
    }
  }, [isCreate, !isCreate ? props.agent : undefined]); // eslint-disable-line react-hooks/exhaustive-deps

  const isDirty = !isCreate && isOverlayDirty(overlay);

  /** Read effective value: overlay if dirty, else original */
  function eff<T>(group: keyof Omit<Overlay, "adapterType">, field: string, original: T): T {
    const o = overlay[group];
    if (field in o) return o[field] as T;
    return original;
  }

  /** Mark field dirty in overlay */
  function mark(group: keyof Omit<Overlay, "adapterType">, field: string, value: unknown) {
    setOverlay((prev) => ({
      ...prev,
      [group]: { ...prev[group], [field]: value },
    }));
  }

  /** Build accumulated patch and send to parent */
  const handleCancel = useCallback(() => {
    setOverlay({ ...emptyOverlay });
  }, []);

  const handleSave = useCallback(() => {
    if (isCreate || !isDirty) return;
    const agent = props.agent;
    const patch: Record<string, unknown> = {};

    if (Object.keys(overlay.identity).length > 0) {
      Object.assign(patch, overlay.identity);
    }
    if (overlay.adapterType !== undefined) {
      patch.adapterType = overlay.adapterType;
      // When adapter type changes, send only the new config — don't merge
      // with old config since old adapter fields are meaningless for the new type
      patch.adapterConfig = overlay.adapterConfig;
    } else if (Object.keys(overlay.adapterConfig).length > 0) {
      const existing = mergeConfigColumns(agent.adapterConfig, agent.agentConfig);
      patch.adapterConfig = { ...existing, ...overlay.adapterConfig };
    }
    if (Object.keys(overlay.heartbeat).length > 0) {
      const existingRc = (agent.runtimeConfig ?? {}) as Record<string, unknown>;
      const existingHb = (existingRc.heartbeat ?? {}) as Record<string, unknown>;
      const mergedHeartbeat = { ...existingHb, ...overlay.heartbeat };
      patch.runtimeConfig = {
        ...existingRc,
        heartbeat: "maxConcurrentRuns" in overlay.heartbeat
          ? heartbeatWithClampedMaxConcurrentRuns(mergedHeartbeat, overlay.heartbeat.maxConcurrentRuns)
          : mergedHeartbeat,
      };
    }
    if (Object.keys(overlay.runtime).length > 0) {
      Object.assign(patch, overlay.runtime);
    }

    props.onSave(patch);
  }, [isCreate, isDirty, overlay, props]);

  useEffect(() => {
    if (!isCreate) {
      props.onDirtyChange?.(isDirty);
      props.onSaveActionChange?.(handleSave);
      props.onCancelActionChange?.(handleCancel);
    }
  }, [isCreate, isDirty, props.onDirtyChange, props.onSaveActionChange, props.onCancelActionChange, handleSave, handleCancel]);

  useEffect(() => {
    if (isCreate) return;
    return () => {
      props.onSaveActionChange?.(null);
      props.onCancelActionChange?.(null);
      props.onDirtyChange?.(false);
    };
  }, [isCreate, props.onDirtyChange, props.onSaveActionChange, props.onCancelActionChange]);

  return { overlay, setOverlay, isDirty, eff, mark, handleSave, handleCancel };
}
