import { readFile } from "node:fs/promises";
import path from "node:path";
import { sha256 } from "./hash.js";
import { readLockfile } from "./lockfile.js";
import { assertModernTgcloud, assertSafeDestination, isAllowedInstallPath, resolveProjectRoot } from "./paths.js";

/**
 * @typedef {{
 *   id: string,
 *   version: string,
 *   upstreamVersion: string | null,
 *   status: 'ok' | 'drift' | 'missing' | 'orphan' | 'unknown-upstream',
 *   files: Array<{
 *     path: string,
 *     state: 'ok' | 'drift' | 'missing' | 'identical-untracked' | 'collision' | 'symlink-blocked' | 'out-of-scope',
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
 *   message: string,
 *   interruptionNote: string,
 * }} StatusResult
 */

export const INTERRUPTION_NOTE =
  "If an install is interrupted after writing files but before .gramblocks-lock.json is updated, status reports conservative conflicts (drift, missing lock tracking, or collisions). GramBlocks will not overwrite local edits; resolve manually. There is no --force.";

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

  /** @type {BlockStatus[]} */
  const blocks = [];
  /** @type {Array<{ path: string, detail: string }>} */
  const collisions = [];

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
        files.push({
          path: rel,
          state: "symlink-blocked",
          lastUpstreamSha256: entry.files[rel],
          detail: err instanceof Error ? err.message : String(err),
        });
        continue;
      }

      const abs = path.join(projectRoot, ...rel.split("/"));
      let current = null;
      try {
        current = await readFile(abs, "utf8");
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
          state: upFile ? "ok" : "ok",
          lastUpstreamSha256: last,
          currentSha256: currentDigest,
          upstreamSha256: upFile?.sha256 ?? null,
          detail: upFile && upFile.sha256 !== last ? "matches last install; upstream has newer content" : undefined,
        });
        // If upstream newer and file matches last, it's "ready to update" not drift.
        if (upFile && upFile.sha256 !== last) {
          files[files.length - 1].state = "ok";
          files[files.length - 1].detail = "unmodified since install; upstream differs (run update)";
        }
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
    else if (files.some((f) => f.state === "collision" || f.state === "identical-untracked")) {
      status = files.some((f) => f.state === "collision") ? "orphan" : "ok";
    }

    blocks.push({
      id,
      version: entry.version,
      upstreamVersion: upstream?.version ?? null,
      status,
      files,
    });
  }

  return {
    projectRoot,
    blocks,
    collisions,
    message: blocks.length === 0 ? "No blocks installed." : "Status OK.",
    interruptionNote: INTERRUPTION_NOTE,
  };
}
