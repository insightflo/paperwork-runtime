import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

const REPO_ROOT = join(import.meta.dirname, "../../..");
const WORKFLOW_PATH = join(REPO_ROOT, ".github/workflows/cla.yml");
const CLA_MODULE_PATH = join(REPO_ROOT, ".github/scripts/cla-core.mjs");
const CHECKOUT_PIN = "actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09";
const GITHUB_SCRIPT_PIN = "actions/github-script@ed597411d8f924073f98dfc5c65a23a2325f34cd";
const SIGN_PHRASE = "I have read the CLA Document and I hereby sign the CLA.";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let cla: Record<string, any>;

const httpErr = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status });
const b64Json = (value: unknown) => Buffer.from(JSON.stringify(value), "utf8").toString("base64");

function extractBlockScalar(text: string, key: string): string {
  const lines = text.split(/\r?\n/);
  const re = new RegExp(`^(\\s*)${key}:\\s*\\|\\s*$`);
  for (let i = 0; i < lines.length; i += 1) {
    const match = lines[i].match(re);
    if (!match) continue;
    const baseIndent = match[1].length;
    const collected: string[] = [];
    for (let j = i + 1; j < lines.length; j += 1) {
      const next = lines[j];
      if (next.trim() && next.length - next.trimStart().length <= baseIndent) break;
      collected.push(next);
    }
    return collected.join("\n");
  }
  throw new Error(`Missing block scalar ${key}`);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function makeHarness({ pr, commits = [], comments = [], ledger = null, branchExists = true }: Record<string, any>) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const state: Record<string, any> = {
    ledger,
    ledgerSha: ledger ? "ledger-sha-initial" : null,
    branchCreated: false,
    statuses: [],
    createdComments: [],
    updatedComments: [],
    fileWrites: [],
    refs: [],
  };
  const rest = {
    pulls: { get: async () => ({ data: pr }), listCommits: async () => ({ data: commits }) },
    issues: {
      listComments: async () => ({ data: comments }),
      createComment: async (input: unknown) => {
        state.createdComments.push(input);
        return { data: { id: 900 + state.createdComments.length } };
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      updateComment: async (input: any) => {
        state.updatedComments.push(input);
        return { data: { id: input.comment_id } };
      },
    },
    repos: {
      getContent: async () => {
        if (!state.ledger) throw httpErr(404);
        return { data: { sha: state.ledgerSha, content: b64Json(state.ledger) } };
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      createOrUpdateFileContents: async (input: any) => {
        state.fileWrites.push(input);
        state.ledger = JSON.parse(Buffer.from(input.content, "base64").toString("utf8"));
        state.ledgerSha = `ledger-sha-${state.fileWrites.length}`;
        return { data: { content: { sha: state.ledgerSha }, commit: { sha: "write-commit" } } };
      },
      createCommitStatus: async (input: unknown) => {
        state.statuses.push(input);
        return { data: {} };
      },
    },
    git: {
      getRef: async () => {
        if (branchExists || state.branchCreated) return { data: { object: { sha: "branch-sha" } } };
        throw httpErr(404);
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      createBlob: async (input: any) => {
        state.ledger = JSON.parse(input.content);
        return { data: { sha: "blob-sha" } };
      },
      createTree: async () => ({ data: { sha: "tree-sha" } }),
      createCommit: async () => ({ data: { sha: "orphan-commit-sha" } }),
      createRef: async (input: unknown) => {
        state.refs.push(input);
        state.branchCreated = true;
        return { data: {} };
      },
    },
  };
  const github = {
    rest,
    paginate: async (method: unknown) =>
      method === rest.pulls.listCommits ? commits : method === rest.issues.listComments ? comments : [],
  };
  return { github, state };
}

beforeAll(async () => {
  cla = await import(pathToFileURL(CLA_MODULE_PATH).href);
});

describe("CLA workflow security invariants", () => {
  it("enforces pinned Node 24 actions, PR-scoped concurrency, and trusted default_branch checkout", () => {
    const text = readFileSync(WORKFLOW_PATH, "utf8");
    const topKeys = new Set(Array.from(text.matchAll(/^([A-Za-z_][A-Za-z0-9_-]*):(?:\s|$)/gm), (m) => m[1]));
    expect([...topKeys]).toEqual(expect.arrayContaining(["name", "on", "permissions", "jobs"]));
    expect(topKeys.has("concurrency")).toBe(false);

    expect(text).toContain("group: cla-${{ github.event.pull_request.number || github.event.issue.number }}");
    expect(text).toContain("cancel-in-progress: false");
    expect(text).toContain("ref: ${{ github.event.repository.default_branch }}");
    expect(text).toContain("persist-credentials: false");
    expect(text).toContain("sparse-checkout-cone-mode: false");
    expect(text).not.toMatch(/refs\/pull\/|github\.event\.pull_request\.head/);

    const uses = Array.from(text.matchAll(/^\s*uses:\s*([^\s#]+)/gm), (m) => m[1]);
    expect(uses).toEqual([CHECKOUT_PIN, GITHUB_SCRIPT_PIN]);

    const script = extractBlockScalar(text, "script");
    expect(script).not.toContain("${{ github.event.");
    expect(script).toContain("pathToFileURL");
    expect(script).toContain("GITHUB_WORKSPACE");
    expect(script).not.toMatch(/import\(['"]\.\//);
  });
});

describe("cla-core.mjs unit, CAS, and mocked integration behavior", () => {
  it("validates comment matching, numeric IDs, exemptions, unlinked commits without PII, and bot lookup", () => {
    expect(cla.SIGN_PHRASE).toBe(SIGN_PHRASE);
    expect(cla.STATUS_CONTEXT).toBe("CLA / signature");
    expect(cla.isExactSignComment(SIGN_PHRASE)).toBe(true);
    expect(cla.isExactSignComment(SIGN_PHRASE.slice(0, -1))).toBe(true);
    expect(cla.isExactSignComment(`> ${SIGN_PHRASE}`)).toBe(false);
    expect(cla.isExactSignComment(`\`${SIGN_PHRASE}\``)).toBe(false);
    expect(cla.isRecheckComment(" ReChEcK\n")).toBe(true);
    expect(cla.normalizeUserId("123")).toBe(123);
    expect(cla.normalizeUserId("0")).toBeNull();
    expect(cla.isExemptUser({ login: "insightflo", type: "User" }, ["insightflo"])).toBe(true);
    expect(cla.isExemptUser({ login: "dependabot[bot]", type: "User" }, ["insightflo"])).toBe(true);
    expect(cla.isExemptUser({ login: "external", type: "User" }, ["insightflo"])).toBe(false);

    const author = { id: "100", login: "author", type: "User" };
    const collected = cla.collectPrContributors({
      pr: { user: author },
      commits: [
        { sha: "aaaaaaa1111111", author },
        { sha: "bbbbbbb2222222", author: null, commit: { author: { email: "leak@example.com" } } },
        { sha: "ccccccc3333333", author: { id: 1, login: "insightflo", type: "User" } },
      ],
      allowlist: ["insightflo"],
    });
    expect(collected.contributors.map((c: { id: number }) => c.id)).toEqual([100]);
    expect(collected.unlinkedCommits).toEqual(["bbbbbbb"]);
    expect(JSON.stringify(collected)).not.toContain("leak@example.com");

    const ledger = { version: 1, signatures: [{ id: "100", login: "old-name" }] };
    expect(cla.isContributorSigned({ id: 100, login: "new-name" }, ledger)).toBe(true);
    expect(cla.isContributorSigned({ id: 101, login: "old-name" }, ledger)).toBe(false);

    const spoof = { id: 10, body: cla.CLA_COMMENT_MARKER, user: { login: "attacker", type: "User" } };
    const bot = { id: 11, body: cla.CLA_COMMENT_MARKER, user: { login: "github-actions[bot]", type: "Bot" } };
    expect(cla.findBotClaComment([spoof, bot])?.id).toBe(11);
    expect(cla.findBotClaComment([spoof])).toBeNull();
  });

  it("handles CAS races: 422 createRef fallback, existing branch missing file, and 409 reload retry", async () => {
    let createRefCalls = 0;
    const createCalls: Record<string, unknown>[] = [];
    const raceRes = await cla.saveLedgerWithCas({
      owner: "insightflo",
      repo: "paperwork-runtime",
      newSignatures: [{ id: 100, login: "author" }],
      github: {
        rest: {
          repos: {
            getContent: async () => { throw httpErr(404); },
            createOrUpdateFileContents: async (input: Record<string, unknown>) => {
              createCalls.push(input);
              return { data: { content: { sha: "file-sha" }, commit: { sha: "file-commit" } } };
            },
          },
          git: {
            getRef: async () => (createRefCalls === 0 ? Promise.reject(httpErr(404)) : { data: { object: { sha: "b" } } }),
            createBlob: async () => ({ data: { sha: "blob-sha" } }),
            createTree: async () => ({ data: { sha: "tree-sha" } }),
            createCommit: async () => ({ data: { sha: "orphan-commit" } }),
            createRef: async () => { createRefCalls += 1; throw httpErr(422); },
          },
        },
      },
    });
    expect(createRefCalls).toBe(1);
    expect(createCalls).toHaveLength(1);
    expect(Object.hasOwn(createCalls[0], "sha")).toBe(false);
    expect(raceRes.ledger.signatures[0].id).toBe(100);

    let getCount = 0;
    const updateCalls: Record<string, unknown>[] = [];
    const retryRes = await cla.saveLedgerWithCas({
      owner: "insightflo",
      repo: "paperwork-runtime",
      newSignatures: [{ id: 100, login: "author" }],
      github: {
        rest: {
          repos: {
            getContent: async () => {
              getCount += 1;
              return { data: { sha: getCount === 1 ? "sha-old" : "sha-new", content: b64Json({ version: 1, signatures: [] }) } };
            },
            createOrUpdateFileContents: async (input: Record<string, unknown>) => {
              updateCalls.push(input);
              if (updateCalls.length === 1) throw httpErr(409);
              return { data: { content: { sha: "sha-written" }, commit: { sha: "commit-written" } } };
            },
          },
          git: { getRef: async () => ({ data: {} }) },
        },
      },
    });
    expect(getCount).toBe(2);
    expect(updateCalls.map((c) => c.sha)).toEqual(["sha-old", "sha-new"]);
    expect(retryRes.ledger.signatures[0].id).toBe(100);
  });

  it("runs end-to-end PR scenarios without core.setFailed, email PII leaks, or bystander spoofing", async () => {
    const claText = "# CLA\n\n**Version:** 1.0\n";
    const externalUser = { id: 100, login: "external-author", type: "User" };
    const failed: string[] = [];
    const core = { info: () => {}, warning: () => {}, setFailed: (m: unknown) => failed.push(String(m)) };
    const repo = { owner: "insightflo", repo: "paperwork-runtime" };

    const internalPr = { number: 1, user: { id: 1, login: "insightflo", type: "User" }, head: { sha: "h1" } };
    const h1 = makeHarness({ pr: internalPr, commits: [{ sha: "1111111", author: internalPr.user }] });
    const r1 = await cla.runClaCheck({ github: h1.github, context: { repo, payload: { pull_request: internalPr } }, core, claText, config: { allowlist: "insightflo" } });
    expect(r1.state).toBe("success");
    expect(h1.state.createdComments).toHaveLength(0);

    const extPr = { number: 2, user: externalUser, head: { sha: "h2" } };
    const h2 = makeHarness({
      pr: extPr,
      commits: [{ sha: "aaaaaaa111", author: externalUser }, { sha: "abcdef1234", author: null, commit: { author: { email: "secret@example.com" } } }],
      comments: [{ id: 21, body: SIGN_PHRASE, user: { id: 200, login: "bystander", type: "User" } }],
    });
    const r2 = await cla.runClaCheck({ github: h2.github, context: { repo, payload: { pull_request: extPr } }, core, claText, config: { allowlist: "insightflo" } });
    expect(r2.state).toBe("failure");
    expect(h2.state.fileWrites).toHaveLength(0);
    expect(h2.state.createdComments[0].body).toContain("abcdef1");
    expect(h2.state.createdComments[0].body).not.toContain("secret@example.com");

    const recheckPr = { number: 4, user: externalUser, head: { sha: "h4" } };
    const h4 = makeHarness({
      pr: recheckPr,
      commits: [{ sha: "ccccccc111", author: externalUser }],
      comments: [
        { id: 55, body: `${cla.CLA_COMMENT_MARKER}\nold`, user: { id: 999, login: "github-actions[bot]", type: "Bot" } },
        { id: 54, body: `${cla.CLA_COMMENT_MARKER}\nspoof`, user: { id: 200, login: "attacker", type: "User" } },
        { id: 56, body: SIGN_PHRASE, created_at: "2026-12-10T02:00:00Z", user: externalUser },
      ],
      branchExists: false,
    });
    const r4 = await cla.runClaCheck({ github: h4.github, context: { repo, payload: { issue: { number: 4 } } }, core, claText, config: { allowlist: "insightflo" } });
    expect(r4.state).toBe("success");
    expect(h4.state.refs[0].ref).toBe("refs/heads/cla-signatures");
    expect(h4.state.updatedComments[0].comment_id).toBe(55);

    const renamedPr = { number: 5, user: { id: 100, login: "renamed-author", type: "User" }, head: { sha: "h5" } };
    const h5 = makeHarness({
      pr: renamedPr,
      commits: [{ sha: "ddddddd111", author: renamedPr.user }],
      ledger: { version: 1, signatures: [{ id: 100, login: "external-author", prNumber: 4 }] },
    });
    const r5 = await cla.runClaCheck({ github: h5.github, context: { repo, payload: { pull_request: renamedPr } }, core, claText, config: { allowlist: "insightflo" } });
    expect(r5.state).toBe("success");
    expect(h5.state.createdComments).toHaveLength(0);
    expect(failed).toHaveLength(0);
  });
});
