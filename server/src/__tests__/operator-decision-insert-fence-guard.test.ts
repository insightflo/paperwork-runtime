// P0-20 round 2 guard: every direct insert into operator_decisions must live in a module that
// is fenced against terminal missions (or is documented as missionless by construction).
// A NEW direct insert outside this allowlist fails the test, forcing an explicit fencing decision.
// Wake inserts (agent_wakeup_requests) are internal execution signals, not operator-visible cards;
// round 1 deliberately excluded them and closeout visibility owns their terminal linkage.
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const servicesRoot = fileURLToPath(new URL("../services", import.meta.url));

function listTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...listTsFiles(full));
    else if (entry.endsWith(".ts")) out.push(full);
  }
  return out;
}

// file (relative to services/) -> fence evidence required in that file's own source.
// "caller-tx" means the fence is taken at the producing transaction entry in the caller files,
// which the second test pins instead.
const FENCED_INSERT_FILES: Record<string, RegExp> = {
  "operator-decision-create.ts": /lockMissionTerminalFence|lockOperatorDecisionMissionFences/,
  "paperwork-engine-decision-admission.ts": /lockMissionTerminalFence|lockOperatorDecisionMissionFences/,
  "missions/owner-choice-card-emit.ts": /lockMissionTerminalFence|lockOperatorDecisionMissionFences/,
  "workflow/human-wait-card.ts": /lockMissionTerminalFence|lockOperatorDecisionMissionFences/,
  "workflow/qa-rebind-card.ts": /lockMissionTerminalFence/,
  "missions/missing-evidence-card.ts": /lockMissionTerminalFence/,
  "missions/owner-human-request-renew.ts": /caller-tx/,
};
// missionId is null by construction in this module; there is no mission to fence (round-1 review).
const MISSIONLESS_FILES = new Set(["quality/decisions.ts"]);

function insertSites() {
  const sites = new Map<string, number>();
  for (const file of listTsFiles(servicesRoot)) {
    const text = readFileSync(file, "utf8");
    const count = (text.match(/insert\(operatorDecisions\)/g) ?? []).length;
    if (count > 0) sites.set(path.relative(servicesRoot, file), count);
  }
  return sites;
}

describe("operator_decisions direct-insert fence guard", () => {
  it("every direct insert site is an allowlisted fenced or missionless module", () => {
    const sites = insertSites();
    const allowed = new Set([...Object.keys(FENCED_INSERT_FILES), ...MISSIONLESS_FILES]);
    expect([...sites.keys()].sort()).toEqual([...allowed].sort());
  });

  it("each fenced module still references its terminal fence evidence", () => {
    for (const [file, pattern] of Object.entries(FENCED_INSERT_FILES)) {
      if (file === "missions/owner-human-request-renew.ts") continue;
      const text = readFileSync(path.join(servicesRoot, file), "utf8");
      expect(text, `${file} must reference the shared terminal fence`).toMatch(pattern);
    }
  });

  it("owner-human renewal callers take the fence at transaction entry", () => {
    for (const caller of ["missions/owner-unblock-anchor.ts", "missions/tool-recovery-card.ts"]) {
      const text = readFileSync(path.join(servicesRoot, caller), "utf8");
      expect(text, `${caller} must fence before the mission row lock`).toMatch(/lockMissionTerminalFence/);
      expect(text, `${caller} must remain a renewal caller`).toMatch(/renewOwnerHumanRequestWithCard/);
    }
    // No new producer may call the renewal writer without revisiting the fence contract.
    const callers = listTsFiles(servicesRoot)
      .filter((file) => !file.endsWith("owner-human-request-renew.ts"))
      .filter((file) => readFileSync(file, "utf8").includes("renewOwnerHumanRequestWithCard"))
      .map((file) => path.relative(servicesRoot, file));
    expect(callers.sort()).toEqual(["missions/owner-unblock-anchor.ts", "missions/tool-recovery-card.ts"]);
  });

  it("the missionless module keeps missionId null by construction", () => {
    const text = readFileSync(path.join(servicesRoot, "quality/decisions.ts"), "utf8");
    expect(text).toMatch(/missionId:\s*null/);
  });
});
