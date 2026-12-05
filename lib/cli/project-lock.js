import { randomUUID } from "node:crypto";
import { lstat, open, readFile, unlink } from "node:fs/promises";
import path from "node:path";
import { CliError } from "./errors.js";

export const PROJECT_LOCK_NAME = ".gramblocks-install.lock";

/**
 * Serialize project installs. Only the holder that still owns the lock file
 * may delete it — a replaced lock is left alone so cleanup cannot steal another
 * process's lock. Cleanup failures never mask the original install error.
 *
 * @template T
 * @param {string} projectRoot
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withProjectLock(projectRoot, fn) {
  const lockPath = path.join(projectRoot, PROJECT_LOCK_NAME);
  const token = `${process.pid}\n${randomUUID()}\n`;
  let handle;
  try {
    handle = await open(lockPath, "wx", 0o600);
  } catch (err) {
    const code = /** @type {NodeJS.ErrnoException} */ (err).code;
    if (code === "EEXIST") {
      throw new CliError(
        `Project has an install lock at ${lockPath}. If the owner has exited, remove the lock and run status before retrying.`,
        { code: "LOCK_HELD", details: { lockPath } },
      );
    }
    throw new CliError(`Cannot acquire install lock: ${errMessage(err)}`, { code: "LOCK_ERROR" });
  }

  /** @type {unknown} */
  let failure = null;
  /** @type {T | undefined} */
  let result;
  try {
    await handle.writeFile(token);
    result = await fn();
  } catch (err) {
    failure = err;
  }

  try {
    const [held, current] = await Promise.all([handle.stat(), lstat(lockPath)]);
    if (current.isFile() && held.ino === current.ino && held.dev === current.dev
        && current.size === token.length && await readFile(lockPath, "utf8") === token) {
      await unlink(lockPath);
    }
  } catch (cleanupErr) {
    if (cleanupErr.code === "ENOENT") {
      if (failure != null) throw failure;
      return /** @type {T} */ (result);
    }
    const cleanupMessage = `Failed to release install lock at ${lockPath}: ${errMessage(cleanupErr)}`;
    if (failure instanceof CliError) {
      failure.details = {
        ...(failure.details && typeof failure.details === "object" ? failure.details : {}),
        cleanupError: cleanupMessage,
      };
    } else if (failure instanceof Error) {
      failure.message = `${failure.message} (${cleanupMessage})`;
    } else if (failure != null) {
      failure = new CliError(`${String(failure)} (${cleanupMessage})`, { code: "LOCK_CLEANUP" });
    } else {
      failure = new CliError(cleanupMessage, { code: "LOCK_CLEANUP", details: { lockPath } });
    }
  } finally {
    await handle.close().catch(() => {});
  }

  if (failure != null) throw failure;
  return /** @type {T} */ (result);
}

/**
 * @param {unknown} err
 */
function errMessage(err) {
  return err instanceof Error ? err.message : String(err);
}
