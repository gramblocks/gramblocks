import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { validDestination, validId, validVersion } from "../registry.js";
import { writeAtomic } from "./atomic-file.js";
import { CliError } from "./errors.js";

export const LOCKFILE_NAME = ".gramblocks-lock.json";
const digestPattern = /^[0-9a-f]{64}$/;
const isRecord = (value) => value != null && typeof value === "object" && !Array.isArray(value);

/** @typedef {{ schemaVersion: 1, blocks: Record<string, { version: string, files: Record<string, string> }> }} Lockfile */

export async function readLockfile(projectRoot) {
  const filename = path.join(projectRoot, LOCKFILE_NAME);
  let value;
  try {
    const info = await lstat(filename);
    if (!info.isFile()) throw new Error("expected a regular file");
    value = JSON.parse(await readFile(filename, "utf8"));
  } catch (err) {
    if (err.code === "ENOENT") return { schemaVersion: 1, blocks: Object.create(null) };
    throw new CliError(`Cannot read ${LOCKFILE_NAME}: ${err.message}`, { code: "BAD_LOCKFILE" });
  }
  return validateLockfile(value);
}

function validateLockfile(value) {
  if (value?.schemaVersion !== 1 || !isRecord(value.blocks)) {
    throw new CliError(`Unsupported ${LOCKFILE_NAME} format`, { code: "BAD_LOCKFILE" });
  }
  const blocks = Object.create(null);
  const owned = new Set();
  for (const [id, block] of Object.entries(value.blocks)) {
    if (!validId(id) || !isRecord(block) || !validVersion(block.version) || !isRecord(block.files)) {
      throw new CliError(`Invalid lockfile entry for ${id}`, { code: "BAD_LOCKFILE" });
    }
    for (const [target, digest] of Object.entries(block.files)) {
      const key = target.toLowerCase();
      if (!validDestination(target) || typeof digest !== "string" || !digestPattern.test(digest) || owned.has(key)) {
        throw new CliError(`Invalid or multiply owned lockfile path ${target}`, { code: "BAD_LOCKFILE" });
      }
      owned.add(key);
    }
    blocks[id] = block;
  }
  return { schemaVersion: 1, blocks };
}

export async function writeLockfile(projectRoot, lock) {
  await writeAtomic(path.join(projectRoot, LOCKFILE_NAME), `${JSON.stringify(lock, null, 2)}\n`);
}
