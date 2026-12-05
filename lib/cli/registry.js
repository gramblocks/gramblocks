import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CliError } from "./errors.js";
import { sha256 } from "./hash.js";

export const CATEGORIES = Object.freeze([
  "bot",
  "mini-app",
  "payments",
  "data",
  "community",
  "operations",
]);

const ID_RE = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const VERSION_RE = /^\d+\.\d+\.\d+$/;
const SHA256_RE = /^[a-f0-9]{64}$/;

/**
 * @typedef {{
 *   path: string,
 *   content: string,
 *   sha256: string,
 * }} RegistryFile
 *
 * @typedef {{
 *   id: string,
 *   name: string,
 *   description: string,
 *   category: string,
 *   version: string,
 *   dependencies: string[],
 *   integration: string[],
 *   sources: string[],
 *   verification: string[],
 *   files: RegistryFile[],
 * }} RegistryBlock
 *
 * @typedef {{
 *   schemaVersion: number,
 *   blocks: RegistryBlock[],
 * }} RegistrySnapshot
 *
 * @typedef {{
 *   snapshot: RegistrySnapshot,
 *   byId: Map<string, RegistryBlock>,
 *   source: string,
 * }} LoadedRegistry
 */

/**
 * @param {string} packageRoot
 * @returns {string}
 */
export function defaultRegistryPath(packageRoot) {
  return path.join(packageRoot, "dist", "registry.json");
}

/**
 * Resolve package root from this module (lib/cli → package root).
 * @param {string} [fromUrl]
 */
export function resolvePackageRoot(fromUrl = import.meta.url) {
  const here = path.dirname(fileURLToPath(fromUrl));
  return path.resolve(here, "..", "..");
}

/**
 * @param {unknown} value
 * @param {string} source
 * @returns {RegistrySnapshot}
 */
export function validateSnapshot(value, source = "registry") {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new CliError(`Invalid registry snapshot at ${source}: expected object`, {
      code: "BAD_REGISTRY",
    });
  }
  const snap = /** @type {Record<string, unknown>} */ (value);
  if (snap.schemaVersion !== 1) {
    throw new CliError(`Unsupported registry schemaVersion at ${source}`, {
      code: "BAD_REGISTRY",
    });
  }
  if (!Array.isArray(snap.blocks)) {
    throw new CliError(`Invalid registry snapshot at ${source}: blocks must be an array`, {
      code: "BAD_REGISTRY",
    });
  }

  /** @type {RegistryBlock[]} */
  const blocks = [];
  const seen = new Set();

  for (const raw of snap.blocks) {
    const block = validateBlock(raw, source);
    if (seen.has(block.id)) {
      throw new CliError(`Duplicate block id ${block.id} in ${source}`, {
        code: "BAD_REGISTRY",
      });
    }
    seen.add(block.id);
    blocks.push(block);
  }

  // Lexical sort for deterministic consumers (snapshot contract).
  blocks.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  return { schemaVersion: 1, blocks };
}

/**
 * @param {unknown} raw
 * @param {string} source
 * @returns {RegistryBlock}
 */
