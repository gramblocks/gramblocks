import { readFile, writeFile, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { CliError } from "./errors.js";

export const LOCKFILE_NAME = ".gramblocks-lock.json";

/**
 * @typedef {{
 *   version: string,
 *   files: Record<string, string>,
 * }} LockBlock
 *
 * @typedef {{
 *   schemaVersion: 1,
 *   blocks: Record<string, LockBlock>,
 * }} Lockfile
 */

/**
 * @returns {Lockfile}
 */
export function emptyLockfile() {
  return { schemaVersion: 1, blocks: {} };
}

/**
 * @param {string} projectRoot
 */
export function lockfilePath(projectRoot) {
  return path.join(projectRoot, LOCKFILE_NAME);
}

/**
 * @param {string} projectRoot
 * @returns {Promise<Lockfile>}
 */
export async function readLockfile(projectRoot) {
  const fp = lockfilePath(projectRoot);
  let text;
  try {
    text = await readFile(fp, "utf8");
  } catch (err) {
    const code = /** @type {NodeJS.ErrnoException} */ (err).code;
    if (code === "ENOENT") return emptyLockfile();
    throw new CliError(`Failed to read ${LOCKFILE_NAME}: ${errMessage(err)}`, {
      code: "BAD_LOCKFILE",
    });
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new CliError(`${LOCKFILE_NAME} is not valid JSON: ${errMessage(err)}`, {
      code: "BAD_LOCKFILE",
    });
  }

  return validateLockfile(parsed);
}

/**
 * @param {unknown} value
 * @returns {Lockfile}
 */
export function validateLockfile(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new CliError(`${LOCKFILE_NAME} must be an object`, { code: "BAD_LOCKFILE" });
  }
  const v = /** @type {Record<string, unknown>} */ (value);
  if (v.schemaVersion !== 1) {
    throw new CliError(`${LOCKFILE_NAME} has unsupported schemaVersion`, {
      code: "BAD_LOCKFILE",
    });
  }
  if (!v.blocks || typeof v.blocks !== "object" || Array.isArray(v.blocks)) {
    throw new CliError(`${LOCKFILE_NAME} blocks must be an object`, { code: "BAD_LOCKFILE" });
  }

  /** @type {Record<string, LockBlock>} */
  const blocks = {};
  for (const [id, raw] of Object.entries(/** @type {Record<string, unknown>} */ (v.blocks))) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new CliError(`${LOCKFILE_NAME} block ${id} is invalid`, { code: "BAD_LOCKFILE" });
    }
    const b = /** @type {Record<string, unknown>} */ (raw);
    if (typeof b.version !== "string") {
      throw new CliError(`${LOCKFILE_NAME} block ${id} missing version`, {
        code: "BAD_LOCKFILE",
      });
    }
    if (!b.files || typeof b.files !== "object" || Array.isArray(b.files)) {
      throw new CliError(`${LOCKFILE_NAME} block ${id} missing files`, {
        code: "BAD_LOCKFILE",
      });
    }
    /** @type {Record<string, string>} */
    const files = {};
    for (const [p, digest] of Object.entries(/** @type {Record<string, unknown>} */ (b.files))) {
      if (typeof digest !== "string") {
        throw new CliError(`${LOCKFILE_NAME} block ${id} file ${p} digest invalid`, {
          code: "BAD_LOCKFILE",
        });
      }
      files[p] = digest;
    }
    blocks[id] = { version: b.version, files };
  }

  return { schemaVersion: 1, blocks };
}

/**
 * Atomically write the lockfile. Uses a sibling temp file + rename.
 * If the process is interrupted after some block files were written but before
 * this rename completes, `gramblocks status` reports conservative conflicts
 * (missing lock entries / digest drift) and will not overwrite local edits.
 *
 * @param {string} projectRoot
 * @param {Lockfile} lock
 */
export async function writeLockfile(projectRoot, lock) {
  const fp = lockfilePath(projectRoot);
  const tmp = `${fp}.${process.pid}.${Date.now()}.tmp`;
  const body = `${JSON.stringify(lock, null, 2)}\n`;
  await writeFile(tmp, body, "utf8");
  try {
    await rename(tmp, fp);
  } catch (err) {
    try {
      await unlink(tmp);
    } catch {
      // ignore
    }
    throw new CliError(`Failed to write ${LOCKFILE_NAME}: ${errMessage(err)}`, {
      code: "BAD_LOCKFILE",
    });
  }
}

/**
 * @param {unknown} err
 */
function errMessage(err) {
  return err instanceof Error ? err.message : String(err);
}
