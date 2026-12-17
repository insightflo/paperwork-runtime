/**
 * Advanced tab (CLI command, working directory, legacy bootstrap prompt, extra args,
 * environment variables, timeout/grace) of AgentConfigForm's 4-tab layout.
 * Extracted from AgentConfigForm.tsx (Wave B-3C); rendering behaviour is unchanged.
 */
import { FolderOpen } from "lucide-react";
import { cn } from "../lib/utils";
import type { CompanySecret, EnvBinding } from "@paperwork/shared";
import type { CreateConfigValues } from "@paperwork/adapter-utils";
import type { AdapterConfigFieldsProps } from "../adapters/types";
import { Field, DraftInput, DraftNumberInput, help } from "./agent-config-primitives";
import { ClaudeLocalAdvancedFields } from "../adapters/claude-local/config-fields";
import { CommandCodeLocalAdvancedFields } from "../adapters/commandcode-local/config-fields";
import { MarkdownEditor } from "./MarkdownEditor";
import { ChoosePathButton } from "./PathInstructionsModal";
import { EnvVarEditor } from "./agent-config-form-fields";
import { EMPTY_ENV, formatArgList, parseCommaArgs, tactileInputClass } from "./agent-config-overlay";

type AgentConfigAdvancedTabProps = {
  /** "cards" renders panels without border-b dividers (settings pages); "inline" uses dividers. */
  cards: boolean;
  isCreate: boolean;
  isLocal: boolean;
  adapterType: string;
  config: Record<string, unknown>;
  /** Create mode: raw form values + setter (null in edit mode). */
  val: CreateConfigValues | null;
  set: ((patch: Partial<CreateConfigValues>) => void) | null;
  /** Edit mode: overlay read/mark scoped to the adapterConfig group. */
  eff: <T>(group: "adapterConfig", field: string, original: T) => T;
  mark: (group: "adapterConfig", field: string, value: unknown) => void;
  showLegacyWorkingDirectoryField: boolean;
  availableSecrets: CompanySecret[];
  onCreateSecret: (name: string, value: string) => Promise<CompanySecret>;
  /** Uploads an image asset for a namespace; returns the served content path. */
  uploadImage: (file: File, namespace: string) => Promise<string>;
  /** Edit mode: agent id used for asset namespaces; null in create mode. */
  agentId: string | null;
  /** Props spread into adapter-specific advanced field components. */
  adapterFieldProps: AdapterConfigFieldsProps;
};

