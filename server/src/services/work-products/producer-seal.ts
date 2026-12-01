import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { conflict } from "../../errors.js";
import { preserveProducerMetadata, type registeredProducer } from "./producer-provenance.js";

type LocalProduct = { metadata?: Record<string, unknown> | null; url?: string | null };

export type ProducerSealReadStreamFactory = (
  handle: FileHandle,
  options: { start: number; end: number },
) => AsyncIterable<Uint8Array>;

export type PinnedProducerSealFile = {
  handle: FileHandle;
  maxBytes?: number;
  createReadStream?: ProducerSealReadStreamFactory;
};

export function metadataPath(metadata: unknown): string | null {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return null;
  const value = (metadata as Record<string, unknown>).path;
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function resolveWorkProductLocalFilePath(product: LocalProduct): string | null {
  const localPath = metadataPath(product.metadata);
  if (localPath && path.isAbsolute(localPath)) return localPath;
  const url = product.url?.trim();
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "file:") return null;
    return fileURLToPath(parsed);
  } catch {
    return null;
  }
}

/** Measure the same regular-file descriptor, bounded in memory, without trusting caller digests. */
async function productionSeal(file: string | PinnedProducerSealFile) {
  const pinned = typeof file !== "string";
  const handle = pinned ? file.handle : await open(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const before = await handle.stat();
    if (!before.isFile()) throw new Error("workproduct_producer_file_not_regular");
    const maxBytes = pinned ? file.maxBytes : undefined;
    if (maxBytes !== undefined && before.size > maxBytes) throw new Error("workproduct_producer_file_too_large");
    const hash = createHash("sha256");
    let byteSize = 0;
    // Never chase a concurrently growing file; compare its final size/timestamps below.
    const readEnd = maxBytes === undefined ? before.size - 1 : maxBytes;
    if (readEnd >= 0) {
      const stream = pinned && file.createReadStream
        ? file.createReadStream(handle, { start: 0, end: readEnd })
        : handle.createReadStream({ start: 0, end: readEnd, autoClose: false });
      for await (const chunk of stream) {
        byteSize += chunk.length;
        if (maxBytes !== undefined && byteSize > maxBytes) throw new Error("workproduct_producer_file_too_large");
        hash.update(chunk);
      }
    }
    const after = await handle.stat();
    if (byteSize !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs
      || after.ctimeMs !== before.ctimeMs) throw new Error("workproduct_producer_file_changed");
    return { sha256: hash.digest("hex"), byteSize };
  } finally {
    if (!pinned) await handle.close();
  }
}

export type ProductionSeal = { sha256: string; byteSize: number };

/** Called only after registeredProducer's original admission/fence checks, inside the write transaction.
 * Return the same measurement separately for the progress audit; never remeasure or read caller hashes.
 */
export async function sealProducerWrite(product: LocalProduct & { provider: string },
  producer: Awaited<ReturnType<typeof registeredProducer>>,
  pinnedFile?: PinnedProducerSealFile): Promise<{
    metadata: Record<string, unknown>; seal: ProductionSeal | null;
  }> {
  const metadata = preserveProducerMetadata(product.metadata, producer);
  if (producer?.schemaVersion !== "workflow.work-product-producer.v1"
    || !["local", "local_file"].includes(product.provider)) return { metadata, seal: null };
  const file = resolveWorkProductLocalFilePath(product);
  try {
    if (!file) throw new Error("workproduct_producer_path_missing");
    const seal = await productionSeal(pinnedFile ?? file);
    metadata.workflowProducer = { ...producer, ...seal };
    // Cross-run seed/QA consumers read this digest; it must be the same measured bytes.
    metadata.sha256 = seal.sha256;
    return { metadata, seal };
  } catch {
    // A new local write cannot silently become a legacy, unsealed record.
    throw conflict("workproduct_producer_file_unreadable");
  }
}
