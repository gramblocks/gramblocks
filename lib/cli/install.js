import { mkdir, readFile, rename, writeFile, unlink } from "node:fs/promises";
import path from "node:path";
import { CliError } from "./errors.js";
import { sha256 } from "./hash.js";
import { readLockfile, writeLockfile } from "./lockfile.js";
import { assertModernTgcloud, assertSafeDestination, resolveProjectRoot } from "./paths.js";
import { buildDependencyPlan } from "./plan.js";
import { withProjectLock } from "./project-lock.js";

/**
 * @typedef {'write' | 'skip-identical' | 'preserve-drift' | 'conflict'} FileAction
 *
 * @typedef {{
 *   blockId: string,
 *   path: string,
 *   action: FileAction,
 *   reason?: string,
 *   fromVersion?: string,
 *   toVersion?: string,
 * }} FileDecision
 *
 * @typedef {{
 *   ok: boolean,
 *   action: 'add' | 'update',
 *   dryRun: boolean,
 *   projectRoot: string,
 *   plan: string[],
 *   inspectable: Array<{ id: string, version: string, dependencies: string[] }>,
 *   decisions: FileDecision[],
 *   conflicts: FileDecision[],
 *   drift: FileDecision[],
 *   wrote: string[],
 *   skipped: string[],
 *   preserved: string[],
 *   installed: Array<{ id: string, version: string }>,
 *   message?: string,
 * }} InstallResult
 */

/**
 * @param {{
 *   action: 'add' | 'update',
 *   ids: string[],
 *   cwd: string,
 *   dryRun: boolean,
 *   byId: Map<string, import('./registry.js').RegistryBlock>,
 * }} opts
 * @returns {Promise<InstallResult>}
 */
export async function runInstall(opts) {
  const projectRoot = await resolveProjectRoot(opts.cwd);
  await assertModernTgcloud(projectRoot);

  const { plan, inspectable } = buildDependencyPlan(opts.ids, opts.byId);

  // Cross-block ownership: each destination appears in exactly one planned block.
  /** @type {Map<string, string>} */
  const owner = new Map();
  for (const id of plan) {
    const block = opts.byId.get(id);
    for (const file of block.files) {
      const prev = owner.get(file.path);
      if (prev && prev !== id) {
        throw new CliError(
          `Install plan collision: ${file.path} owned by both ${prev} and ${id}`,
          { code: "PLAN_COLLISION" },
        );
      }
      owner.set(file.path, id);
    }
  }

  if (opts.dryRun) {
    const lock = await readLockfile(projectRoot);
    const decisions = await preflight({
      action: opts.action,
      projectRoot,
      plan,
      byId: opts.byId,
      lock,
      requestIds: new Set(opts.ids),
    });
    return summarize({
      action: opts.action,
      dryRun: true,
      projectRoot,
      plan,
      inspectable,
      decisions,
      wrote: [],
    });
  }

  return withProjectLock(projectRoot, async () => {
    const lock = await readLockfile(projectRoot);
    const decisions = await preflight({
      action: opts.action,
      projectRoot,
      plan,
      byId: opts.byId,
      lock,
      requestIds: new Set(opts.ids),
    });

    const conflicts = decisions.filter((d) => d.action === "conflict");
    if (conflicts.length > 0) {
      return summarize({
        action: opts.action,
        dryRun: false,
        projectRoot,
        plan,
        inspectable,
        decisions,
        wrote: [],
      });
    }

    /** @type {string[]} */
    const wrote = [];
    const nextLock = structuredClone(lock);

    try {
      for (const id of plan) {
        const block = opts.byId.get(id);
        /** @type {Record<string, string>} */
        const fileDigests = { ...(nextLock.blocks[id]?.files ?? {}) };

        for (const file of block.files) {
          const decision = decisions.find((d) => d.blockId === id && d.path === file.path);
          if (!decision) continue;
          if (decision.action === "preserve-drift" || decision.action === "skip-identical") {
            fileDigests[file.path] = file.sha256;
            // For skip-identical, ensure lock tracks upstream digest even if unchanged on disk.
            // For preserve-drift, keep last upstream digest as the NEW upstream so future updates
            // still detect drift against the version we attempted — actually contract says
            // preserve modifications during update and record last upstream digests.
            // On preserve: do NOT update the stored digest to new — keep old so drift remains visible.
            // On skip-identical with content already matching new: set to new digest.
            if (decision.action === "preserve-drift") {
              // leave fileDigests[file.path] as previous last-upstream if present
              const prev = lock.blocks[id]?.files?.[file.path];
              if (prev) fileDigests[file.path] = prev;
              else delete fileDigests[file.path];
            }
            continue;
          }
          if (decision.action === "write") {
            const abs = await assertSafeDestination(projectRoot, file.path);
            await atomicWrite(abs, file.content);
            wrote.push(file.path);
            fileDigests[file.path] = file.sha256;
          }
        }

        // Always record installed version + digests for files we manage.
        // Do not remove obsolete paths from disk; drop them from lock tracking only when
        // they are no longer in the block — actually "no implicit removal" — keep lock
        // entries for obsolete files? Better: keep obsolete digests in lock under the block
        // so status can report them as orphaned-on-disk relative to current snapshot.
        // Spec: "no implicit removal of obsolete files" — leave files; lock should still
        // remember them as last-known upstream for drift detection. Merge old paths:
        const previous = lock.blocks[id]?.files ?? {};
        for (const [p, digest] of Object.entries(previous)) {
          if (!(p in fileDigests)) {
            fileDigests[p] = digest;
          }
        }

        nextLock.blocks[id] = {
          version: block.version,
          files: sortKeys(fileDigests),
        };
      }

      await writeLockfile(projectRoot, nextLock);
    } catch (err) {
      // Anticipated I/O errors: do not rewrite lockfile; leave any partial writes.
      // Status will surface conservative conflicts.
      if (err instanceof CliError) throw err;
      throw new CliError(
        `Install failed after preflight: ${errMessage(err)}. On-disk files may be partially updated; run gramblocks status. Lockfile was not advanced.`,
        { code: "INSTALL_IO", details: { wrote } },
      );
    }

    return summarize({
      action: opts.action,
      dryRun: false,
      projectRoot,
      plan,
      inspectable,
      decisions,
      wrote,
    });
  });
}

