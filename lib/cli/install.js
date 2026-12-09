import { lstat, mkdir, readFile, unlink } from "node:fs/promises";
import path from "node:path";
import { sha256 } from "../registry.js";
import { collectSchemaTableExports } from "../schema.js";
import { writeAtomic } from "./atomic-file.js";
import { CliError } from "./errors.js";
import { readLockfile, writeLockfile } from "./lockfile.js";
import { assertModernTgcloud, assertSafeDestination, resolveProjectRoot } from "./paths.js";
import { buildDependencyPlan } from "./plan.js";
import { withProjectLock } from "./project-lock.js";

export async function runInstall({ action, ids, cwd, dryRun, byId }) {
  const projectRoot = await resolveProjectRoot(cwd);
  await assertModernTgcloud(projectRoot);
  const { plan, inspectable } = buildDependencyPlan(ids, byId);
  const blocks = plan.map((id) => byId.get(id));
  const schemaExports = collectSchemaTableExports(blocks.flatMap(block => block.files));

  const execute = async () => {
    const lock = await readLockfile(projectRoot);
    const decisions = await planFiles(projectRoot, blocks, lock, action, new Set(ids));
    const conflicts = decisions.filter((item) => item.action === "conflict");
    const drift = decisions.filter((item) => item.action === "preserve-drift");
    const wrote = [];
    if (!dryRun && conflicts.length === 0) {
      await applyPlan(projectRoot, blocks, decisions, lock, wrote);
    }
    const installed =
      dryRun || conflicts.length
        ? []
        : blocks.map(({ id, version }) => ({ id, version }));
    const nextAction = conflicts.length
      ? "Resolve the conflicts above (customized files whose upstream changed must be reconciled manually), then retry. No block files or lockfile entries changed."
      : dryRun
        ? "Re-run the same command without --dry-run to apply this plan."
        : "Run gramblocks status to verify, then wire each block using integration notes from gramblocks view <id>.";
    return {
      ok: conflicts.length === 0,
      action,
      dryRun,
      projectRoot,
      plan,
      inspectable,
      schemaExports,
      decisions: decisions.map(({ upstream, before, ...decision }) => decision),
      conflicts: conflicts.map(({ upstream, before, ...decision }) => decision),
      drift: drift.map(({ upstream, before, ...decision }) => decision),
      wrote: wrote.map((item) => item.path),
      skipped: decisions.filter((item) => item.action === "skip-identical").map((item) => item.path),
      preserved: drift.map((item) => item.path),
      installed,
      nextAction,
      message: conflicts.length
        ? "Resolve conflicts and retry. No block files or lockfile entries changed."
        : dryRun
          ? "Dry run only."
          : drift.length
            ? "Installation completed with local modifications preserved."
            : "Installation complete.",
    };
  };
  return dryRun ? execute() : withProjectLock(projectRoot, execute);
}

/**
 * Compare dotted numeric versions (lockfile / registry x.y.z).
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
export function compareVersions(a, b) {
  const pa = a.split(".").map((part) => Number(part));
  const pb = b.split(".").map((part) => Number(part));
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i++) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  return 0;
}

async function planFiles(root, blocks, lock, command, requestedIds) {
  /** @type {Map<string, { id: string, target: string, digest: string }>} */
  const owners = new Map();
  for (const [id, block] of Object.entries(lock.blocks)) {
    for (const [target, digest] of Object.entries(block.files)) {
      owners.set(target.toLowerCase(), { id, target, digest });
    }
  }

  const participating = new Map(blocks.map((block) => [block.id, block]));
  const decisions = [];

  for (const block of blocks) {
    const installed = lock.blocks[block.id];

    if (command === "update" && !installed && requestedIds.has(block.id)) {
      decisions.push({
        action: "conflict",
        reason: `block ${block.id} is not installed; run gramblocks add ${block.id}`,
        blockId: block.id,
        path: block.files[0]?.path ?? block.id,
        fromVersion: undefined,
        toVersion: block.version,
        upstream: block.files[0] ?? null,
        before: null,
        code: "NOT_INSTALLED",
      });
      continue;
    }

    if (installed && compareVersions(block.version, installed.version) < 0) {
      decisions.push({
        action: "conflict",
        reason: `refusing to downgrade ${block.id} from ${installed.version} to ${block.version}`,
        blockId: block.id,
        path: block.files[0]?.path ?? block.id,
        fromVersion: installed.version,
        toVersion: block.version,
        upstream: block.files[0] ?? null,
        before: null,
        code: "DOWNGRADE",
      });
      continue;
    }

    for (const file of block.files) {
      const absolute = await assertSafeDestination(root, file.path);
      const existing = await readSource(absolute);
      const owner = owners.get(file.path.toLowerCase());
      const trackedDigest = installed?.files[file.path];
      const currentDigest = existing === null ? null : sha256(existing.bytes);
      const verdict = chooseAction({
        command,
        block,
        installed,
        file,
        owner,
        trackedDigest,
        currentDigest,
        participating,
      });
      decisions.push({
        ...verdict,
        blockId: block.id,
        path: file.path,
        fromVersion: installed?.version,
        toVersion: block.version,
        upstream: file,
        before: existing,
      });
    }

    // A retired file remains user-owned. Remove its lock entry only once the
    // developer has moved or deleted the file.
    const targets = new Set(block.files.map((file) => file.path.toLowerCase()));
    for (const target of Object.keys(installed?.files ?? {})) {
      if (targets.has(target.toLowerCase())) continue;
      const absolute = await assertSafeDestination(root, target).catch(() => null);
      if (absolute && await readSource(absolute) === null) {
        decisions.push({
          action: "forget-obsolete",
          reason: "retired upstream and absent locally",
          blockId: block.id,
          path: target,
          fromVersion: installed.version,
          toVersion: block.version,
        });
      }
    }
  }
  return decisions;
}