function validateBlock(raw, source) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new CliError(`Invalid block entry in ${source}`, { code: "BAD_REGISTRY" });
  }
  const b = /** @type {Record<string, unknown>} */ (raw);
  if (typeof b.id !== "string" || !ID_RE.test(b.id)) {
    throw new CliError(`Invalid block id in ${source}: ${String(b.id)}`, {
      code: "BAD_REGISTRY",
    });
  }
  if (typeof b.name !== "string" || !b.name) {
    throw new CliError(`Block ${b.id} missing name in ${source}`, { code: "BAD_REGISTRY" });
  }
  if (typeof b.description !== "string") {
    throw new CliError(`Block ${b.id} missing description in ${source}`, {
      code: "BAD_REGISTRY",
    });
  }
  if (typeof b.category !== "string" || !CATEGORIES.includes(b.category)) {
    throw new CliError(`Block ${b.id} has invalid category in ${source}`, {
      code: "BAD_REGISTRY",
    });
  }
  if (typeof b.version !== "string" || !VERSION_RE.test(b.version)) {
    throw new CliError(`Block ${b.id} has invalid version in ${source}`, {
      code: "BAD_REGISTRY",
    });
  }
  if (!Array.isArray(b.dependencies) || !b.dependencies.every((d) => typeof d === "string")) {
    throw new CliError(`Block ${b.id} has invalid dependencies in ${source}`, {
      code: "BAD_REGISTRY",
    });
  }
  for (const dep of b.dependencies) {
    if (!ID_RE.test(dep)) {
      throw new CliError(`Block ${b.id} has invalid dependency id ${dep} in ${source}`, {
        code: "BAD_REGISTRY",
      });
    }
  }
  if (!Array.isArray(b.integration) || b.integration.length < 1) {
    throw new CliError(`Block ${b.id} requires at least one integration instruction`, {
      code: "BAD_REGISTRY",
    });
  }
  if (!Array.isArray(b.sources)) {
    throw new CliError(`Block ${b.id} missing sources in ${source}`, { code: "BAD_REGISTRY" });
  }
  if (!Array.isArray(b.verification)) {
    throw new CliError(`Block ${b.id} missing verification in ${source}`, {
      code: "BAD_REGISTRY",
    });
  }
  if (!Array.isArray(b.files) || b.files.length < 1) {
    throw new CliError(`Block ${b.id} requires at least one file in ${source}`, {
      code: "BAD_REGISTRY",
    });
  }

  /** @type {RegistryFile[]} */
  const files = [];
  const paths = new Set();
  for (const f of b.files) {
    if (!f || typeof f !== "object" || Array.isArray(f)) {
      throw new CliError(`Block ${b.id} has invalid file entry in ${source}`, {
        code: "BAD_REGISTRY",
      });
    }
    const file = /** @type {Record<string, unknown>} */ (f);
    if (typeof file.path !== "string" || !file.path || file.path.includes("\\")) {
      throw new CliError(`Block ${b.id} has invalid file path in ${source}`, {
        code: "BAD_REGISTRY",
      });
    }
    if (path.posix.normalize(file.path) !== file.path || file.path.startsWith("/") || file.path.includes("\0")) {
      throw new CliError(`Block ${b.id} file path not normalized POSIX: ${file.path}`, {
        code: "BAD_REGISTRY",
      });
    }
    if (typeof file.content !== "string") {
      throw new CliError(`Block ${b.id} file ${file.path} missing content`, {
        code: "BAD_REGISTRY",
      });
    }
    if (typeof file.sha256 !== "string" || !SHA256_RE.test(file.sha256)) {
      throw new CliError(`Block ${b.id} file ${file.path} has invalid sha256`, {
        code: "BAD_REGISTRY",
      });
    }
    const digest = sha256(file.content);
    if (digest !== file.sha256) {
      throw new CliError(
        `Block ${b.id} file ${file.path} digest mismatch (expected ${file.sha256}, got ${digest})`,
        { code: "BAD_DIGEST" },
      );
    }
    if (paths.has(file.path)) {
      throw new CliError(`Block ${b.id} duplicate file path ${file.path}`, {
        code: "BAD_REGISTRY",
      });
    }
    paths.add(file.path);
    files.push({
      path: file.path,
      content: file.content,
      sha256: file.sha256,
    });
  }

  files.sort((a, b2) => (a.path < b2.path ? -1 : a.path > b2.path ? 1 : 0));

  return {
    id: b.id,
    name: b.name,
    description: b.description,
    category: b.category,
    version: b.version,
    dependencies: [...b.dependencies],
    integration: b.integration.map(String),
    sources: b.sources.map(String),
    verification: b.verification.map(String),
    files,
  };
}

/**
 * @param {{
 *   packageRoot: string,
 *   registryPath?: string | null,
 *   registry?: unknown,
 * }} opts
 * @returns {Promise<LoadedRegistry>}
 */
export async function loadRegistry(opts) {
  if (opts.registry !== undefined && opts.registry !== null) {
    const snapshot = validateSnapshot(opts.registry, "injected");
    return indexRegistry(snapshot, "injected");
  }

  const registryPath = opts.registryPath
    ? path.resolve(opts.registryPath)
    : defaultRegistryPath(opts.packageRoot);

  let text;
  try {
    text = await readFile(registryPath, "utf8");
  } catch (err) {
    const code = /** @type {NodeJS.ErrnoException} */ (err).code;
    if (code === "ENOENT") {
      throw new CliError(
        `Registry snapshot not found at ${registryPath}. Build dist/registry.json or pass --registry / an injected snapshot for tests.`,
        { code: "MISSING_REGISTRY" },
      );
    }
    throw new CliError(`Failed to read registry at ${registryPath}: ${errMessage(err)}`, {
      code: "BAD_REGISTRY",
    });
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new CliError(`Registry JSON parse error at ${registryPath}: ${errMessage(err)}`, {
      code: "BAD_REGISTRY",
    });
  }

  const sourceLabel = opts.registryPath
    ? `local:${registryPath} (trusted local snapshot; no remote verification)`
    : registryPath;

  const snapshot = validateSnapshot(parsed, sourceLabel);
  return indexRegistry(snapshot, sourceLabel);
}

/**
 * @param {RegistrySnapshot} snapshot
 * @param {string} source
 * @returns {LoadedRegistry}
 */
function indexRegistry(snapshot, source) {
  /** @type {Map<string, RegistryBlock>} */
  const byId = new Map();
  for (const block of snapshot.blocks) {
    byId.set(block.id, block);
  }
  for (const block of snapshot.blocks) {
    for (const dep of block.dependencies) {
      if (!byId.has(dep)) {
        throw new CliError(`Block ${block.id} depends on missing ${dep} in ${source}`, {
          code: "BAD_REGISTRY",
        });
      }
    }
  }
  return { snapshot, byId, source };
}

/**
 * @param {unknown} err
 */
function errMessage(err) {
  return err instanceof Error ? err.message : String(err);
}
