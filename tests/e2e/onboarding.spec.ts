import { test, expect } from "@playwright/test";

/**
 * E2E: Onboarding wizard flow (skip_llm mode).
 *
 * Walks through the 4-step OnboardingWizard (Round 6-7 Korean UI):
 *   Step 1 — 회사 이름 설정
 *   Step 2 — 첫 에이전트 만들기 (adapter selection + env probe / probe-fail gate)
 *   Step 3 — 첫 작업 지정
 *   Step 4 — 실행 준비 완료 (summary + auto handoff to issue)
 *
 * By default this runs in skip_llm mode: we do NOT assert that an LLM
 * heartbeat fires. Set PAPERCLIP_E2E_SKIP_LLM=false to enable LLM-dependent
 * assertions (requires a valid ANTHROPIC_API_KEY).
 */

const SKIP_LLM = process.env.PAPERCLIP_E2E_SKIP_LLM !== "false";

const COMPANY_NAME = `E2E-Test-${Date.now()}`;
const AGENT_NAME = "CEO";
const TASK_TITLE = "E2E test task";

test.describe("Onboarding wizard", () => {
  test("completes full wizard flow", async ({ page }) => {
    await page.goto("/");

    const wizardDialog = page.locator(
      '[role="dialog"][aria-labelledby="onboarding-wizard-title"]'
    );
    const wizardHeading = wizardDialog.getByRole("heading", {
      name: "회사 이름 설정",
      exact: true,
    });
    const newCompanyBtn = page
      .getByRole("button", { name: "New Company", exact: true })
      .first();

    await expect(wizardHeading.or(newCompanyBtn).first()).toBeVisible({
      timeout: 15_000,
    });

    if (!(await wizardHeading.isVisible()) && (await newCompanyBtn.isVisible())) {
      await newCompanyBtn.click();
    }

    await expect(wizardHeading).toBeVisible({ timeout: 5_000 });

    const companyNameInput = page.getByRole("textbox", {
      name: "회사 이름",
      exact: true,
    });
    await companyNameInput.fill(COMPANY_NAME);

    await wizardDialog.getByRole("button", { name: "다음", exact: true }).click();

    await expect(
      wizardDialog.getByRole("heading", {
        name: "첫 에이전트 만들기",
        exact: true,
      })
    ).toBeVisible({ timeout: 10_000 });

    const agentNameInput = page.getByRole("textbox", {
      name: "에이전트 이름",
      exact: true,
    });
    await expect(agentNameInput).toHaveValue(AGENT_NAME);

    await expect(
      wizardDialog
        .getByRole("group", { name: "어댑터 유형", exact: true })
        .getByRole("button", { name: /Claude Code/ })
        .first()
    ).toBeVisible();

    await wizardDialog
      .getByRole("button", { name: "추가 어댑터 보기", exact: true })
      .click();
    await expect(
      wizardDialog.getByRole("button", { name: "Process" })
    ).toHaveCount(0);

    await wizardDialog.getByRole("button", { name: "다음", exact: true }).click();

    // In CI without local `claude` CLI installed, Step 2 probe returns status="fail"
    // and surfaces the Round 6 probe-failure confirmation gate ("무시하고 계속").
    const step3Heading = wizardDialog.getByRole("heading", {
      name: "첫 작업 지정",
      exact: true,
    });
    const proceedAnywayBtn = wizardDialog.getByRole("button", {
      name: "무시하고 계속",
      exact: true,
    });

    await expect(step3Heading.or(proceedAnywayBtn).first()).toBeVisible({
      timeout: 20_000,
    });

    if (await proceedAnywayBtn.isVisible()) {
      await proceedAnywayBtn.click();
    }

    await expect(step3Heading).toBeVisible({ timeout: 10_000 });

    const taskTitleInput = page.getByRole("textbox", {
      name: "작업 제목",
      exact: true,
    });
    await taskTitleInput.clear();
    await taskTitleInput.fill(TASK_TITLE);

    await wizardDialog.getByRole("button", { name: "다음", exact: true }).click();

    await expect(
      wizardDialog.getByRole("heading", { name: "실행 준비 완료", exact: true })
    ).toBeVisible({ timeout: 10_000 });

    const summaryPanel = wizardDialog.getByRole("tabpanel");
    await expect(
      summaryPanel.getByText(COMPANY_NAME, { exact: true }).first()
    ).toBeVisible();
    await expect(
      summaryPanel.getByText(AGENT_NAME, { exact: true }).first()
    ).toBeVisible();
    await expect(
      summaryPanel.getByText(TASK_TITLE, { exact: true }).first()
    ).toBeVisible();

    await wizardDialog
      .getByRole("button", { name: "작업 생성 및 시작", exact: true })
      .click();

    await expect(page).toHaveURL(/\/issues\//, { timeout: 15_000 });

    const baseUrl = page.url().split("/").slice(0, 3).join("/");

    const companiesRes = await page.request.get(`${baseUrl}/api/companies`);
    expect(companiesRes.ok()).toBe(true);
    const companies = await companiesRes.json();
    const company = companies.find(
      (c: { name: string }) => c.name === COMPANY_NAME
    );
    expect(company).toBeTruthy();

    const agentsRes = await page.request.get(
      `${baseUrl}/api/companies/${company.id}/agents`
    );
    expect(agentsRes.ok()).toBe(true);
    const agents = await agentsRes.json();
    const ceoAgent = agents.find(
      (a: { name: string }) => a.name === AGENT_NAME
    );
    expect(ceoAgent).toBeTruthy();
    expect(ceoAgent.role).toBe("ceo");
    expect(ceoAgent.adapterType).not.toBe("process");

    const instructionsBundleRes = await page.request.get(
      `${baseUrl}/api/agents/${ceoAgent.id}/instructions-bundle?companyId=${company.id}`
    );
    expect(instructionsBundleRes.ok()).toBe(true);
    const instructionsBundle = await instructionsBundleRes.json();
    expect(
      instructionsBundle.files.map((file: { path: string }) => file.path).sort()
    ).toEqual(["AGENTS.md", "HEARTBEAT.md", "SOUL.md", "TOOLS.md"]);

    // [이유] 이 단언은 시드된 CEO 작업의 본문을 읽는다. 목록은 기본이 view=summary(description=null)이므로
    //        본문이 필요한 호출자는 view=full을 명시한다(PR #667 계약).
    const issuesRes = await page.request.get(
      `${baseUrl}/api/companies/${company.id}/issues?view=full`
    );
    expect(issuesRes.ok()).toBe(true);
    const issues = await issuesRes.json();
    const task = issues.find(
      (i: { title: string }) => i.title === TASK_TITLE
    );
    expect(task).toBeTruthy();
    expect(task.assigneeAgentId).toBe(ceoAgent.id);
    expect(task.description).toContain(
      "You are the CEO. You set the direction for the company."
    );
    expect(task.description).not.toContain("github.com/paperclipai/companies");

    if (!SKIP_LLM) {
      await expect(async () => {
        const res = await page.request.get(
          `${baseUrl}/api/issues/${task.id}`
        );
        const issue = await res.json();
        expect(["in_progress", "done"]).toContain(issue.status);
      }).toPass({ timeout: 120_000, intervals: [5_000] });
    }
  });
});
