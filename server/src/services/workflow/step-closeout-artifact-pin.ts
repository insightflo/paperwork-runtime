import { constants } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { unprocessable } from "../../errors.js";
import { isPathInsideOrEqual } from "../work-products/output-paths.js";
import type { PinnedProducerSealFile, ProducerSealReadStreamFactory } from "../work-products/producer-seal.js";
import { canonicalWorkflowLocalArtifactPath } from "./local-artifact-registration.js";

export const CLOSEOUT_ARTIFACT_MAX_BYTES = 64 * 1024 * 1024;
const invalidPath = "step_closeout_artifact_invalid";

export type CloseoutArtifactPinningHooks = {
  beforeOpen?: (artifactPath: string) => void | Promise<void>;
  createReadStream?: ProducerSealReadStreamFactory;
};

export type PinnedCloseoutArtifact = {
  path: string;
  sizeBytes: number;
  sealFile: PinnedProducerSealFile;
  close: () => Promise<void>;
};

function invalidArtifact(): never {
  throw unprocessable(invalidPath);
}

async function assertNoSymlinkedComponents(base: string, relative: string) {
  let current = base;
  for (const part of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    const component = await lstat(current).catch(() => null);
    if (!component || component.isSymbolicLink()) invalidArtifact();
  }
}

function sameInode(left: { dev: number; ino: number }, right: { dev: number; ino: number }) {
  return left.dev === right.dev && left.ino === right.ino;
}

async function openPinnedArtifact(candidate: string, stats: { dev: number; ino: number; size: number }) {
  let handle: FileHandle;
  try {
    handle = await open(candidate, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  } catch {
    invalidArtifact();
  }
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.size <= 0 || opened.size > CLOSEOUT_ARTIFACT_MAX_BYTES
      || opened.size !== stats.size || !sameInode(opened, stats)) invalidArtifact();
    const current = await lstat(candidate).catch(() => null);
    if (!current?.isFile() || current.isSymbolicLink() || !sameInode(current, opened)) invalidArtifact();
    return { handle, opened };
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

export async function pinCloseoutArtifact(input: {
  workspaceRoot: string;
  stepOutputDir: string;
  artifactPath: string;
  contractFileNames: readonly string[];
}, hooks: CloseoutArtifactPinningHooks = {}): Promise<PinnedCloseoutArtifact> {
  const workspaceRoot = canonicalWorkflowLocalArtifactPath(input.workspaceRoot);
  const root = canonicalWorkflowLocalArtifactPath(input.stepOutputDir);
  const candidate = canonicalWorkflowLocalArtifactPath(input.artifactPath);
  if (!isPathInsideOrEqual(root, workspaceRoot) || root === workspaceRoot) invalidArtifact();
  if (!isPathInsideOrEqual(candidate, root) || candidate === root) invalidArtifact();
  const relative = path.relative(root, candidate);
  if (input.contractFileNames.length > 0
    && !input.contractFileNames.some((name) => name.normalize("NFC") === relative)) invalidArtifact();
  const stats = await lstat(candidate).catch(() => null);
  if (!stats?.isFile() || stats.isSymbolicLink() || stats.size <= 0 || stats.size > CLOSEOUT_ARTIFACT_MAX_BYTES) invalidArtifact();
  const [realWorkspaceRoot, realRoot, realCandidate] = await Promise.all([
    realpath(workspaceRoot).catch(() => null),
    realpath(root).catch(() => null),
    realpath(candidate).catch(() => null),
  ]);
  if (!realWorkspaceRoot || !realRoot || !realCandidate
    || !isPathInsideOrEqual(realRoot, realWorkspaceRoot)
    || !isPathInsideOrEqual(realCandidate, realRoot)) invalidArtifact();
  await assertNoSymlinkedComponents(workspaceRoot, path.relative(workspaceRoot, root));
  await assertNoSymlinkedComponents(root, relative);
  await hooks.beforeOpen?.(candidate);

  const { handle, opened } = await openPinnedArtifact(candidate, stats);
  return {
    path: candidate,
    sizeBytes: opened.size,
    sealFile: { handle, maxBytes: CLOSEOUT_ARTIFACT_MAX_BYTES, createReadStream: hooks.createReadStream },
    close: () => handle.close(),
  };
}
