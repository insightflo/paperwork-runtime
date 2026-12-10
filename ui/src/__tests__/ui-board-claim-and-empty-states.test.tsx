// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Inbox, Rocket, RotateCcw } from "lucide-react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BoardClaimPage } from "../pages/BoardClaim";
import { CopyableSecretRow } from "../components/onboarding/CopyableSecretRow";
import { InviteDiagnosticsCard } from "../components/onboarding/InviteDiagnosticsCard";
import { EMPTY_STATE_PRESETS } from "../components/onboarding/empty-state-presets";
import { EmptyState } from "../components/EmptyState";
import { accessApi } from "../api/access";
import { authApi } from "../api/auth";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/lib/router", () => ({
  Link: ({ to, children, className }: { to: string; children?: ReactNode; className?: string }) => (
    <a href={to} className={className}>{children}</a>
  ),
  useParams: () => ({ token: "claim-tok-123" }),
  useSearchParams: () => [new URLSearchParams("code=VERIFY42"), vi.fn()],
}));

vi.mock("../api/access", () => ({ accessApi: { getBoardClaimStatus: vi.fn(), claimBoard: vi.fn() } }));
vi.mock("../api/auth", () => ({ authApi: { getSession: vi.fn() } }));

let host: HTMLDivElement;
let root: Root;

async function flush() { await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); }

async function mount(node: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  await act(async () => { root.render(<QueryClientProvider client={client}>{node}</QueryClientProvider>); });
  await flush();
  await flush();
}

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  vi.clearAllMocks();
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Round 9 — BoardClaim safety (#81, #82)", () => {
  it("keeps claim button disabled until confirmation checkbox is checked and calls claimBoard once checked", async () => {
    vi.mocked(authApi.getSession).mockResolvedValue({ user: { id: "u-1", email: "admin@example.com" } } as never);
    vi.mocked(accessApi.getBoardClaimStatus).mockResolvedValue({ status: "pending" } as never);
    vi.mocked(accessApi.claimBoard).mockResolvedValue({ ok: true } as never);

    await mount(<BoardClaimPage />);

    const checkbox = host.querySelector<HTMLInputElement>("#board-claim-confirm");
    const submitBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.includes("Claim ownership"));
    expect(checkbox).not.toBeNull();
    expect(checkbox!.checked).toBe(false);
    expect(host.textContent).toContain("이 계정에 인스턴스 최고 관리자 권한을 부여하는 것에 동의합니다");
    expect(submitBtn?.disabled).toBe(true);

    await act(async () => { checkbox!.click(); });
    expect(checkbox!.checked).toBe(true);
    expect(submitBtn?.disabled).toBe(false);

    await act(async () => { submitBtn!.click(); });
    await flush();
    expect(accessApi.claimBoard).toHaveBeenCalledWith("claim-tok-123", "VERIFY42");
  });

  it("never renders raw internal statusQuery.error.message and shows Korean recovery guidance", async () => {
    vi.mocked(authApi.getSession).mockResolvedValue({ user: { id: "u-1" } } as never);
    vi.mocked(accessApi.getBoardClaimStatus).mockRejectedValue(
      new Error("PG_INTERNAL_SQL_ERROR: relation board_claim_challenges secret_stack"),
    );

    await mount(<BoardClaimPage />);

    expect(host.textContent).not.toContain("PG_INTERNAL_SQL_ERROR");
    expect(host.textContent).not.toContain("secret_stack");
    expect(host.textContent).toContain("클레임 링크를 확인할 수 없습니다");
    expect(host.querySelector('a[href="/get-started"]')).not.toBeNull();
  });

  it("sanitizes claimMutation error without leaking raw backend message", async () => {
    vi.mocked(authApi.getSession).mockResolvedValue({ user: { id: "u-1" } } as never);
    vi.mocked(accessApi.getBoardClaimStatus).mockResolvedValue({ status: "pending" } as never);
    vi.mocked(accessApi.claimBoard).mockRejectedValue(new Error("ECONNREFUSED 127.0.0.1:5432"));

    await mount(<BoardClaimPage />);
    await act(async () => { host.querySelector<HTMLInputElement>("#board-claim-confirm")!.click(); });
    const submitBtn = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.includes("Claim ownership"))!;
    await act(async () => { submitBtn.click(); });
    await flush();

    const alert = host.querySelector('[role="alert"]');
    expect(alert?.textContent).not.toContain("ECONNREFUSED");
    expect(alert?.textContent).toContain("관리자 소유권 클레임 처리에 실패했습니다");
  });
});

describe("Round 9 — CopyableSecretRow (#83)", () => {
  it("masks secret by default, toggles reveal with aria-pressed, and announces copy via role=status", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });

    await mount(<CopyableSecretRow label="CLI 토큰" value="pw_secret_987654" />);

    const valueEl = host.querySelector('[data-testid="copyable-secret-value"]')!;
    const revealBtn = host.querySelector<HTMLButtonElement>('button[aria-pressed]')!;
    const copyBtn = host.querySelector<HTMLButtonElement>('button[aria-label="CLI 토큰 복사"]')!;

    expect(valueEl.textContent).not.toContain("pw_secret_987654");
    expect(revealBtn.getAttribute("aria-pressed")).toBe("false");

    await act(async () => { revealBtn.click(); });
    expect(revealBtn.getAttribute("aria-pressed")).toBe("true");
    expect(valueEl.textContent).toBe("pw_secret_987654");

    await act(async () => { copyBtn.click(); });
    await flush();
    expect(writeText).toHaveBeenCalledWith("pw_secret_987654");
    expect(host.querySelector('[role="status"]')?.textContent).toContain("복사되었습니다");
  });
});