function chooseAction({
  command,
  block,
  installed,
  file,
  owner,
  trackedDigest,
  currentDigest,
  participating,
}) {
  if (owner && (owner.id !== block.id || owner.target !== file.path)) {
    const transfer = describeOwnershipTransfer({
      owner,
      block,
      file,
      participating,
    });
    if (transfer.ok) {
      if (currentDigest === null) {
        return { action: "write", reason: "ownership transfer (missing)", transferFrom: owner.id };
      }
      if (currentDigest === file.sha256) {
        return {
          action: "skip-identical",
          reason: `ownership transfer from ${owner.id}`,
          transferFrom: owner.id,
        };
      }
      if (currentDigest === owner.digest) {
        return {
          action: "write",
          reason: `ownership transfer from ${owner.id}; upstream changed`,
          transferFrom: owner.id,
        };
      }
      return {
        action: "conflict",
        reason: `cannot transfer ${file.path} from ${owner.id}: local modifications present`,
        code: "OWNERSHIP_DRIFT",
      };
    }
    return {
      action: "conflict",
      reason: transfer.reason,
      code: transfer.code,
    };
  }

  if (command === "add" && installed && installed.version !== block.version) {
    return {
      action: "conflict",
      reason: `run gramblocks update ${block.id} to change the installed version`,
      code: "USE_UPDATE",
    };
  }
  if (currentDigest === null) return { action: "write", reason: "missing" };
  if (currentDigest === file.sha256) return { action: "skip-identical", reason: "matches upstream" };
  if (currentDigest === trackedDigest) return { action: "write", reason: "upstream changed" };

  if (trackedDigest) {
    // Customized file: only leave alone when upstream is unchanged.
    if (file.sha256 === trackedDigest) {
      return { action: "preserve-drift", reason: "local modifications preserved (upstream unchanged)" };
    }
    return {
      action: "conflict",
      reason:
        "local modifications and upstream changed; resolve manually, then retry (installed version preserved)",
      code: "DRIFT_UPSTREAM",
      conflict: {
        path: file.path,
        installedVersion: installed?.version ?? null,
        upstreamVersion: block.version,
        lastUpstreamSha256: trackedDigest,
        currentSha256: currentDigest,
        upstreamSha256: file.sha256,
        resolution:
          "Save your edits, restore the last installed content or write the new upstream content, then update and reapply your edits",
      },
    };
  }

  return { action: "conflict", reason: "existing untracked file differs from upstream", code: "COLLISION" };
}

/**
 * Exact-path ownership may move in one update when the old owner participates,
 * drops the path, and the on-disk file still matches the old lock digest.
 * Case-only renames require manual recovery for portability.
 *
 * @param {{
 *   owner: { id: string, target: string, digest: string },
 *   block: { id: string },
 *   file: { path: string },
 *   participating: Map<string, { id: string, files: Array<{ path: string }> }>,
 * }} args
 */