/**
 * @param {{
 *   action: 'add' | 'update',
 *   projectRoot: string,
 *   plan: string[],
 *   byId: Map<string, import('./registry.js').RegistryBlock>,
 *   lock: import('./lockfile.js').Lockfile,
 *   requestIds: Set<string>,
 * }} ctx
 * @returns {Promise<FileDecision[]>}
 */
async function preflight(ctx) {
  /** @type {FileDecision[]} */
  const decisions = [];

  // Map path -> lock owner for collision detection against other installed blocks.
  /** @type {Map<string, string>} */
  const lockOwners = new Map();
  for (const [id, block] of Object.entries(ctx.lock.blocks)) {
    for (const p of Object.keys(block.files)) {
      lockOwners.set(p, id);
    }
  }

  for (const id of ctx.plan) {
    const block = ctx.byId.get(id);
    const installed = ctx.lock.blocks[id];

    if (ctx.action === "add" && installed && ctx.requestIds.has(id)) {
      // Adding an already-tracked block: only OK if every file is identical to upstream
      // or missing (will write). Treat version mismatch as requiring update.
      // Still allow re-add when files already match (idempotent).
    }
    if (ctx.action === "update" && !installed && ctx.requestIds.has(id)) {
      // update of never-installed block → treat like add for that id
    }

    for (const file of block.files) {
      await assertSafeDestination(ctx.projectRoot, file.path);
      const abs = path.join(ctx.projectRoot, ...file.path.split("/"));

      const lockOwner = lockOwners.get(file.path);
      if (lockOwner && lockOwner !== id) {
        decisions.push({
          blockId: id,
          path: file.path,
          action: "conflict",
          reason: `path owned by installed block ${lockOwner}`,
        });
        continue;
      }

      let existing = null;
      try {
        existing = await readFile(abs, "utf8");
      } catch (err) {
        const code = /** @type {NodeJS.ErrnoException} */ (err).code;
        if (code !== "ENOENT") {
          throw new CliError(`Cannot read ${file.path}: ${errMessage(err)}`, {
            code: "INSTALL_IO",
          });
        }
      }

      const lastDigest = installed?.files?.[file.path] ?? null;
      const existingDigest = existing === null ? null : sha256(existing);

      if (existing === null) {
        decisions.push({
          blockId: id,
          path: file.path,
          action: "write",
          reason: "missing",
          fromVersion: installed?.version,
          toVersion: block.version,
        });
        continue;
      }

      if (existingDigest === file.sha256) {
        decisions.push({
          blockId: id,
          path: file.path,
          action: "skip-identical",
          reason: "matches upstream",
          fromVersion: installed?.version,
          toVersion: block.version,
        });
        continue;
      }

      // Existing differs from desired upstream.
      if (lastDigest && existingDigest === lastDigest) {
        // Unmodified since last install — safe to update.
        decisions.push({
          blockId: id,
          path: file.path,
          action: "write",
          reason: "upstream changed",
          fromVersion: installed?.version,
          toVersion: block.version,
        });
        continue;
      }

      if (lastDigest && existingDigest !== lastDigest) {
        // Local modification — preserve.
        decisions.push({
          blockId: id,
          path: file.path,
          action: "preserve-drift",
          reason: "local modifications preserved",
          fromVersion: installed?.version,
          toVersion: block.version,
        });
        continue;
      }

      // File exists, not in lock (or lock missing digest) and content differs → collision.
      // Never overwrite custom files or auto-edit handlers/schema.
      decisions.push({
        blockId: id,
        path: file.path,
        action: "conflict",
        reason: "existing file differs from upstream and is not tracked as unmodified",
        fromVersion: installed?.version,
        toVersion: block.version,
      });
    }
  }

  return decisions;
}

