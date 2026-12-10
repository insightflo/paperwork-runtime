import type { CreateConfigValues } from "@paperwork/adapter-utils";
import {
  DEFAULT_CODEX_LOCAL_BYPASS_APPROVALS_AND_SANDBOX,
  DEFAULT_CODEX_LOCAL_MODEL,
} from "@paperwork/adapter-codex-local";
import {
  DEFAULT_COMMANDCODE_LOCAL_COMMAND,
  DEFAULT_COMMANDCODE_LOCAL_MODEL,
} from "@paperwork/adapter-commandcode-local";
import { defaultCreateValues } from "../../agent-config-defaults";

export type WizardStep = 1 | 2 | 3 | 4;
export type WizardAdapterType =
  | "claude_local"
  | "codex_local"
  | "pi_local"
  | "devin_local"
  | "commandcode_local";

export const DEFAULT_DEVIN_LOCAL_MODEL = "swe-2-flash-medium";
export const WIZARD_LOCAL_ADAPTER_TYPES: readonly WizardAdapterType[] = [
  "claude_local",
  "codex_local",
  "pi_local",
  "devin_local",
  "commandcode_local",
] as const;

export interface WizardAdapterAuthHint {
  readonly prefix: string;
  readonly primaryCmd: string;
  readonly middle?: string;
  readonly secondaryCmd?: string;
  readonly suffix: string;
}

export interface WizardAdapterPreset {
  readonly type: WizardAdapterType;
  readonly defaultCommand: string;
  readonly defaultModel: string;
  readonly dangerouslySkipPermissions: boolean;
  readonly dangerouslyBypassSandbox: boolean;
  readonly buildDebugCommand: (effectiveCommand: string) => string;
  readonly authHint: WizardAdapterAuthHint;
}

const DEFAULT_BYPASS_SANDBOX = defaultCreateValues.dangerouslyBypassSandbox;

export const WIZARD_ADAPTER_PRESETS: Record<WizardAdapterType, WizardAdapterPreset> = {
  claude_local: {
    type: "claude_local",
    defaultCommand: "claude",
    defaultModel: "",
    dangerouslySkipPermissions: true,
    dangerouslyBypassSandbox: DEFAULT_BYPASS_SANDBOX,
    buildDebugCommand: (cmd) => `${cmd} --print - --output-format stream-json --verbose`,
    authHint: { prefix: "If login is required, run ", primaryCmd: "claude login", suffix: " and retry." },
  },
  codex_local: {
    type: "codex_local",
    defaultCommand: "codex",
    defaultModel: DEFAULT_CODEX_LOCAL_MODEL,
    dangerouslySkipPermissions: false,
    dangerouslyBypassSandbox: DEFAULT_CODEX_LOCAL_BYPASS_APPROVALS_AND_SANDBOX,
    buildDebugCommand: (cmd) => `${cmd} exec --json -`,
    authHint: { prefix: "If auth fails, set ", primaryCmd: "OPENAI_API_KEY", middle: " in env or run ", secondaryCmd: "codex login", suffix: "." },
  },
  pi_local: {
    type: "pi_local",
    defaultCommand: "pi",
    defaultModel: "",
    dangerouslySkipPermissions: false,
    dangerouslyBypassSandbox: DEFAULT_BYPASS_SANDBOX,
    buildDebugCommand: (cmd) => `${cmd} -p "Respond with hello." --mode json`,
    authHint: { prefix: "If auth fails, run ", primaryCmd: "pi --list-models", suffix: " and verify provider authentication." },
  },
  devin_local: {
    type: "devin_local",
    defaultCommand: "devin",
    defaultModel: DEFAULT_DEVIN_LOCAL_MODEL,
    dangerouslySkipPermissions: false,
    dangerouslyBypassSandbox: DEFAULT_BYPASS_SANDBOX,
    buildDebugCommand: (cmd) => `${cmd} -p "Respond with hello."`,
    authHint: { prefix: "If login is required, run ", primaryCmd: "devin auth login", middle: " and verify the local CLI with ", secondaryCmd: "devin doctor", suffix: "." },
  },
  commandcode_local: {
    type: "commandcode_local",
    defaultCommand: DEFAULT_COMMANDCODE_LOCAL_COMMAND,
    defaultModel: DEFAULT_COMMANDCODE_LOCAL_MODEL,
    dangerouslySkipPermissions: false,
    dangerouslyBypassSandbox: DEFAULT_BYPASS_SANDBOX,
    buildDebugCommand: (cmd) => `${cmd} -p "Respond with hello." --output-format json`,
    authHint: { prefix: "If login is required, run ", primaryCmd: "cmd login", middle: " and verify credits with ", secondaryCmd: "cmd status", suffix: " (or run cmd --list-models)." },
  },
};

export function isWizardLocalAdapter(value: string): value is WizardAdapterType {
  return Object.prototype.hasOwnProperty.call(WIZARD_ADAPTER_PRESETS, value);
}

export function getAdapterPreset(adapterType: WizardAdapterType): WizardAdapterPreset {
  return WIZARD_ADAPTER_PRESETS[adapterType];
}

export function getDefaultModelForAdapter(adapterType: WizardAdapterType): string {
  return WIZARD_ADAPTER_PRESETS[adapterType].defaultModel;
}

export function resolveEffectiveAdapterCommand(adapterType: WizardAdapterType, customCommand: string): string {
  return customCommand.trim() || WIZARD_ADAPTER_PRESETS[adapterType].defaultCommand;
}

export function buildWizardCreateValues(params: {
  adapterType: WizardAdapterType;
  model: string;
  command: string;
  args: string;
}): CreateConfigValues {
  const preset = WIZARD_ADAPTER_PRESETS[params.adapterType];
  return {
    ...defaultCreateValues,
    adapterType: params.adapterType,
    model: params.model || preset.defaultModel,
    command: params.command,
    args: params.args,
    dangerouslySkipPermissions: preset.dangerouslySkipPermissions,
    dangerouslyBypassSandbox: preset.dangerouslyBypassSandbox,
  };
}

export function withUnsetAnthropicApiKey(config: Record<string, unknown>): Record<string, unknown> {
  const existingEnv = config.env;
  const env =
    typeof existingEnv === "object" && existingEnv !== null && !Array.isArray(existingEnv)
      ? { ...(existingEnv as Record<string, unknown>) }
      : {};
  env.ANTHROPIC_API_KEY = { type: "plain", value: "" };
  return { ...config, env };
}