describe("Round 9 — InviteDiagnosticsCard (#84)", () => {
  it("renders invite counts, origin warning, and recovery hints with zero raw tokens", async () => {
    await mount(
      <InviteDiagnosticsCard
        readiness={{
          ok: true,
          httpsOk: false,
          originMismatch: true,
          inviteSummary: { active: 0, accepted: 3, expired: 2, revoked: 1 },
          checks: [{ code: "smtp", level: "warn", message: "SMTP 미설정", hint: "설정에서 SMTP를 구성하세요" }],
        }}
      />,
    );

    expect(host.querySelector('[data-testid="invite-count-active"]')?.textContent).toBe("0");
    expect(host.querySelector('[data-testid="invite-count-accepted"]')?.textContent).toBe("3");
    expect(host.querySelector('[data-testid="invite-count-expired"]')?.textContent).toBe("2");
    expect(host.querySelector('[data-testid="invite-count-revoked"]')?.textContent).toBe("1");
    expect(host.textContent).toContain("Origin 불일치 감지");
    expect(host.textContent).toContain("PAPERWORK_PUBLIC_URL");
    expect(host.textContent).toContain("SMTP 미설정");
  });

  it("handles 404/403/network fallback safely without crashing", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 403 }));
    await mount(<InviteDiagnosticsCard />);
    expect(host.textContent).toContain("초대 및 보안 진단을 표시할 수 없습니다");

    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network down")));
    await mount(<InviteDiagnosticsCard />);
    expect(host.textContent).toContain("초대 및 보안 진단을 표시할 수 없습니다");
  });
});

describe("Round 9 — EmptyState upgrades & token hygiene (#85-#89)", () => {
  it("preserves default Plus icon and supports custom actionIcon, description, and secondary actions", async () => {
    const onPrimary = vi.fn();
    const onSecondary = vi.fn();

    await mount(<EmptyState icon={Inbox} message="기본 빈 상태" action="추가" onAction={onPrimary} />);
    expect(host.querySelector("button svg")).not.toBeNull();

    await mount(
      <EmptyState
        icon={Rocket}
        {...EMPTY_STATE_PRESETS.missionsFiltered}
        actionIcon={RotateCcw}
        onAction={onPrimary}
        onSecondaryAction={onSecondary}
      />,
    );

    expect(host.textContent).toContain(EMPTY_STATE_PRESETS.missionsFiltered.message);
    expect(host.textContent).toContain(EMPTY_STATE_PRESETS.missionsFiltered.description);
    const buttons = Array.from(host.querySelectorAll("button"));
    expect(buttons).toHaveLength(2);
    await act(async () => { buttons[0]!.click(); buttons[1]!.click(); });
    expect(onPrimary).toHaveBeenCalledTimes(1);
    expect(onSecondary).toHaveBeenCalledTimes(1);

    await mount(
      <EmptyState
        icon={Rocket}
        {...EMPTY_STATE_PRESETS.dashboardNoCompany}
        actionIcon={Rocket}
        onAction={onPrimary}
      />,
    );
    expect(host.querySelector('a[href="/get-started"]')?.textContent).toContain("온보딩 허브 열기");
  });

  it("enforces zero raw hex and zero slate-* across Round 9 new/clean files and Workflows empty state", () => {
    const uiSrc = path.resolve(__dirname, "..");
    const hexRe = /(?<![\w-])#[0-9a-fA-F]{3,8}\b/g;
    const slateRe = /\bslate-[a-z0-9-/[\].]*/g;
    const cleanFiles = [
      "components/onboarding/CopyableSecretRow.tsx",
      "components/onboarding/InviteDiagnosticsCard.tsx",
      "components/onboarding/empty-state-presets.ts",
      "pages/BoardClaim.tsx",
      "components/EmptyState.tsx",
      "pages/Missions.tsx",
      "pages/Dashboard.tsx",
      "pages/Projects.tsx",
    ];

    for (const rel of cleanFiles) {
      const src = readFileSync(path.join(uiSrc, rel), "utf8");
      expect(src.match(hexRe), `${rel} raw hex`).toBeNull();
      expect(src.match(slateRe), `${rel} slate-*`).toBeNull();
    }

    const wfTable = readFileSync(path.join(uiSrc, "pages/workflows/workflow-definitions-table.tsx"), "utf8");
    expect(wfTable.match(slateRe), "workflow-definitions-table slate-*").toBeNull();
    expect(wfTable).toContain("EMPTY_STATE_PRESETS.workflowsDefault");

    const skillsSrc = readFileSync(path.join(uiSrc, "pages/CompanySkills.tsx"), "utf8");
    expect(skillsSrc).toContain("EMPTY_STATE_PRESETS.companySkillsDefault");
  });
});
