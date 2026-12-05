import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { sha256 } from "../registry.js";
import { CliError } from "./errors.js";
import { readLockfile } from "./lockfile.js";
import { assertModernTgcloud, assertSafeDestination, isAllowedInstallPath, resolveProjectRoot } from "./paths.js";
import { PROJECT_LOCK_NAME } from "./project-lock.js";

/**
 * @typedef {{
 *   id: string,
 *   version: string,
 *   upstreamVersion: string | null,
 *   status: 'ok' | 'drift' | 'missing' | 'orphan' | 'unknown-upstream' | 'attention',
 *   files: Array<{
 *     path: string,
 *     state: 'ok' | 'drift' | 'missing' | 'identical-untracked' | 'collision' | 'symlink-blocked' | 'out-of-scope' | 'obsolete' | 'path-error',
 *     lastUpstreamSha256?: string,
 *     currentSha256?: string | null,
 *     upstreamSha256?: string | null,
 *     detail?: string,
 *   }>,
 * }} BlockStatus
 *
 * @typedef {{
 *   projectRoot: string,
 *   blocks: BlockStatus[],
 *   collisions: Array<{ path: string, detail: string }>,
 *   interruptedFresh: Array<{ blockId: string, path: string, detail: string }>,
 *   installLock: null | { path: string, pid: string | null, detail: string },
 *   ok: boolean,
 *   message: string,
 *   interruptionNote: string,
 * }} StatusResult
 */

export const INTERRUPTION_NOTE =
  "If an install is interrupted, verify that the owner of .gramblocks-install.lock has exited before removing it. Review status and rerun the same command with --dry-run to identify untracked files.";

/**
 * @param {{
 *   cwd: string,
 *   byId: Map<string, import('./registry.js').RegistryBlock>,
 * }} opts
 * @returns {Promise<StatusResult>}
 */
