import { parseObject } from "../adapters/utils.js";

interface ParsedIssueAssigneeAdapterOverrides {
  adapterConfig: Record<string, unknown> | null;
  useProjectWorkspace: boolean | null;
}

export function parseIssueAssigneeAdapterOverrides(
  raw: unknown,
): ParsedIssueAssigneeAdapterOverrides | null {
  const parsed = parseObject(raw);
  const parsedAdapterConfig = parseObject(parsed.adapterConfig);
  // Issue/assignee overrides are agent-influenceable input, not trusted operator
  // policy. Fuse budgets and long profiles must come only from the agent's
  // operator-controlled adapter config.
  const { perCallTimeFuse: _untrustedPerCallTimeFuse, ...sanitizedAdapterConfig } = parsedAdapterConfig;
  const adapterConfig =
    Object.keys(sanitizedAdapterConfig).length > 0 ? sanitizedAdapterConfig : null;
  const useProjectWorkspace =
    typeof parsed.useProjectWorkspace === "boolean"
      ? parsed.useProjectWorkspace
      : null;
  if (!adapterConfig && useProjectWorkspace === null) return null;
  return {
    adapterConfig,
    useProjectWorkspace,
  };
}