export function AgentConfigAdvancedTab({
  cards,
  isCreate,
  isLocal,
  adapterType,
  config,
  val,
  set,
  eff,
  mark,
  showLegacyWorkingDirectoryField,
  availableSecrets,
  onCreateSecret,
  uploadImage,
  agentId,
  adapterFieldProps,
}: AgentConfigAdvancedTabProps) {
  return (
    <div
      role="tabpanel"
      id="agent-tabpanel-advanced"
      aria-labelledby="agent-tab-advanced"
      tabIndex={0}
      className={cn(!cards && "border-b border-slate-200/80 dark:border-white/[0.07]")}
    >
      {isLocal && (
        <div className={cn("space-y-3", !cards && "px-4 py-3")}>
          <Field label="Command" hint={help.localCommand}>
            <DraftInput
              value={
                isCreate
                  ? val!.command
                  : eff("adapterConfig", "command", String(config.command ?? ""))
              }
              onCommit={(v) =>
                isCreate
                  ? set!({ command: v })
                  : mark("adapterConfig", "command", v || undefined)
              }
              immediate
              className={tactileInputClass}
              aria-label="Adapter command"
              placeholder={
                adapterType === "codex_local"
                  ? "codex"
                  : adapterType === "commandcode_local"
                    ? "cmd"
                    : adapterType === "pi_local"
                      ? "pi"
                      : adapterType === "devin_local"
                        ? "devin"
                        : "claude"
              }
            />
          </Field>
          {showLegacyWorkingDirectoryField && (
            <Field label="Working directory (deprecated)" hint={help.cwd}>
              <div className="flex items-center gap-2 rounded-md border border-slate-200/90 bg-white px-2.5 py-1.5 text-slate-900 shadow-[inset_0_1px_0_rgba(255,255,255,0.85)] dark:border-white/[0.1] dark:bg-[#090c12] dark:text-[#eef2f8] dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.04)]">
                <FolderOpen className="h-3.5 w-3.5 shrink-0 text-slate-400 dark:text-[#627089]" />
                <DraftInput
                  value={
                    isCreate
                      ? val!.cwd
                      : eff("adapterConfig", "cwd", String(config.cwd ?? ""))
                  }
                  onCommit={(v) =>
                    isCreate
                      ? set!({ cwd: v })
                      : mark("adapterConfig", "cwd", v || undefined)
                  }
                  immediate
                  className="w-full bg-transparent font-mono text-sm outline-none placeholder:text-slate-400 dark:placeholder:text-[#627089]"
                  aria-label="Working directory"
                  placeholder="/path/to/project"
                />
                <ChoosePathButton />
              </div>
            </Field>
          )}
          {!isCreate && typeof config.bootstrapPromptTemplate === "string" && config.bootstrapPromptTemplate && (
            <>
              <Field label="Bootstrap prompt (legacy)" hint={help.bootstrapPrompt}>
                <MarkdownEditor
                  value={eff(
                    "adapterConfig",
                    "bootstrapPromptTemplate",
                    String(config.bootstrapPromptTemplate ?? ""),
                  )}
                  onChange={(v) =>
                    mark("adapterConfig", "bootstrapPromptTemplate", v || undefined)
                  }
                  placeholder="Optional initial setup prompt for the first run"
                  contentClassName="min-h-[44px] text-sm font-mono"
                  imageUploadHandler={async (file) => {
                    const namespace = `agents/${agentId}/bootstrap-prompt`;
                    return uploadImage(file, namespace);
                  }}
                />
              </Field>
              <div className="rounded-[10px] border border-amber-600/25 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-[#f59e0b]/35 dark:bg-[#f59e0b]/10 dark:text-[#f59e0b]">
                Bootstrap prompt is legacy and will be removed in a future release. Consider moving this content into the agent&apos;s prompt template or instructions file instead.
              </div>
            </>
          )}
          {adapterType === "claude_local" && (
            <ClaudeLocalAdvancedFields {...adapterFieldProps} />
          )}
          {adapterType === "commandcode_local" && (
            <CommandCodeLocalAdvancedFields {...adapterFieldProps} />
          )}
          <Field label="Extra args (comma-separated)" hint={help.extraArgs}>
            <DraftInput
              value={
                isCreate
                  ? val!.extraArgs
                  : eff("adapterConfig", "extraArgs", formatArgList(config.extraArgs))
              }
              onCommit={(v) =>
                isCreate
                  ? set!({ extraArgs: v })
                  : mark("adapterConfig", "extraArgs", v ? parseCommaArgs(v) : undefined)
              }
              immediate
              className={tactileInputClass}
              aria-label="Extra CLI arguments"
              placeholder="e.g. --verbose, --foo=bar"
            />
          </Field>
          <Field label="Environment variables" hint={help.envVars}>
            <EnvVarEditor
              value={
                isCreate
                  ? ((val!.envBindings ?? EMPTY_ENV) as Record<string, EnvBinding>)
                  : ((eff("adapterConfig", "env", (config.env ?? EMPTY_ENV) as Record<string, EnvBinding>))
                  )
              }
              secrets={availableSecrets}
              onCreateSecret={onCreateSecret}
              onChange={(env) =>
                isCreate
                  ? set!({ envBindings: env ?? {}, envVars: "" })
                  : mark("adapterConfig", "env", env ?? {})
              }
            />
          </Field>
          {/* Edit-only: timeout + grace period */}
          {!isCreate && (
            <>
              <Field label="Timeout (sec)" hint={help.timeoutSec}>
                <DraftNumberInput
                  value={eff(
                    "adapterConfig",
                    "timeoutSec",
                    Number(config.timeoutSec ?? 0),
                  )}
                  onCommit={(v) => mark("adapterConfig", "timeoutSec", v)}
                  immediate
                  className={tactileInputClass}
                  aria-label="Timeout in seconds"
                />
              </Field>
              <Field label="Interrupt grace period (sec)" hint={help.graceSec}>
                <DraftNumberInput
                  value={eff(
                    "adapterConfig",
                    "graceSec",
                    Number(config.graceSec ?? 15),
                  )}
                  onCommit={(v) => mark("adapterConfig", "graceSec", v)}
                  immediate
                  className={tactileInputClass}
                  aria-label="Interrupt grace period in seconds"
                />
              </Field>
            </>
          )}
        </div>
      )}
    </div>
  );
}
