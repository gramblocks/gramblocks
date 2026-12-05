import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { indexSnapshot, schemaVersion } from "../registry.js";
import { CliError } from "./errors.js";

/**
 * @typedef {{ path: string, content: string, sha256: string }} RegistryFile
 * @typedef {{
 *   id: string, name: string, description: string, category: string, version: string,
 *   dependencies: string[], integration: string[], sources: string[], verification: string[], files: RegistryFile[],
 * }} RegistryBlock
 */

export function resolvePackageRoot() {
  return fileURLToPath(new URL("../../", import.meta.url));
}

function validate(value, source) {
  try {
    const byId = indexSnapshot(value);
    const blocks = [...byId.keys()].sort().map((id) => byId.get(id));
    return { byId, snapshot: { schemaVersion, blocks }, source };
  } catch (err) {
    throw new CliError(`Invalid registry at ${source}: ${err.message}`, {
      code: err.code ?? "BAD_REGISTRY",
    });
  }
}

export function validateSnapshot(value, source = "registry") {
  return validate(value, source).snapshot;
}

export async function loadRegistry({ packageRoot, registryPath, registry }) {
  if (registry != null) return validate(registry, "injected");
  const sourcePath = registryPath ? path.resolve(registryPath) : path.join(packageRoot, "dist", "registry.json");
  const source = registryPath ? `local:${sourcePath} (trusted local snapshot)` : sourcePath;
  let value;
  try {
    value = JSON.parse(await readFile(sourcePath, "utf8"));
  } catch (err) {
    throw new CliError(`Cannot load registry at ${sourcePath}: ${err.message}`, {
      code: err.code === "ENOENT" ? "MISSING_REGISTRY" : "BAD_REGISTRY",
    });
  }
  return validate(value, source);
}
