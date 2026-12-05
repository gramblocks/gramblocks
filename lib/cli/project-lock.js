import { open, unlink, readFile } from "node:fs/promises";
import path from "node:path";
import { CliError } from "./errors.js";

export const PROJECT_LOCK_NAME = ".gramblocks-install.lock";

/**
 * Serialize install/update against a project via an exclusive lock file.
 * Recovers when the holder PID is no longer alive.
 *
 * @param {string} projectRoot
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 * @template T
 */
export async function withProjectLock(projectRoot, fn) {
  const lockPath = path.join(projectRoot, PROJECT_LOCK_NAME);
  const handle = await acquire(lockPath);
  try {
    return await fn();
  } finally {
    await release(lockPath, handle);
  }
}

/**
 * @param {string} lockPath
 */
async function acquire(lockPath) {
  const payload = `${process.pid}\n`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fh = await open(lockPath, "wx");
      await fh.writeFile(payload, "utf8");
      return fh;
    } catch (err) {
      const code = /** @type {NodeJS.ErrnoException} */ (err).code;
      if (code !== "EEXIST") {
        throw new CliError(`Failed to acquire install lock: ${errMessage(err)}`, {
          code: "LOCK_ERROR",
        });
      }
      const recovered = await maybeRecoverStale(lockPath);
      if (!recovered) {
        let holder = "unknown";
        try {
          holder = (await readFile(lockPath, "utf8")).trim() || holder;
        } catch {
          // ignore
        }
        throw new CliError(
          `Another gramblocks install is in progress (lock ${PROJECT_LOCK_NAME}, holder pid ${holder}).`,
          { code: "LOCK_HELD" },
        );
      }
    }
  }
  throw new CliError(`Failed to acquire install lock at ${lockPath}`, { code: "LOCK_ERROR" });
}

/**
 * @param {string} lockPath
 */
async function maybeRecoverStale(lockPath) {
  let text;
  try {
    text = await readFile(lockPath, "utf8");
  } catch {
    return false;
  }
  const pid = Number.parseInt(text.trim(), 10);
  if (!Number.isFinite(pid) || pid <= 0) {
    try {
      await unlink(lockPath);
      return true;
    } catch {
      return false;
    }
  }
  if (isAlive(pid)) return false;
  try {
    await unlink(lockPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {number} pid
 */
function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return /** @type {NodeJS.ErrnoException} */ (err).code !== "ESRCH";
  }
}

/**
 * @param {string} lockPath
 * @param {import('node:fs/promises').FileHandle} handle
 */
async function release(lockPath, handle) {
  try {
    await handle.close();
  } catch {
    // ignore
  }
  try {
    await unlink(lockPath);
  } catch {
    // ignore — interruption may leave the lock; next run recovers if PID is dead
  }
}

/**
 * @param {unknown} err
 */
function errMessage(err) {
  return err instanceof Error ? err.message : String(err);
}
