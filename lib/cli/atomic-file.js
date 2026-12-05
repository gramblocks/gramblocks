import { randomUUID } from "node:crypto";
import { link, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

/** Stage alongside the destination so the commit stays on the same filesystem. */
export async function writeAtomic(destination, content, { create = false, beforeCommit, mode } = {}) {
  const temporary = path.join(path.dirname(destination), `.gramblocks-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, content, { flag: "wx", mode });
    await beforeCommit?.();
    if (create) await link(temporary, destination);
    else await rename(temporary, destination);
  } finally {
    // After a successful rename the temporary path is already gone.
    await unlink(temporary).catch(() => {});
  }
}
