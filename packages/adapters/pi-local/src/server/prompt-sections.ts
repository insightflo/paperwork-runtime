import { buildPaperclipRuntimeBrief, joinPromptSections } from "@paperclipai/adapter-utils";

const LIVE_RUNTIME_BRIEF_INTRO =
  "The following Paperclip runtime brief is the live run context for this run; " +
  "use it as context for the heartbeat instructions above.";

export function buildPiUserPrompt(input: {
  canResumeSession: boolean;
  renderedBootstrapPrompt: string;
  renderedHeartbeatPrompt: string;
  context: Record<string, unknown>;
}): { userPrompt: string; runtimeBrief: string } {
  const runtimeBrief = buildPaperclipRuntimeBrief(input.context);
  if (input.canResumeSession) {
    return {
      runtimeBrief,
      userPrompt: joinPromptSections([
        input.renderedBootstrapPrompt,
        runtimeBrief,
        input.renderedHeartbeatPrompt,
      ]),
    };
  }

  const liveRuntimeBrief = runtimeBrief
    ? joinPromptSections([LIVE_RUNTIME_BRIEF_INTRO, runtimeBrief])
    : "";
  return {
    runtimeBrief,
    userPrompt: joinPromptSections([
      input.renderedBootstrapPrompt,
      input.renderedHeartbeatPrompt,
      liveRuntimeBrief,
    ]),
  };
}
