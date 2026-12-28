import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AdapterInvocationMeta, ThinAdapterExecutionContext } from "@paperwork/adapter-utils";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execute } from "./execute.js";
import { resetPiModelsCacheForTests } from "./models.js";
import { buildPiPerCallTimeFuseNotice } from "./per-call-time-fuse-notice.js";
import type { PiPerCallTimeFuseConfig } from "./per-call-time-fuse.js";
import { resolvePiPerCallTimeFuseBudgetMs, resolvePiPerCallTimeFuseConfig } from "./per-call-time-fuse.js";

const DEFAULT_NOTICE = buildPiPerCallTimeFuseNotice(resolvePiPerCallTimeFuseConfig({}));

function noticeCount(text: string): number {
  return text.split("Tool time limit:").length - 1;
}

function wholeSeconds(ms: number): number {
  return Math.floor(ms / 1000);
}

describe("buildPiPerCallTimeFuseNotice", () => {
  it("states the default 300 s ordinary limit and the 540 s harness_fanout limit", () => {
    const notice = buildPiPerCallTimeFuseNotice(resolvePiPerCallTimeFuseConfig({}));
    expect(notice).toContain("300 s");
    expect(notice).toContain("harness_fanout: 540 s");
  });

  it("reports numbers equal to what the fuse enforces for custom default, profile and tool budgets", () => {
    const config = resolvePiPerCallTimeFuseConfig({
      perCallTimeFuse: {
        defaultBudgetMs: 120_000,
        profile: "long",
        profiles: { long: 600_000, tight: 45_000 },
        toolProfiles: { bash: "tight" },
      },
    });
    const notice = buildPiPerCallTimeFuseNotice(config);
    expect(notice).toContain(`at most ${wholeSeconds(resolvePiPerCallTimeFuseBudgetMs(config, "read"))} s`);
    for (const tool of Object.keys(config.toolBudgetsMs)) {
      expect(notice).toContain(`${tool}: ${wholeSeconds(resolvePiPerCallTimeFuseBudgetMs(config, tool))} s`);
    }
    expect(notice).not.toContain("120 s");
  });

  it("rounds limits down to whole seconds and never up", () => {
    const notice = buildPiPerCallTimeFuseNotice({
      defaultBudgetMs: 299_999,
      profileBudgetMs: null,
      toolBudgetsMs: { harness_fanout: 540_999 },
      shutdownHardBoundMs: 5_000,
      ownershipPollMs: 1_000,
    });
    expect(notice).toContain("at most 299 s");
    expect(notice).toContain("harness_fanout: 540 s");
    expect(notice).not.toContain("300 s");
    expect(notice).not.toContain("541 s");
  });

  it("formats a sub-1s tool budget in ms instead of a misleading 0 s", () => {
    const notice = buildPiPerCallTimeFuseNotice({
      defaultBudgetMs: 300_000,
      profileBudgetMs: null,
      toolBudgetsMs: { bash: 500 },
      shutdownHardBoundMs: 5_000,
      ownershipPollMs: 1_000,
    });
    expect(notice).toContain("at most 300 s");
    expect(notice).toContain("bash: 500 ms");
    expect(notice).not.toContain("bash: 0 s");
    expect(notice).not.toMatch(/\b0 s\b/);
  });

  it("formats a sub-1s default and a sub-1s override in ms without either collapsing away", () => {
    const notice = buildPiPerCallTimeFuseNotice({
      defaultBudgetMs: 500,
      profileBudgetMs: null,
      toolBudgetsMs: { bash: 250 },
      shutdownHardBoundMs: 5_000,
      ownershipPollMs: 1_000,
    });
    expect(notice).toContain("at most 500 ms");
    expect(notice).toContain("bash: 250 ms");
    expect(notice).not.toMatch(/\b0 s\b/);
  });

  it("skips tool overrides whose budget is non-positive or non-finite", () => {
    const notice = buildPiPerCallTimeFuseNotice({
      defaultBudgetMs: 300_000,
      profileBudgetMs: null,
      toolBudgetsMs: { bash: 0, read: -5, edit: Number.NaN, write: Number.POSITIVE_INFINITY, harness_fanout: 540_000 },
      shutdownHardBoundMs: 5_000,
      ownershipPollMs: 1_000,
    });
    expect(notice).toContain("at most 300 s");
    expect(notice).toContain("harness_fanout: 540 s");
    expect(notice).not.toContain("bash:");
    expect(notice).not.toContain("read:");
    expect(notice).not.toContain("edit:");
    expect(notice).not.toContain("write:");
    expect(notice).not.toContain("NaN");
    expect(notice).not.toContain("Infinity");
    expect(notice).not.toContain("0 ms");
    expect(notice).not.toMatch(/\b0 s\b/);
  });

  it("states no budget numbers when the ordinary budget itself is non-finite or non-positive", () => {
    const notice = buildPiPerCallTimeFuseNotice({
      defaultBudgetMs: Number.NaN,
      profileBudgetMs: null,
      toolBudgetsMs: { bash: 500 },
      shutdownHardBoundMs: 5_000,
      ownershipPollMs: 1_000,
    });
    expect(notice).not.toContain("Tool time limit:");
    expect(notice).not.toContain("NaN");
    expect(notice).not.toContain("ms");
    expect(notice).not.toMatch(/\b0 s\b/);
    expect(notice.split("\n").length).toBe(3);
  });

  it("follows the fuse precedence: tool budget, then profile, then default", () => {
    const config: PiPerCallTimeFuseConfig = {
      defaultBudgetMs: 100_000,
      profileBudgetMs: 200_000,
      toolBudgetsMs: { bash: 300_000 },
      shutdownHardBoundMs: 5_000,
      ownershipPollMs: 1_000,
    };
    expect(resolvePiPerCallTimeFuseBudgetMs(config, "BASH")).toBe(300_000);
    expect(resolvePiPerCallTimeFuseBudgetMs(config, "read")).toBe(200_000);
    expect(resolvePiPerCallTimeFuseBudgetMs({ ...config, profileBudgetMs: null }, "read")).toBe(100_000);
    const notice = buildPiPerCallTimeFuseNotice(config);
    expect(notice).toContain("at most 200 s");
    expect(notice).toContain("bash: 300 s");
  });

  it("is at most five lines and never advises background processes, sleeping, or polling", () => {
    for (const notice of [
      DEFAULT_NOTICE,
      buildPiPerCallTimeFuseNotice(resolvePiPerCallTimeFuseConfig({
        perCallTimeFuse: { defaultBudgetMs: 60_000, profile: "long", profiles: { long: 900_000 } },
      })),
    ]) {
      expect(notice.split("\n").length).toBeLessThanOrEqual(5);
      const lowered = notice.toLowerCase();
      expect(lowered).not.toContain("background");
      expect(lowered).not.toContain("sleep");
      expect(lowered).not.toContain("poll");
    }
  });
});