function describeOwnershipTransfer({ owner, block, file, participating }) {
  if (owner.target !== file.path) {
    return {
      ok: false,
      code: "CASE_PATH",
      reason:
        `path belongs to ${owner.id} as ${owner.target} (case-only rename is not auto-migrated; rename manually then retry)`,
    };
  }
  if (owner.id === block.id) {
    return { ok: false, code: "OWNERSHIP", reason: `path belongs to ${owner.id} as ${owner.target}` };
  }
  const previous = participating.get(owner.id);
  if (!previous) {
    return {
      ok: false,
      code: "OWNERSHIP",
      reason: `path belongs to ${owner.id} as ${owner.target}`,
    };
  }
  const stillClaimed = previous.files.some((entry) => entry.path.toLowerCase() === file.path.toLowerCase());
  if (stillClaimed) {
    return {
      ok: false,
      code: "OWNERSHIP",
      reason: `path belongs to ${owner.id} as ${owner.target}`,
    };
  }
  return { ok: true };
}

async function readSource(filename) {
  try {
    const info = await lstat(filename);
    if (!info.isFile()) throw new Error(`Expected a regular file at ${filename}`);
    return { bytes: await readFile(filename), mode: info.mode & 0o777 };
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
}

async function requireExpected(root, relativePath, digest) {
  const absolute = await assertSafeDestination(root, relativePath);
  const current = await readSource(absolute);
  if ((current === null ? null : sha256(current.bytes)) !== digest) {
    throw new Error(`File changed during install: ${relativePath}`);
  }
  return absolute;
}

async function applyPlan(root, blocks, decisions, lock, wrote) {
  const next = { schemaVersion: 1, blocks: Object.create(null) };
  for (const [id, entry] of Object.entries(lock.blocks)) {
    next.blocks[id] = { version: entry.version, files: { ...entry.files } };
  }

  for (const block of blocks) {
    if (!next.blocks[block.id]) {
      next.blocks[block.id] = { version: block.version, files: {} };
    }
  }

  try {
    for (const item of decisions) {
      if (item.action === "conflict") {
        throw new Error("internal: applyPlan called with conflicts");
      }

      if (item.action === "preserve-drift") {
        // Keep the last installed digest. preserve-drift is only emitted when
        // upstream content is unchanged, so bumping the block version below is safe.
        continue;
      }

      if (item.action === "forget-obsolete") {
        // A participating block may already have written this exact path.
        if (next.blocks[item.blockId].files[item.path]) {
          await requireExpected(root, item.path, null);
          delete next.blocks[item.blockId].files[item.path];
        }
        continue;
      }

      if (item.transferFrom && next.blocks[item.transferFrom]) {
        delete next.blocks[item.transferFrom].files[item.path];
      }

      if (item.action === "write") {
        const { path: relativePath, before, upstream } = item;
        const absolute = await assertSafeDestination(root, relativePath);
        await mkdir(path.dirname(absolute), { recursive: true });
        await assertSafeDestination(root, relativePath);
        await writeAtomic(absolute, upstream.content, {
          create: before === null,
          mode: before?.mode,
          beforeCommit: () =>
            requireExpected(root, relativePath, before === null ? null : sha256(before.bytes)),
        });
        wrote.push(item);
      }

      if (!next.blocks[item.blockId]) {
        next.blocks[item.blockId] = { version: item.toVersion, files: {} };
      }
      next.blocks[item.blockId].files[item.path] = item.upstream.sha256;
    }

    for (const block of blocks) {
      next.blocks[block.id].version = block.version;
    }

    await writeLockfile(root, next);
  } catch (err) {
    const pending = [];
    for (const { path: relativePath, upstream, before } of [...wrote].reverse()) {
      try {
        const absolute = await requireExpected(root, relativePath, upstream.sha256);
        if (before === null) await unlink(absolute);
        else {
          await writeAtomic(absolute, before.bytes, {
            mode: before.mode,
            beforeCommit: () => requireExpected(root, relativePath, upstream.sha256),
          });
        }
      } catch {
        pending.push(relativePath);
      }
    }
    const original = err instanceof Error ? err.message : String(err);
    throw new CliError(
      `Install failed: ${original}.${pending.length ? " Run gramblocks status to review recovery." : " Block file changes were rolled back."}`,
      {
        code: "INSTALL_IO",
        details: {
          pending,
          cause: original,
        },
      },
    );
  }
}
