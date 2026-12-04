import type { CLIAdapterModule } from "@paperwork/adapter-utils";
import { printClaudeStreamEvent } from "@paperwork/adapter-claude-local/cli";
import { printCodexStreamEvent } from "@paperwork/adapter-codex-local/cli";
import { printPiStreamEvent } from "@paperwork/adapter-pi-local/cli";
import { printCommandCodeStreamEvent } from "@paperwork/adapter-commandcode-local/cli";
import { processCLIAdapter } from "./process/index.js";
import { httpCLIAdapter } from "./http/index.js";

const claudeLocalCLIAdapter: CLIAdapterModule = {
  type: "claude_local",
  formatStdoutEvent: printClaudeStreamEvent,
};

const codexLocalCLIAdapter: CLIAdapterModule = {
  type: "codex_local",
  formatStdoutEvent: printCodexStreamEvent,
};

const piLocalCLIAdapter: CLIAdapterModule = {
  type: "pi_local",
  formatStdoutEvent: printPiStreamEvent,
};
const commandCodeLocalCLIAdapter: CLIAdapterModule = {
  type: "commandcode_local",
  formatStdoutEvent: printCommandCodeStreamEvent,
};

const adaptersByType = new Map<string, CLIAdapterModule>(
  [
    claudeLocalCLIAdapter,
    codexLocalCLIAdapter,
    piLocalCLIAdapter,
    commandCodeLocalCLIAdapter,
    processCLIAdapter,
    httpCLIAdapter,
  ].map((a) => [a.type, a]),
);

export function getCLIAdapter(type: string): CLIAdapterModule {
  return adaptersByType.get(type) ?? processCLIAdapter;
}