async function writeFakePi(commandPath: string): Promise<void> {
  const script = `#!/usr/bin/env node
const fs = require("node:fs");
let input = "";
let timer = null;
const holdMs = Number(process.env.PI_TEST_HOLD_MS || "20");
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  input += chunk;
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    fs.writeFileSync(process.env.PI_TEST_CAPTURE_PATH, JSON.stringify({ input }));
    process.stdout.write(JSON.stringify({ type: "turn_end", message: { role: "assistant", content: "ok" } }) + "\\n");
    process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");
    process.exit(0);
  }, holdMs);
});
`;
  await fs.writeFile(commandPath, script, "utf8");
  await fs.chmod(commandPath, 0o755);
}

type PreparedExecution = NonNullable<ThinAdapterExecutionContext["preparedExecution"]>;
type AdapterRuntime = ThinAdapterExecutionContext["runtime"];

interface NoticeFixture {
  cwd: string;
  home: string;
  skillsDir: string;
  capture: string;
  session: string;
}

async function runNoticeExecute(input: {
  prepared?: (fixture: NoticeFixture) => PreparedExecution;
  runtime?: (fixture: NoticeFixture) => AdapterRuntime;
}): Promise<{ message: string; meta: AdapterInvocationMeta | null; prepared: PreparedExecution | null; preparedBefore: string | null }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "paperclip-pi-notice-"));
  try {
    const fixture: NoticeFixture = {
      cwd: path.join(root, "workspace"),
      home: path.join(root, "home"),
      skillsDir: path.join(root, "skills"),
      capture: path.join(root, "capture.json"),
      session: path.join(root, "resume-session.jsonl"),
    };
    await fs.mkdir(fixture.cwd, { recursive: true });
    await fs.mkdir(fixture.home, { recursive: true });
    await fs.mkdir(fixture.skillsDir, { recursive: true });
    await fs.writeFile(fixture.session, "", "utf8");
    await writeFakePi(path.join(root, "pi"));
    const prepared = input.prepared ? input.prepared(fixture) : null;
    const preparedBefore = prepared ? JSON.stringify(prepared) : null;
    let meta: AdapterInvocationMeta | null = null;
    const result = await execute({
      runId: "run-notice",
      agent: { id: "agent-1", companyId: "company-1", name: "Pi worker", adapterType: "pi_local", adapterConfig: {} },
      runtime: input.runtime ? input.runtime(fixture) : { sessionId: null, sessionParams: null, sessionDisplayId: null, taskKey: null },
      config: { command: path.join(root, "pi"), cwd: fixture.cwd, model: "test/model", graceSec: 0.2, env: { HOME: fixture.home, PI_TEST_CAPTURE_PATH: fixture.capture } },
      context: {},
      authToken: undefined,
      preparedExecution: prepared ?? undefined,
      onLog: async () => {},
      onMeta: async (m) => { meta = m; },
    });
    expect(result.exitCode).toBe(0);
    const stdin = (JSON.parse(await fs.readFile(fixture.capture, "utf8")) as { input: string }).input;
    const promptLine = JSON.parse(stdin.trim().split("\n")[0] ?? "") as { type: string; message: string };
    expect(promptLine.type).toBe("prompt");
    return { message: promptLine.message, meta, prepared, preparedBefore };
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

function basePrepared(f: NoticeFixture & { resume: boolean; prompt?: string; guardPolicy?: PreparedExecution["guardPolicy"] }): PreparedExecution {
  const prompt = f.prompt ?? "prepared prompt body";
  return {
    cwd: f.cwd,
    env: { ...process.env, HOME: f.home, PI_TEST_CAPTURE_PATH: f.capture } as Record<string, string>,
    redactedEnv: {},
    prompt,
    systemPrompt: "prepared system instructions",
    skillsDir: f.skillsDir,
    resumeSessionId: f.resume ? f.session : null,
    promptMetrics: { promptChars: prompt.length },
    ...(f.guardPolicy ? { guardPolicy: f.guardPolicy } : {}),
  };
}

describe("execute appends the per-call time fuse notice to the prompt actually sent", () => {
  beforeEach(() => resetPiModelsCacheForTests());
  afterEach(() => resetPiModelsCacheForTests());

  it("prepared fresh session: exactly one notice, stdin equals onMeta, metrics match, preparedExecution unchanged", async () => {
    const run = await runNoticeExecute({
      prepared: (f) => basePrepared({ ...f, resume: false }),
    });
    expect(run.message).toBe(`prepared prompt body\n\n${DEFAULT_NOTICE}`);
    expect(noticeCount(run.message)).toBe(1);
    expect(run.meta?.prompt).toBe(run.message);
    expect(run.meta?.promptMetrics?.promptChars).toBe(run.message.length);
    expect(JSON.stringify(run.prepared)).toBe(run.preparedBefore);
  });

  it("prepared resumed session: exactly one notice", async () => {
    const run = await runNoticeExecute({
      prepared: (f) => basePrepared({ ...f, resume: true }),
    });
    expect(run.message).toBe(`prepared prompt body\n\n${DEFAULT_NOTICE}`);
    expect(noticeCount(run.message)).toBe(1);
  });

  it("standalone fresh session: exactly one notice, stdin equals onMeta, metrics match", async () => {
    const run = await runNoticeExecute({});
    expect(run.message.endsWith(`\n\n${DEFAULT_NOTICE}`)).toBe(true);
    expect(noticeCount(run.message)).toBe(1);
    expect(run.meta?.prompt).toBe(run.message);
    expect(run.meta?.promptMetrics?.promptChars).toBe(run.message.length);
  });

  it("standalone resumed session: exactly one notice", async () => {
    const run = await runNoticeExecute({
      runtime: (f) => ({ sessionId: f.session, sessionParams: null, sessionDisplayId: null, taskKey: null }),
    });
    expect(run.message.endsWith(`\n\n${DEFAULT_NOTICE}`)).toBe(true);
    expect(noticeCount(run.message)).toBe(1);
  });

  it("adds no notice text when the prompt is empty", async () => {
    const run = await runNoticeExecute({
      prepared: (f) => basePrepared({ ...f, resume: false, prompt: "" }),
    });
    expect(run.message).toBe("");
    expect(run.meta?.prompt).toBe("");
  });

  it("reflects prepared guardPolicy budgets in the notice", async () => {
    const fuse: PiPerCallTimeFuseConfig = {
      defaultBudgetMs: 120_000,
      profileBudgetMs: null,
      toolBudgetsMs: { harness_fanout: 540_000, bash: 15_000 },
      shutdownHardBoundMs: 5_000,
      ownershipPollMs: 1_000,
    };
    const run = await runNoticeExecute({
      prepared: (f) => basePrepared({ ...f, resume: false, guardPolicy: { perCallTimeFuse: fuse } }),
    });
    expect(run.message).toBe(`prepared prompt body\n\n${buildPiPerCallTimeFuseNotice(fuse)}`);
    expect(run.message).toContain("at most 120 s");
    expect(run.message).toContain("bash: 15 s");
    expect(run.message).toContain("harness_fanout: 540 s");
  });
});
