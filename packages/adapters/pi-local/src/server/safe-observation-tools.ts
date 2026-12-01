const SAFE_OBSERVATION_TOOLS = new Set(["find", "grep", "ls", "read"]);

export function isPiSafeObservationTool(toolName: string): boolean {
  return SAFE_OBSERVATION_TOOLS.has(toolName.trim().toLowerCase());
}
