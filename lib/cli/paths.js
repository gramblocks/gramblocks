import { lstat, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { CliError } from "./errors.js";

const ENDPOINT_RE = /^gramblocks_[a-z][a-z0-9_]*\.js$/;

/**
 * Allowed install destinations per docs/block-contract.md.
 * @param {string} relPosix
 * @returns {boolean}
 */
export function isAllowedInstallPath(relPosix) {
  if (!relPosix || relPosix.includes("\0") || relPosix.includes("\\")) {
    return false;
  }
  if (path.posix.normalize(relPosix) !== relPosix) {
    return false;
  }
  if (relPosix.startsWith("/")) {
    return false;
  }
  const segments = relPosix.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) {
    return false;
  }

  if (relPosix.startsWith("tgcloud/lib/gramblocks/")) {
    const rest = relPosix.slice("tgcloud/lib/gramblocks/".length);
    return rest.endsWith(".js") && rest.length > 3;
  }

  if (relPosix.startsWith("tgcloud/endpoints/")) {
    const name = relPosix.slice("tgcloud/endpoints/".length);
    return ENDPOINT_RE.test(name) && !name.includes("/");
  }

  if (relPosix.startsWith("gramblocks-web/")) {
    const rest = relPosix.slice("gramblocks-web/".length);
    return rest.endsWith(".js") && rest.length > 3;
  }

  return false;
}

/**
 * Canonicalize a user-selected project root. Symlinks at the root are resolved.
 * @param {string} cwd
 * @returns {Promise<string>}
 */
export async function resolveProjectRoot(cwd) {
  const abs = path.resolve(cwd);
  let st;
  try {
    st = await stat(abs);
  } catch (err) {
    const code = /** @type {NodeJS.ErrnoException} */ (err).code;
    if (code === "ENOENT") {
      throw new CliError(`Project path does not exist: ${abs}`, { code: "BAD_PROJECT" });
    }
    throw new CliError(`Cannot access project path ${abs}: ${errMessage(err)}`, {
      code: "BAD_PROJECT",
    });
  }
  if (!st.isDirectory()) {
    throw new CliError(`Project path is not a directory: ${abs}`, { code: "BAD_PROJECT" });
  }
  return realpath(abs);
}

/**
 * Require an existing modern tgcloud/ directory under the project root.
 * @param {string} projectRoot
 */
export async function assertModernTgcloud(projectRoot) {
  const tg = path.join(projectRoot, "tgcloud");
  let st;
  try {
    st = await lstat(tg);
  } catch (err) {
    const code = /** @type {NodeJS.ErrnoException} */ (err).code;
    if (code === "ENOENT") {
      throw new CliError(
        `Missing tgcloud/ directory in ${projectRoot}. GramBlocks installs into existing Telegram Serverless projects.`,
        { code: "MISSING_TGCLOUD" },
      );
    }
    throw new CliError(`Cannot access tgcloud/ in ${projectRoot}: ${errMessage(err)}`, {
      code: "BAD_PROJECT",
    });
  }
  if (st.isSymbolicLink()) {
    throw new CliError(
      `tgcloud/ must be a real directory, not a symlink: ${tg}`,
      { code: "SYMLINK_BLOCKED" },
    );
  }
  if (!st.isDirectory()) {
    throw new CliError(`tgcloud/ is not a directory: ${tg}`, { code: "BAD_PROJECT" });
  }
}

/**
 * Ensure every path segment from projectRoot to relPosix is free of symlinks.
 * Missing final file is OK; intermediate directories must exist as real dirs or be creatable
 * (missing intermediates are fine during preflight — creation uses mkdir).
 * Existing segments must not be symlinks. Rejects escape outside projectRoot.
 *
 * @param {string} projectRoot realpath'd
 * @param {string} relPosix
 * @returns {Promise<string>} absolute destination path
 */
export async function assertSafeDestination(projectRoot, relPosix) {
  if (!isAllowedInstallPath(relPosix)) {
    throw new CliError(
      `File path outside install boundary: ${relPosix}. Allowed: tgcloud/lib/gramblocks/**/*.js, tgcloud/endpoints/gramblocks_*.js, gramblocks-web/**/*.js`,
      { code: "PATH_SCOPE" },
    );
  }

  const abs = path.resolve(projectRoot, ...relPosix.split("/"));
  const relToRoot = path.relative(projectRoot, abs);
  if (relToRoot.startsWith("..") || path.isAbsolute(relToRoot)) {
    throw new CliError(`Path escapes project root: ${relPosix}`, { code: "PATH_TRAVERSAL" });
  }

  const segments = relPosix.split("/");
  let current = projectRoot;
  for (let i = 0; i < segments.length; i++) {
    current = path.join(current, segments[i]);
    let st;
    try {
      st = await lstat(current);
    } catch (err) {
      const code = /** @type {NodeJS.ErrnoException} */ (err).code;
      if (code === "ENOENT") {
        // Remaining segments do not exist yet — OK.
        break;
      }
      throw new CliError(`Cannot inspect path ${current}: ${errMessage(err)}`, {
        code: "PATH_INSPECT",
      });
    }
    if (st.isSymbolicLink()) {
      throw new CliError(
        `Refusing to use symlink path segment: ${path.relative(projectRoot, current) || "."} (${relPosix})`,
        { code: "SYMLINK_BLOCKED" },
      );
    }
    const isLast = i === segments.length - 1;
    if (!isLast && !st.isDirectory()) {
      throw new CliError(
        `Path segment is not a directory: ${path.relative(projectRoot, current)}`,
        { code: "BAD_PATH" },
      );
    }
  }

  return abs;
}

/**
 * @param {unknown} err
 */
function errMessage(err) {
  return err instanceof Error ? err.message : String(err);
}
