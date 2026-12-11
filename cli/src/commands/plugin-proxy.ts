// cli/src/commands/plugin-proxy.ts
// [파일 목적] `paperwork plugin <command> [args...]` — 서버의 admin 전용 플러그인 CLI 프록시를 호출한다.
import type { Command } from "commander";
import pc from "picocolors";
import {
  describeUnreachableServer,
  fetchPluginCliContributions,
  findDisabledPluginForCommand,
  findPluginCliCommand,
  runPluginCliCommand,
} from "../client/plugin-cli-proxy.js";
import {
  addCommonClientOptions,
  handleCommandError,
  resolveCommandContext,
  type BaseClientOptions,
} from "./client/common.js";

export async function runPluginProxy(commandName: string, args: string[], opts: BaseClientOptions): Promise<number> {
  const ctx = resolveCommandContext(opts, { requireCompany: true });
  const target = { baseUrl: ctx.api.apiBase, companyId: ctx.companyId!, token: ctx.api.apiKey };
  const listed = await fetchPluginCliContributions(target);
  if (listed.outcome === "unreachable") {
    console.error(pc.red(describeUnreachableServer(listed.cause, target.baseUrl, target.token ? [target.token] : [])));
    return 1;
  }
  if (listed.outcome === "unauthorized") {
    console.error(pc.red(`Plugin CLI requires company admin access (HTTP ${listed.status}). Run \`paperwork auth login\` as an admin.`));
    return 1;
  }
  if (listed.outcome === "invalid") {
    console.error(pc.red("Unexpected response from the plugin CLI endpoint."));
    return 1;
  }
  const found = findPluginCliCommand(listed.contributions, commandName);
  if (!found) {
    const disabled = findDisabledPluginForCommand(listed.contributions, commandName);
    console.error(pc.red(disabled
      ? `Plugin "${disabled}" provides "${commandName}" but is not enabled — enable it, then re-run.`
      : `Unknown plugin command "${commandName}".`));
    return 1;
  }
  const result = await runPluginCliCommand({ ...target, pluginId: found.entry.pluginId, command: commandName, args });
  if (result.stdout) process.stdout.write(result.stdout.endsWith("\n") ? result.stdout : `${result.stdout}\n`);
  if (result.stderr) process.stderr.write(result.stderr.endsWith("\n") ? result.stderr : `${result.stderr}\n`);
  return result.exitCode;
}

export function registerPluginProxyCommand(program: Command): void {
  addCommonClientOptions(
    program
      .command("plugin <command> [args...]")
      .description("Run a plugin-contributed CLI command via the Paperwork server (company admin only)")
      .allowUnknownOption()
      .passThroughOptions()
      .action(async (commandName: string, args: string[], opts: BaseClientOptions) => {
        try {
          process.exitCode = await runPluginProxy(commandName, args, opts);
        } catch (err) {
          handleCommandError(err);
        }
      }),
    { includeCompany: true },
  );
}
