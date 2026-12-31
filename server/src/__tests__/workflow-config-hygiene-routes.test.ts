import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/index.js";
import { workflowRoutes } from "../routes/workflows.js";
import {
  CONFIG_HYGIENE_WARNINGS_HEADER,
  LEGACY_CONFIG_HYGIENE_WARNINGS_HEADER,
} from "../services/config-hygiene-warnings.js";

const COMPANY_ID = "11111111-1111-4111-8111-111111111111";
const WORKFLOW_ID = "33333333-3333-4333-8333-333333333333";

const mockWorkflowService = vi.hoisted(() => ({
  createDefinition: vi.fn(),
  getDefinition: vi.fn(),
  updateDefinition: vi.fn(),
}));

vi.mock("../services/workflow/engine.js", () => ({
  workflowService: mockWorkflowService,
}));

vi.mock("../services/activity-log.js", () => ({
  logActivity: vi.fn(async () => undefined),
}));

/** 7 serial LLM agent steps, no QA step — triggers both authoring warnings. */
function deepChainSteps(count = 7) {
  return Array.from({ length: count }, (_, i) => ({
    id: `s${i + 1}`,
    title: `Step ${i + 1}`,
    agentId: "77777777-7777-4777-8777-777777777777",
    dependencies: i === 0 ? [] : [`s${i}`],
  }));
}

const SKILL_AGENT_ID = "77777777-7777-4777-8777-777777777777";

/** One agent step with requiredCompanySkills + a QA step — no baseline authoring warnings. */
function requiredSkillSteps(requiredCompanySkills: string[]) {
  return [
    { id: "s1", title: "Draft", agentId: SKILL_AGENT_ID, dependencies: [], requiredCompanySkills },
    { id: "qa", title: "QA", type: "qa", dependencies: ["s1"] },
  ];
}

/** Minimal db mock: the single batched read-only agents SELECT returns these rows. */
function mockDbWithAgentRows(agentRows: Array<Record<string, unknown>>) {
  return {
    select: () => ({
      from: () => ({
        where: () => Promise.resolve(agentRows),
      }),
    }),
  } as never;
}

function agentRowWithSkills(desiredSkills: string[]) {
  return {
    id: SKILL_AGENT_ID,
    adapterConfig: { paperclipSkillSync: { desiredSkills } },
    agentConfig: {},
  };
}

function workflowDefinition() {
  return {
    id: WORKFLOW_ID,
    companyId: COMPANY_ID,
    name: "Deep ops",
    description: null,
    status: "active",
    steps: deepChainSteps(),
    schedule: null,
    timezone: null,
    deadlineTime: null,
    timeoutMinutes: null,
    maxDailyRuns: null,
    maxConcurrentRuns: null,
    triggerLabels: [],
    labelIds: [],
    projectId: null,
    goalId: null,
    createParentIssuePolicy: null,
    executionMode: "static_dag",
    dynamicPlanBootstrapOnly: false,
    source: "native",
    sourceKind: "workflow",
    legacyPluginEntityId: null,
    legacyMetadata: { imported: false },
    createdAt: new Date("2026-06-11T00:00:00.000Z"),
    updatedAt: new Date("2026-06-11T01:00:00.000Z"),
  };
}

function createApp(db: unknown = {} as never) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).actor = {
      type: "board",
      userId: "board-user-1",
      companyIds: [COMPANY_ID],
      source: "authenticated",
      isInstanceAdmin: true,
    };
    next();
  });
  app.use("/api", workflowRoutes(db as never));
  app.use(errorHandler);
  return app;
}

/** Both warning codes in an ASCII-safe header, parsed messages unchanged. */
function expectConfigWarningHeader(res: request.Response) {
  const raw = res.headers[CONFIG_HYGIENE_WARNINGS_HEADER.toLowerCase()];
  expect(typeof raw).toBe("string");
  const serialized = raw as string;
  expect(serialized).toMatch(/^[\x20-\x7e]*$/);
  const warnings = JSON.parse(serialized) as { code: string; message: string }[];
  expect(warnings.map((w) => w.code).sort()).toEqual([
    "workflow_missing_qa_step",
    "workflow_serial_llm_depth_high",
  ]);
  const serial = warnings.find((w) => w.code === "workflow_serial_llm_depth_high")!;
  expect(serial.message).toContain("\u2014");
  const legacy = res.headers[LEGACY_CONFIG_HYGIENE_WARNINGS_HEADER.toLowerCase()];
  expect(legacy).toBe(serialized);
  return warnings;
}

