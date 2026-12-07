import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import {
  REVIEWED_RESUME_POLICIES,
  loadReviewedResumePolicies,
} from "../services/workflow/resume/reviewed-policy.js";

/**
 * [purpose] Externalized reviewed resume policy manifest validation.
 *   Core defaults to [] when PAPERCLIP_REVIEWED_RESUME_POLICIES_PATH is unset,
 *   while config/reviewed-resume-policies.example.json carries the 5 reviewed example policies.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const SHA256_RE = /^[0-9a-f]{64}$/u;
const EFFECTS: ReadonlySet<string> = new Set(["none", "read_only", "external"]);
const EXAMPLE_MANIFEST_PATH = fileURLToPath(new URL("../../../config/reviewed-resume-policies.example.json", import.meta.url));

describe("REVIEWED_RESUME_POLICIES — externalized manifest contract", () => {
  const tempDirs: string[] = [];

  afterAll(() => {
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  });

  it("core REVIEWED_RESUME_POLICIES defaults to empty frozen array when env is unset", () => {
    expect(REVIEWED_RESUME_POLICIES).toEqual([]);
    expect(Object.isFrozen(REVIEWED_RESUME_POLICIES)).toBe(true);
  });

  it("(companyId, definitionHash) combinations are unique in example manifest", () => {
    const policies = loadReviewedResumePolicies(EXAMPLE_MANIFEST_PATH);
    expect(policies).toHaveLength(5);
    const keys = policies.map((policy) => `${policy.companyId}:${policy.definitionHash}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("all A1 manifest entries satisfy schema 1 contract", () => {
    const policies = loadReviewedResumePolicies(EXAMPLE_MANIFEST_PATH);
    expect(policies.length).toBeGreaterThan(0);
    for (const policy of policies) {
      expect(policy.schemaVersion).toBe(1);
      expect(policy.companyId).toMatch(UUID_RE);
      expect(policy.definitionHash).toMatch(SHA256_RE);
      const stepIds = Object.keys(policy.steps);
      expect(stepIds.length).toBeGreaterThan(0);
      for (const step of Object.values(policy.steps)) {
        expect(EFFECTS.has(step.effect)).toBe(true);
        expect(Array.isArray(step.toolBindings)).toBe(true);
        for (const binding of step.toolBindings) {
          expect(binding.id).toMatch(UUID_RE);
          expect(() => new Date(binding.updatedAt).toISOString()).not.toThrow();
          expect(new Date(binding.updatedAt).toISOString()).toBe(binding.updatedAt);
          expect(binding.configHash).toMatch(SHA256_RE);
        }
      }
      const lists: Array<[string, string[]]> = [
        ["requiredGateStepIds", policy.requiredGateStepIds],
        ["publicationStepIds", policy.publicationStepIds],
        ["generationStepIds", policy.generationStepIds],
      ];
      for (const [label, ids] of lists) {
        for (const id of ids) expect(stepIds).toContain(id);
        expect(new Set(ids).size, `${label} duplicate forbidden`).toBe(ids.length);
      }
    }
  });

  it("youtube-report policy (example company) declares gate, publication, and generation mappings", () => {
    const policies = loadReviewedResumePolicies(EXAMPLE_MANIFEST_PATH);
    const policy = policies.find(
      (candidate) => candidate.companyId === "00000000-0000-4000-8000-000000000001",
    );
    expect(policy).toBeDefined();
    expect(policy!.steps["publish-onboarding-manual"]?.effect).toBe("external");
    expect(policy!.publicationStepIds).toContain("publish-onboarding-manual");
    expect(policy!.requiredGateStepIds).toContain("qa-youtube-report-content");
  });

  it("fails closed to [] on ENOENT, invalid JSON, and duplicate (companyId, stepsHash)", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "reviewed-policy-manifest-"));
    tempDirs.push(dir);
    expect(loadReviewedResumePolicies(path.join(dir, "missing.json"))).toEqual([]);
    const badJson = path.join(dir, "bad.json");
    writeFileSync(badJson, "{not-json");
    expect(loadReviewedResumePolicies(badJson)).toEqual([]);
    const valid = JSON.parse(readFileSync(EXAMPLE_MANIFEST_PATH, "utf8")) as Array<Record<string, unknown>>;
    const dupShape = path.join(dir, "dup-shape.json");
    writeFileSync(dupShape, JSON.stringify([valid[0], { ...valid[1], stepsHash: valid[0]!.stepsHash }]));
    expect(loadReviewedResumePolicies(dupShape)).toEqual([]);
  });
});