export async function runStatus(opts) {
  const projectRoot = await resolveProjectRoot(opts.cwd);
  await assertModernTgcloud(projectRoot);
  const lock = await readLockfile(projectRoot);
  const installLock = await inspectInstallLock(projectRoot);

  /** @type {BlockStatus[]} */
  const blocks = [];
  /** @type {Array<{ path: string, detail: string }>} */
  const collisions = [];
  /** @type {Array<{ blockId: string, path: string, detail: string }>} */
  const interruptedFresh = [];

  const installedIds = Object.keys(lock.blocks).sort();
  for (const id of installedIds) {
    const entry = lock.blocks[id];
    const upstream = opts.byId.get(id) ?? null;
    /** @type {BlockStatus['files']} */
    const files = [];

    const paths = new Set([
      ...Object.keys(entry.files),
      ...(upstream ? upstream.files.map((f) => f.path) : []),
    ]);

    for (const rel of [...paths].sort()) {
      if (!isAllowedInstallPath(rel)) {
        files.push({
          path: rel,
          state: "out-of-scope",
          lastUpstreamSha256: entry.files[rel],
          detail: "path outside install boundary",
        });
        continue;
      }

      try {
        await assertSafeDestination(projectRoot, rel);
      } catch (err) {
        files.push(classifyPathError(rel, entry.files[rel], err));
        continue;
      }

      const abs = path.join(projectRoot, ...rel.split("/"));
      let current = null;
      try {
        current = await readFile(abs);
      } catch (err) {
        const code = /** @type {NodeJS.ErrnoException} */ (err).code;
        if (code !== "ENOENT") throw err;
      }

      const last = entry.files[rel] ?? null;
      const upFile = upstream?.files.find((f) => f.path === rel) ?? null;
      const currentDigest = current === null ? null : sha256(current);

      if (current === null) {
        files.push({
          path: rel,
          state: "missing",
          lastUpstreamSha256: last ?? undefined,
          currentSha256: null,
          upstreamSha256: upFile?.sha256 ?? null,
        });
        continue;
      }

      if (upFile && currentDigest === upFile.sha256) {
        files.push({
          path: rel,
          state: last ? "ok" : "identical-untracked",
          lastUpstreamSha256: last ?? undefined,
          currentSha256: currentDigest,
          upstreamSha256: upFile.sha256,
          detail: last ? undefined : "matches upstream but lock digest missing (possible interrupted install)",
        });
        continue;
      }

      if (last && currentDigest === last) {
        files.push({
          path: rel,
          state: upFile ? "ok" : "obsolete",
          lastUpstreamSha256: last,
          currentSha256: currentDigest,
          upstreamSha256: upFile?.sha256 ?? null,
          detail: upFile && upFile.sha256 !== last ? "matches last install; upstream has newer content" : undefined,
        });
        continue;
      }

      if (last && currentDigest !== last) {
        files.push({
          path: rel,
          state: "drift",
          lastUpstreamSha256: last,
          currentSha256: currentDigest,
          upstreamSha256: upFile?.sha256 ?? null,
          detail: "local modifications",
        });
        continue;
      }

      // Untracked differing file that appears in lock block path set from upstream only —
      // or lock entry without matching content.
      files.push({
        path: rel,
        state: "collision",
        lastUpstreamSha256: last ?? undefined,
        currentSha256: currentDigest,
        upstreamSha256: upFile?.sha256 ?? null,
        detail: "existing file differs and is not an unmodified install",
      });
      collisions.push({ path: rel, detail: `block ${id}` });
    }

    let status = /** @type {BlockStatus['status']} */ ("ok");
    if (!upstream) status = "unknown-upstream";
    else if (files.some((f) => f.state === "drift")) status = "drift";
    else if (files.some((f) => f.state === "missing")) status = "missing";
    else if (files.some((f) => ["collision", "obsolete", "symlink-blocked", "out-of-scope", "identical-untracked", "path-error"].includes(f.state))) {
      status = "orphan";
    }

    blocks.push({
      id,
      version: entry.version,
      upstreamVersion: upstream?.version ?? null,
      status,
      files,
    });
  }

  // Interrupted fresh additions: registry blocks not in the lock whose files already match upstream.
  const locked = new Set(installedIds);
  for (const [id, upstream] of [...opts.byId.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (locked.has(id)) continue;
    for (const file of upstream.files) {
      if (!isAllowedInstallPath(file.path)) continue;
      try {
        await assertSafeDestination(projectRoot, file.path);
      } catch {
        continue;
      }
      const abs = path.join(projectRoot, ...file.path.split("/"));
      let bytes = null;
      try {
        bytes = await readFile(abs);
      } catch (err) {
        const code = /** @type {NodeJS.ErrnoException} */ (err).code;
        if (code === "ENOENT") continue;
        throw err;
      }
      if (sha256(bytes) === file.sha256) {
        interruptedFresh.push({
          blockId: id,
          path: file.path,
          detail: "matches upstream but block is not in the lockfile (possible interrupted add)",
        });
      }
    }
  }

  const hasBlockProblems = blocks.some((b) => b.status !== "ok");
  const ok = !hasBlockProblems && collisions.length === 0 && interruptedFresh.length === 0 && installLock == null;
  let message;
  if (blocks.length === 0 && interruptedFresh.length === 0 && installLock == null) {
    message = "No blocks installed.";
  } else if (ok) {
    message = "Status OK.";
  } else {
    message = "Status found issues.";
  }

  return {
    projectRoot,
    blocks,
    collisions,
    interruptedFresh,
    installLock,
    ok,
    message,
    interruptionNote: INTERRUPTION_NOTE,
  };
}

/**
 * @param {string} projectRoot
 */
async function inspectInstallLock(projectRoot) {
  const lockPath = path.join(projectRoot, PROJECT_LOCK_NAME);
  try {
    const info = await lstat(lockPath);
    if (!info.isFile()) {
      return {
        path: lockPath,
        pid: null,
        detail: "install lock path exists but is not a regular file",
      };
    }
    let pid = null;
    try {
      if (info.size <= 128) {
        const firstLine = (await readFile(lockPath, "utf8")).split("\n", 1)[0];
        if (/^[1-9]\d{0,14}$/.test(firstLine)) pid = firstLine;
      }
    } catch {
      pid = null;
    }
    return {
      path: lockPath,
      pid,
      detail: "install lock present — another install may be in flight, or a previous run was interrupted",
    };
  } catch (err) {
    const code = /** @type {NodeJS.ErrnoException} */ (err).code;
    if (code === "ENOENT") return null;
    throw err;
  }
}

/**
 * @param {string} rel
 * @param {string | undefined} last
 * @param {unknown} err
 */
function classifyPathError(rel, last, err) {
  const code = err instanceof CliError ? err.code : null;
  const detail = err instanceof Error ? err.message : String(err);
  if (code === "SYMLINK_BLOCKED") {
    return { path: rel, state: /** @type {const} */ ("symlink-blocked"), lastUpstreamSha256: last, detail };
  }
  if (code === "PATH_SCOPE" || code === "PATH_TRAVERSAL") {
    return { path: rel, state: /** @type {const} */ ("out-of-scope"), lastUpstreamSha256: last, detail };
  }
  return { path: rel, state: /** @type {const} */ ("path-error"), lastUpstreamSha256: last, detail };
}
