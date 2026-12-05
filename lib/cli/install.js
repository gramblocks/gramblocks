import { lstat, mkdir, readFile, unlink } from "node:fs/promises";
import path from "node:path";
import { sha256 } from "../registry.js";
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

  const execute = async () => {
    const lock = await readLockfile(projectRoot);
    const decisions = await planFiles(projectRoot, blocks, lock, action);
    const conflicts = decisions.filter((item) => item.action === "conflict");
    const drift = decisions.filter((item) => item.action === "preserve-drift");
    const wrote = [];
    if (!dryRun && conflicts.length === 0) {
      await applyPlan(projectRoot, blocks, decisions, lock, wrote);
    }
    return {
      ok: conflicts.length === 0, action, dryRun, projectRoot, plan, inspectable,
      decisions: decisions.map(({ upstream, before, ...decision }) => decision),
      conflicts: conflicts.map(({ upstream, before, ...decision }) => decision),
      drift: drift.map(({ upstream, before, ...decision }) => decision),
      wrote: wrote.map((item) => item.path),
      skipped: decisions.filter((item) => item.action === "skip-identical").map((item) => item.path),
      preserved: drift.map((item) => item.path),
      installed: dryRun || conflicts.length ? [] : blocks.map(({ id, version }) => ({ id, version })),
      message: conflicts.length ? "Resolve conflicts and retry. No block files or lockfile entries changed."
        : dryRun ? "Dry run only."
        : drift.length ? "Installation completed with local modifications preserved."
        : "Installation complete.",
    };
  };
  return dryRun ? execute() : withProjectLock(projectRoot, execute);
}

async function planFiles(root, blocks, lock, command) {
  const owners = new Map();
  for (const [id, block] of Object.entries(lock.blocks)) {
    for (const target of Object.keys(block.files)) owners.set(target.toLowerCase(), { id, target });
  }
  const decisions = [];
  for (const block of blocks) {
    const installed = lock.blocks[block.id];
    for (const file of block.files) {
      const absolute = await assertSafeDestination(root, file.path);
      const existing = await readSource(absolute);
      const owner = owners.get(file.path.toLowerCase());
      const trackedDigest = installed?.files[file.path];
      const currentDigest = existing === null ? null : sha256(existing.bytes);
      const verdict = chooseAction({ command, block, installed, file, owner, trackedDigest, currentDigest });
      decisions.push({
        ...verdict, blockId: block.id, path: file.path, fromVersion: installed?.version,
        toVersion: block.version, upstream: file, before: existing,
      });
    }
  }
  return decisions;
}

function chooseAction({ command, block, installed, file, owner, trackedDigest, currentDigest }) {
  if (owner && (owner.id !== block.id || owner.target !== file.path)) {
    return { action: "conflict", reason: `path belongs to ${owner.id} as ${owner.target}` };
  }
  if (command === "add" && installed && installed.version !== block.version) {
    return { action: "conflict", reason: `run gramblocks update ${block.id} to change the installed version` };
  }
  if (currentDigest === null) return { action: "write", reason: "missing" };
  if (currentDigest === file.sha256) return { action: "skip-identical", reason: "matches upstream" };
  if (currentDigest === trackedDigest) return { action: "write", reason: "upstream changed" };
  if (trackedDigest) return { action: "preserve-drift", reason: "local modifications preserved" };
  return { action: "conflict", reason: "existing untracked file differs from upstream" };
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
  const next = { schemaVersion: 1, blocks: Object.assign(Object.create(null), lock.blocks) };
  for (const { id, version } of blocks) {
    next.blocks[id] = { version, files: { ...lock.blocks[id]?.files } };
  }
  try {
    for (const item of decisions) {
      if (item.action === "preserve-drift") continue;
      if (item.action === "write") {
        const { path: relativePath, before, upstream } = item;
        const absolute = await assertSafeDestination(root, relativePath);
        await mkdir(path.dirname(absolute), { recursive: true });
        await assertSafeDestination(root, relativePath);
        await writeAtomic(absolute, upstream.content, {
          create: before === null, mode: before?.mode,
          beforeCommit: () => requireExpected(root, relativePath, before === null ? null : sha256(before.bytes)),
        });
        wrote.push(item);
      }
      next.blocks[item.blockId].files[item.path] = item.upstream.sha256;
    }
    await writeLockfile(root, next);
  } catch (err) {
    const pending = [];
    for (const { path: relativePath, upstream, before } of [...wrote].reverse()) {
      try {
        const absolute = await requireExpected(root, relativePath, upstream.sha256);
        if (before === null) await unlink(absolute);
        else await writeAtomic(absolute, before.bytes, {
          mode: before.mode,
          beforeCommit: () => requireExpected(root, relativePath, upstream.sha256),
        });
      } catch {
        pending.push(relativePath);
      }
    }
    throw new CliError(`Install failed: ${err.message}.${pending.length ? " Run gramblocks status to review recovery." : " Block file changes were rolled back."}`, {
      code: "INSTALL_IO", details: { pending },
    });
  }
}
