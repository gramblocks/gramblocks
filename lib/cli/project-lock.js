import { open, unlink } from "node:fs/promises";
import path from "node:path";
import { CliError } from "./errors.js";

export const PROJECT_LOCK_NAME = ".gramblocks-install.lock";

export async function withProjectLock(projectRoot, fn) {
  const lockPath = path.join(projectRoot, PROJECT_LOCK_NAME);
  let handle;
  try {
    handle = await open(lockPath, "wx", 0o600);
  } catch (err) {
    if (err.code === "EEXIST") {
      throw new CliError(
        `Project has an install lock at ${lockPath}. If the owner has exited, remove the lock and run status before retrying.`,
        { code: "LOCK_HELD" },
      );
    }
    throw new CliError(`Cannot acquire install lock: ${err.message}`, { code: "LOCK_ERROR" });
  }
  try {
    await handle.writeFile(`${process.pid}\n`);
    return await fn();
  } finally {
    await handle.close();
    await unlink(lockPath);
  }
}