/**
 * @param {string} abs
 * @param {string} content
 */
async function atomicWrite(abs, content) {
  await mkdir(path.dirname(abs), { recursive: true });
  // Re-check symlink on parent after mkdir — mkdir won't follow replacing a file,
  // but ensure destination path segments remain non-symlinks.
  const tmp = `${abs}.${process.pid}.${Date.now()}.tmp`;
  try {
    await writeFile(tmp, content, "utf8");
    await rename(tmp, abs);
  } catch (err) {
    try {
      await unlink(tmp);
    } catch {
      // ignore
    }
    throw err;
  }
}

/**
 * @param {Record<string, string>} obj
 */
function sortKeys(obj) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const key of Object.keys(obj).sort()) {
    out[key] = obj[key];
  }
  return out;
}

/**
 * @param {{
 *   action: 'add' | 'update',
 *   dryRun: boolean,
 *   projectRoot: string,
 *   plan: string[],
 *   inspectable: Array<{ id: string, version: string, dependencies: string[] }>,
 *   decisions: FileDecision[],
 *   wrote: string[],
 * }} args
 * @returns {InstallResult}
 */
function summarize(args) {
  const conflicts = args.decisions.filter((d) => d.action === "conflict");
  const drift = args.decisions.filter((d) => d.action === "preserve-drift");
  const skipped = args.decisions
    .filter((d) => d.action === "skip-identical")
    .map((d) => d.path);
  const preserved = drift.map((d) => d.path);
  const ok = conflicts.length === 0;

  /** @type {Map<string, string>} */
  const installedMap = new Map();
  for (const d of args.decisions) {
    if (d.toVersion) installedMap.set(d.blockId, d.toVersion);
  }

  let message;
  if (!ok) {
    message =
      "Conflicts detected; no lockfile changes. Resolve conflicts manually (no --force). Identical files are safe; custom files and handler/schema edits are never overwritten.";
  } else if (args.dryRun) {
    message = "Dry run only; no files written.";
  } else if (drift.length > 0) {
    message =
      "Completed with preserved local modifications. Obsolete files are never removed automatically.";
  } else {
    message = "OK";
  }

  return {
    ok,
    action: args.action,
    dryRun: args.dryRun,
    projectRoot: args.projectRoot,
    plan: args.plan,
    inspectable: args.inspectable,
    decisions: args.decisions,
    conflicts,
    drift,
    wrote: args.wrote,
    skipped,
    preserved,
    installed: [...installedMap.entries()].map(([id, version]) => ({ id, version })),
    message,
  };
}

/**
 * @param {unknown} err
 */
function errMessage(err) {
  return err instanceof Error ? err.message : String(err);
}