describe("workflow definition config-hygiene warning header", () => {
  it("create returns 201 with both warning codes in the header and an unchanged body", async () => {
    const definition = workflowDefinition();
    mockWorkflowService.createDefinition.mockResolvedValue(definition);

    const res = await request(createApp())
      .post(`/api/companies/${COMPANY_ID}/workflows`)
      .send({ name: "Deep ops", steps: deepChainSteps() });

    expect(res.status).toBe(201);
    expectConfigWarningHeader(res);
    // Body contract untouched: the definition plus the pre-existing definition-step
    // warnings field only; no config-hygiene payload leaks into the body.
    expect(res.body).toEqual({
      ...JSON.parse(JSON.stringify(definition)),
      warnings: [],
    });
  });

  it("update returns 200 with both warning codes in the header and an unchanged body", async () => {
    const definition = workflowDefinition();
    mockWorkflowService.getDefinition.mockResolvedValue(definition);
    mockWorkflowService.updateDefinition.mockResolvedValue(definition);

    const res = await request(createApp())
      .patch(`/api/workflows/${WORKFLOW_ID}`)
      .send({ steps: deepChainSteps() });

    expect(res.status).toBe(200);
    expectConfigWarningHeader(res);
    expect(res.body).toEqual({
      ...JSON.parse(JSON.stringify(definition)),
      warnings: [],
    });
  });
});

describe("missing requiredCompanySkills advisory (S6-2b)", () => {
  it("create stays non-breaking and adds missing_required_company_skill when the agent lacks the skill", async () => {
    const definition = workflowDefinition();
    definition.steps = requiredSkillSteps(["report-for-beginners"]);
    mockWorkflowService.createDefinition.mockResolvedValue(definition);
    const db = mockDbWithAgentRows([agentRowWithSkills(["company/other-skill"])]);

    const res = await request(createApp(db))
      .post(`/api/companies/${COMPANY_ID}/workflows`)
      .send({ name: "Skill ops", steps: requiredSkillSteps(["report-for-beginners"]) });

    // Non-breaking: the save succeeds with the advisory in the header only.
    expect(res.status).toBe(201);
    const raw = res.headers[CONFIG_HYGIENE_WARNINGS_HEADER.toLowerCase()];
    expect(typeof raw).toBe("string");
    const warnings = JSON.parse(raw as string) as { code: string; message: string }[];
    expect(warnings.map((w) => w.code)).toEqual(["missing_required_company_skill"]);
    expect(warnings[0]!.message).toContain("report-for-beginners");
    expect(warnings[0]!.message).toContain(SKILL_AGENT_ID);
    expect(res.body).toEqual({
      ...JSON.parse(JSON.stringify(definition)),
      warnings: [],
    });
  });

  it("create adds no missing_required_company_skill warning when the skill is attached", async () => {
    const definition = workflowDefinition();
    definition.steps = requiredSkillSteps(["report-for-beginners"]);
    mockWorkflowService.createDefinition.mockResolvedValue(definition);
    const db = mockDbWithAgentRows([agentRowWithSkills(["company/report-for-beginners"])]);

    const res = await request(createApp(db))
      .post(`/api/companies/${COMPANY_ID}/workflows`)
      .send({ name: "Skill ops", steps: requiredSkillSteps(["report-for-beginners"]) });

    expect(res.status).toBe(201);
    // Canonical prefix/slug last-segment match: no warning at all, so no header.
    expect(res.headers[CONFIG_HYGIENE_WARNINGS_HEADER.toLowerCase()]).toBeUndefined();
    expect(res.body).toEqual({
      ...JSON.parse(JSON.stringify(definition)),
      warnings: [],
    });
  });

  it("update stays non-breaking and adds missing_required_company_skill when the agent lacks the skill", async () => {
    const definition = workflowDefinition();
    definition.steps = requiredSkillSteps(["edu-deck-solo"]);
    mockWorkflowService.getDefinition.mockResolvedValue(definition);
    mockWorkflowService.updateDefinition.mockResolvedValue(definition);
    const db = mockDbWithAgentRows([agentRowWithSkills(["report-for-beginners"])]);

    const res = await request(createApp(db))
      .patch(`/api/workflows/${WORKFLOW_ID}`)
      .send({ steps: requiredSkillSteps(["edu-deck-solo"]) });

    expect(res.status).toBe(200);
    const raw = res.headers[CONFIG_HYGIENE_WARNINGS_HEADER.toLowerCase()];
    expect(typeof raw).toBe("string");
    const warnings = JSON.parse(raw as string) as { code: string; message: string }[];
    expect(warnings.map((w) => w.code)).toEqual(["missing_required_company_skill"]);
    expect(warnings[0]!.message).toContain("edu-deck-solo");
  });

  it("update adds no missing_required_company_skill warning when the skill is attached", async () => {
    const definition = workflowDefinition();
    definition.steps = requiredSkillSteps(["edu-deck-solo"]);
    mockWorkflowService.getDefinition.mockResolvedValue(definition);
    mockWorkflowService.updateDefinition.mockResolvedValue(definition);
    const db = mockDbWithAgentRows([agentRowWithSkills(["company/edu-deck-solo"])]);

    const res = await request(createApp(db))
      .patch(`/api/workflows/${WORKFLOW_ID}`)
      .send({ steps: requiredSkillSteps(["edu-deck-solo"]) });

    expect(res.status).toBe(200);
    expect(res.headers[CONFIG_HYGIENE_WARNINGS_HEADER.toLowerCase()]).toBeUndefined();
  });
});
