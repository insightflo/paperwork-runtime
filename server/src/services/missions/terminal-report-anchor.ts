export const ALLOWED_TERMINAL_REPORT_ORIGIN_KINDS = new Set([
  "mission_main_executor_unblock",
  "mission_main_executor_oversight",
]);

export function isAllowedTerminalReportOriginKind(originKind: string | null | undefined): boolean {
  return ALLOWED_TERMINAL_REPORT_ORIGIN_KINDS.has(originKind ?? "");
}

type TerminalReportAnchorIssue = {
  id: string;
  companyId: string;
  missionId: string | null;
  originKind: string | null;
  originId: string | null;
  title: string | null;
  identifier: string | null;
  status: string;
};

const isTerminalAnchorStatus = (status: string) => status === "done" || status === "cancelled";

export function resolveTerminalReportAnchor(input: {
  ownerAction: TerminalReportAnchorIssue;
  oversightIssue: TerminalReportAnchorIssue;
  oversightUsable?: boolean;
}): {
  reportIssue: TerminalReportAnchorIssue;
  preservedSourceIssueId: string | null;
} {
  const useOversight = input.oversightUsable !== false
    && isTerminalAnchorStatus(input.ownerAction.status)
    && !isTerminalAnchorStatus(input.oversightIssue.status);
  return {
    reportIssue: useOversight ? input.oversightIssue : input.ownerAction,
    preservedSourceIssueId: useOversight && input.ownerAction.originKind !== "mission_main_executor_unblock"
      ? null
      : input.ownerAction.originId ?? null,
  };
}

export function resolveEffectiveTerminalReportSourceIssueId(
  issue: { originKind?: string | null; originId?: string | null },
  explicitSourceIssueId?: string | null,
): string | null {
  const explicit = explicitSourceIssueId?.trim();
  if (explicit) return explicit;
  return issue.originKind !== "mission_main_executor_oversight" ? issue.originId ?? null : null;
}
