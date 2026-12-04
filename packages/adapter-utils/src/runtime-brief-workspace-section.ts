function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/**
 * Render the workspace availability line plus per-run scratch / permanent agent
 * home guidance for the shared runtime brief.
 */
export function buildWorkspaceAndScratchBriefLines(
  workspace: Record<string, unknown> | null,
  context: Record<string, unknown>,
): string[] {
  const workspaceLine =
    workspace?.available === true
      ? [
          "- Workspace: available",
          asString(workspace.source) ? `(${asString(workspace.source)})` : "",
          asString(workspace.workspaceId) ? `[${asString(workspace.workspaceId)}]` : "",
        ].filter(Boolean).join(" ")
      : "- Workspace: unavailable";

  const lines = [workspaceLine];
  const paperclipWorkspace = asRecord(context.paperclipWorkspace);
  const runScratchDir = asString(paperclipWorkspace?.runScratchDir);
  if (runScratchDir) {
    lines.push(
      `- Run scratch dir ($PAPERWORK_RUN_SCRATCH_DIR): ${runScratchDir} — place temporary build outputs, intermediate files, downloads, and ad-hoc clones here (automatically swept after retention).`,
    );
    const agentHome = asString(paperclipWorkspace?.agentHome);
    if (agentHome) {
      lines.push(
        `- Permanent agent home ($PAPERWORK_AGENT_HOME_DIR / $AGENT_HOME): ${agentHome} — store durable agent config, instructions, skills, and memory only; do not write temporary build artifacts here.`,
      );
    }
  }
  return lines;
}
