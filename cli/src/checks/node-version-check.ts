import type { CheckResult } from "./index.js";

export const MIN_NODE_MAJOR = 24;

export interface NodeVersionCheckOutcome {
  ok: boolean;
  current: string;
  major: number | null;
  requiredMajor: number;
  message: string;
  remediationHint?: string;
}

export function parseNodeMajor(versionStr: string): number | null {
  const cleaned = versionStr.trim().replace(/^v/i, "");
  const match = /^(\d+)(?:\.\d+)?(?:\.\d+)?/.exec(cleaned);
  if (!match) return null;
  const major = Number.parseInt(match[1], 10);
  return Number.isFinite(major) ? major : null;
}

export function checkNodeRuntimeVersion(
  versionStr: string = process.versions.node,
): NodeVersionCheckOutcome {
  const current = versionStr.trim().replace(/^v/i, "");
  const major = parseNodeMajor(current);

  if (major !== null && major >= MIN_NODE_MAJOR) {
    return {
      ok: true,
      current,
      major,
      requiredMajor: MIN_NODE_MAJOR,
      message: `Node.js v${current} meets minimum requirement (>=${MIN_NODE_MAJOR}.x)`,
    };
  }

  const detected = current ? `v${current}` : "unknown";
  const remediationHint =
    `Install and activate Node.js ${MIN_NODE_MAJOR}.x (required for native deps): ` +
    `nvm install ${MIN_NODE_MAJOR} && nvm use ${MIN_NODE_MAJOR} ` +
    `(네이티브 의존성 호환을 위해 Node.js ${MIN_NODE_MAJOR}.x 이상이 필요합니다. ` +
    `'nvm install ${MIN_NODE_MAJOR} && nvm use ${MIN_NODE_MAJOR}' 실행 후 다시 시도하세요.)`;

  return {
    ok: false,
    current,
    major,
    requiredMajor: MIN_NODE_MAJOR,
    message: `Unsupported Node.js ${detected}; Paperwork requires Node.js >=${MIN_NODE_MAJOR}.0.0 (Node.js ${MIN_NODE_MAJOR}.x 이상 필요)`,
    remediationHint,
  };
}

export function assertSupportedNodeVersion(
  versionStr: string = process.versions.node,
  onExit: (code: number) => never = (code) => process.exit(code),
): void {
  const outcome = checkNodeRuntimeVersion(versionStr);
  if (outcome.ok) return;

  console.error(`[paperwork] ${outcome.message}`);
  if (outcome.remediationHint) {
    console.error(`[paperwork] Hint: ${outcome.remediationHint}`);
  }
  onExit(1);
}

export function nodeVersionCheck(
  versionStr: string = process.versions.node,
): CheckResult {
  const outcome = checkNodeRuntimeVersion(versionStr);
  return {
    name: "Node.js runtime",
    status: outcome.ok ? "pass" : "fail",
    message: outcome.message,
    canRepair: false,
    ...(outcome.remediationHint ? { repairHint: outcome.remediationHint } : {}),
  };
}
