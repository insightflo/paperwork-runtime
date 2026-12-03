import type { AdapterModel } from "@paperclipai/adapter-utils";
import { asString } from "@paperclipai/adapter-utils/server-utils";
import { listAdapterModels } from "../adapters/registry.js";

export type AdapterModelListFn = (
  adapterType: string,
  provider?: string,
) => Promise<AdapterModel[]>;

export interface PreflightAdapterModelInput {
  adapterType: string;
  config: Record<string, unknown>;
  provider?: string;
  requireModel?: boolean;
  listModels?: AdapterModelListFn;
}

export type PreflightAdapterModelReason =
  | "model_missing"
  | "no_models_available"
  | "model_unavailable";

export interface PreflightAdapterModelResult {
  ok: boolean;
  model: string | null;
  reason?: PreflightAdapterModelReason;
  errorMessage?: string;
  availableModels?: string[];
}

function parseProviderFromModel(model: string): string | undefined {
  const slashIndex = model.indexOf("/");
  if (slashIndex <= 0) return undefined;
  return model.slice(0, slashIndex).trim() || undefined;
}

/**
 * Runtime pre-dispatch model availability check backed by `registry.listAdapterModels()`.
 * Keeps CLI model discovery off adapter hot loops and enforces explicit availability for
 * adapters that require a configured model (such as `pi_local`).
 */
export async function preflightAdapterModelAvailability(
  input: PreflightAdapterModelInput,
): Promise<PreflightAdapterModelResult> {
  const model = asString(input.config.model, "").trim();
  const requireModel = input.requireModel ?? input.adapterType === "pi_local";

  if (!model) {
    if (requireModel) {
      return {
        ok: false,
        model: null,
        reason: "model_missing",
        errorMessage: `${input.adapterType} requires \`adapterConfig.model\` to be configured.`,
      };
    }
    return { ok: true, model: null };
  }

  const listModels = input.listModels ?? listAdapterModels;
  const provider = input.provider ?? parseProviderFromModel(model);
  const models = await listModels(input.adapterType, provider);

  if (models.length === 0) {
    if (requireModel) {
      return {
        ok: false,
        model,
        reason: "no_models_available",
        errorMessage: `${input.adapterType} returned no available models. Verify provider auth and model configuration.`,
        availableModels: [],
      };
    }
    return { ok: true, model, availableModels: [] };
  }

  if (!models.some((entry) => entry.id === model)) {
    const sample = models.slice(0, 12).map((entry) => entry.id).join(", ");
    return {
      ok: false,
      model,
      reason: "model_unavailable",
      errorMessage: `Configured ${input.adapterType} model is unavailable: ${model}. Available models: ${sample}${models.length > 12 ? ", ..." : ""}`,
      availableModels: models.map((entry) => entry.id),
    };
  }

  return {
    ok: true,
    model,
    availableModels: models.map((entry) => entry.id),
  };
}

/** Assert model preflight and throw an explicit Error when unavailable. */
export async function assertAdapterModelPreflight(
  input: PreflightAdapterModelInput,
): Promise<PreflightAdapterModelResult> {
  const result = await preflightAdapterModelAvailability(input);
  if (!result.ok) {
    throw new Error(result.errorMessage ?? `Model preflight failed for ${input.adapterType}`);
  }
  return result;
}
