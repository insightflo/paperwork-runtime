/**
 * schedule-core Rust SSOT wiring tests (TS fallback removed; Rust binary is authoritative).
 * Full expression parity remains owned by schedule-core-stage1-parity.test.ts.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { nextCronTick, nextCronTickFromExpression, parseCron, validateCron } from "../services/cron.js";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
const rustBin = path.join(repoRoot, "target/release/paperclip-schedule-core");
const ENV = "PAPERCLIP_SCHEDULE_CORE_BIN";

let dir: string;
let cannedBin: string;
let cannedInvalidBin: string;
let garbageBin: string;
let badShapeBin: string;
let failingBin: string;

async function writeBin(name: string, body: string): Promise<string> {
  const binPath = path.join(dir, name);
  await writeFile(binPath, `#!/bin/bash\n${body}\n`, "utf8");
  await chmod(binPath, 0o755);
  return binPath;
}

const CANNED_SCRIPT = `cat >/dev/null
case "$1" in
  parse) echo '{"ok":true,"parsed":{"minutes":[1],"hours":[2],"daysOfMonth":[3],"months":[4],"daysOfWeek":[5]}}' ;;
  validate) echo '{"valid":true,"error":null}' ;;
  next-run) echo '{"ok":true,"nextMs":1234567890123}' ;;
esac`;

const PARSED_STATIC = {
  minutes: [0],
  hours: [0],
  daysOfMonth: [1],
  months: [1],
  daysOfWeek: [0],
};

function throwingEntrypointCalls(): Array<() => unknown> {
  return [
    () => parseCron("* * * * *"),
    () => nextCronTick(PARSED_STATIC, new Date(0)),
    () => nextCronTickFromExpression("* * * * *", new Date(0)),
  ];
}

function expectValidateCronError(pattern: RegExp): void {
  expect(validateCron("* * * * *")).toMatch(pattern);
}

beforeAll(async () => {
  const which = String(spawnSync("which", ["cargo"], { encoding: "utf8" }).stdout ?? "").trim();
  const cargoBin = process.env.CARGO || which || path.join(homedir(), ".cargo/bin/cargo");
  execFileSync(cargoBin,
    ["build", "--release", "--manifest-path", path.join(repoRoot, "crates/schedule-core/Cargo.toml")],
    { stdio: "inherit" });
  dir = await mkdtemp(path.join(tmpdir(), "schedule-core-wiring-"));
  cannedBin = await writeBin("canned", CANNED_SCRIPT);
  cannedInvalidBin = await writeBin(
    "canned-invalid",
    'cat >/dev/null; echo \'{"valid":false,"error":"rust-arm-invalid"}\'',
  );
  garbageBin = await writeBin("garbage", 'cat >/dev/null; echo "not-json"');
  badShapeBin = await writeBin("bad-shape", 'cat >/dev/null; echo "{}"');
  failingBin = await writeBin("failing", "cat >/dev/null; echo 'boom' >&2; exit 1");
}, 240_000);

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

beforeEach(() => {
  vi.stubEnv(ENV, "");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("schedule-core Rust SSOT wiring", () => {
  it("auto-resolves the workspace Rust binary when PAPERCLIP_SCHEDULE_CORE_BIN is empty", () => {
    expect(parseCron("45,5,5 */15 1-7 1,4 0-6")).toEqual({
      minutes: [5, 45],
      hours: [0, 15],
      daysOfMonth: [1, 2, 3, 4, 5, 6, 7],
      months: [1, 4],
      daysOfWeek: [0, 1, 2, 3, 4, 5, 6],
    });
    expect(validateCron("* * * * *")).toBeNull();
    expect(validateCron("60 * * * *")).toBe("Value 60 out of range [0–59] for cron minute field");
    expect(() => parseCron("60 * * * *"))
      .toThrow("Value 60 out of range [0–59] for cron minute field");
    expect(nextCronTickFromExpression("*/15 * * * *", new Date(1736935600000)))
      .toEqual(new Date(1736936100000));
    expect(nextCronTick(parseCron("*/15 * * * *"), new Date(1736935600000)))
      .toEqual(new Date(1736936100000));
  });

  it("canned bin proves the Rust binary is invoked directly", () => {
    vi.stubEnv(ENV, cannedBin);
    expect(parseCron("* * * * *")).toEqual({
      minutes: [1], hours: [2], daysOfMonth: [3], months: [4], daysOfWeek: [5],
    });
    expect(validateCron("* * * * *")).toBeNull();
    expect(nextCronTick(PARSED_STATIC, new Date(0))).toEqual(new Date(1234567890123));
    expect(nextCronTickFromExpression("* * * * *", new Date(0)))
      .toEqual(new Date(1234567890123));
  });

  it("canned invalid validate response routes through unchanged", () => {
    vi.stubEnv(ENV, cannedInvalidBin);
    expect(validateCron("* * * * *")).toBe("rust-arm-invalid");
  });

  it("explicit PAPERCLIP_SCHEDULE_CORE_BIN override works", () => {
    vi.stubEnv(ENV, rustBin);
    expect(validateCron("* * * * *")).toBeNull();
    expect(nextCronTickFromExpression("*/15 * * * *", new Date(1736935600000)))
      .toEqual(new Date(1736936100000));
  });

  it("fails closed on non-JSON stdout instead of falling back to TS", () => {
    vi.stubEnv(ENV, garbageBin);
    for (const call of throwingEntrypointCalls()) {
      expect(call).toThrow(/bad_json/);
    }
    expectValidateCronError(/bad_json/);
  });

  it("fails closed on malformed response shape instead of falling back to TS", () => {
    vi.stubEnv(ENV, badShapeBin);
    for (const call of throwingEntrypointCalls()) {
      expect(call).toThrow(/bad_shape/);
    }
    expectValidateCronError(/bad_shape/);
  });

  it("fails closed on non-zero exit instead of falling back to TS", () => {
    vi.stubEnv(ENV, failingBin);
    for (const call of throwingEntrypointCalls()) {
      expect(call).toThrow(/boom/);
    }
    expectValidateCronError(/boom/);
  });

  it("fails closed on a missing binary path", () => {
    vi.stubEnv(ENV, path.join(dir, "does-not-exist"));
    for (const call of throwingEntrypointCalls()) {
      expect(call).toThrow(/spawn_error/);
    }
    expectValidateCronError(/spawn_error/);
  });

  it("fails closed on a relative binary path", () => {
    vi.stubEnv(ENV, "relative/paperclip-schedule-core");
    for (const call of throwingEntrypointCalls()) {
      expect(call).toThrow(/Invalid PAPERCLIP_SCHEDULE_CORE_BIN/);
    }
    expectValidateCronError(/Invalid PAPERCLIP_SCHEDULE_CORE_BIN/);
  });

  it("non-finite Date input validates the expression before returning null", () => {
    vi.stubEnv(ENV, cannedBin);
    expect(nextCronTickFromExpression("* * * * *", new Date(NaN))).toBeNull();
    expect(nextCronTick(PARSED_STATIC, new Date(NaN))).toBeNull();

    vi.stubEnv(ENV, rustBin);
    expect(() => nextCronTickFromExpression("60 * * * *", new Date(NaN)))
      .toThrow("Value 60 out of range [0–59] for cron minute field");
    expect(() => nextCronTick({ ...PARSED_STATIC, minutes: [60] }, new Date(NaN)))
      .toThrow("Value 60 out of range [0–59] for cron minute field");
  });
});
