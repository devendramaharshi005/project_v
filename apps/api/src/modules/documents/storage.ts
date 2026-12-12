import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, readdir, readFile, rename, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { env } from '../../config/env.js';

/**
 * Private local file storage. Keys are server-generated UUIDs; user-supplied
 * names never touch the filesystem. Files are only ever streamed through the
 * authorized /documents/:id/file route.
 */
const ROOT = path.resolve(env.STORAGE_DIR);
export const TMP_DIR = path.join(ROOT, 'tmp');
const KEY_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.pdf$/;

export async function ensureStorageDirs(): Promise<void> {
  await mkdir(TMP_DIR, { recursive: true, mode: 0o700 });
}

function resolveKey(key: string): string {
  if (!KEY_RE.test(key)) throw new Error('Invalid storage key');
  const full = path.join(ROOT, key);
  if (path.dirname(full) !== ROOT) throw new Error('Invalid storage key');
  return full;
}

export const storage = {
  /** Moves a fully received temp upload into permanent storage; returns its new key. */
  async commitTemp(tempPath: string): Promise<string> {
    const resolved = path.resolve(tempPath);
    if (path.dirname(resolved) !== TMP_DIR) throw new Error('Invalid temp path');
    const key = `${randomUUID()}.pdf`;
    await rename(resolved, resolveKey(key));
    return key;
  },
  read(key: string): Promise<Buffer> {
    return readFile(resolveKey(key));
  },
  stream(key: string) {
    return createReadStream(resolveKey(key));
  },
  /** Idempotent: a missing file counts as removed. */
  async remove(key: string): Promise<void> {
    try {
      await unlink(resolveKey(key));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  },
  /** Lists stored keys older than `minAgeMs` (for orphan sweeping). */
  async listOlderThan(minAgeMs: number): Promise<string[]> {
    const now = Date.now();
    const keys: string[] = [];
    for (const name of await readdir(ROOT)) {
      if (!KEY_RE.test(name)) continue;
      const info = await stat(path.join(ROOT, name)).catch(() => null);
      if (info && now - info.mtimeMs > minAgeMs) keys.push(name);
    }
    return keys;
  },
  async sweepTemp(minAgeMs: number): Promise<number> {
    let removed = 0;
    const now = Date.now();
    for (const name of await readdir(TMP_DIR).catch(() => [] as string[])) {
      const full = path.join(TMP_DIR, name);
      const info = await stat(full).catch(() => null);
      if (info?.isFile() && now - info.mtimeMs > minAgeMs) {
        await unlink(full).catch(() => undefined);
        removed++;
      }
    }
    return removed;
  },
};

/** Reads the first bytes and hashes the whole file in one streaming pass. */
export async function inspectUpload(filePath: string): Promise<{ isPdf: boolean; checksum: string; size: number }> {
  const handle = await open(filePath, 'r');
  try {
    const head = Buffer.alloc(1024);
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    // PDF header may be preceded by a few junk bytes; spec allows it within the first 1024.
    const isPdf = head.subarray(0, bytesRead).includes(Buffer.from('%PDF-'));
    const hash = createHash('sha256');
    let size = 0;
    for await (const chunk of handle.createReadStream({ start: 0, autoClose: false })) {
      hash.update(chunk as Buffer);
      size += (chunk as Buffer).length;
    }
    return { isPdf, checksum: hash.digest('hex'), size };
  } finally {
    await handle.close();
  }
}
