import { CliError } from "./errors.js";

/**
 * Build a deterministic topological install plan for the requested block IDs.
 * Dependencies come before dependents. Sibling order is lexical by id.
 *
 * @param {string[]} requestIds
 * @param {Map<string, import('./registry.js').RegistryBlock>} byId
 * @returns {{ plan: string[], inspectable: Array<{ id: string, version: string, dependencies: string[] }> }}
 */
export function buildDependencyPlan(requestIds, byId) {
  const unique = [...new Set(requestIds)];
  for (const id of unique) {
    if (!byId.has(id)) {
      throw new CliError(`Unknown block id: ${id}`, { code: "UNKNOWN_BLOCK" });
    }
  }

  /** @type {Set<string>} */
  const needed = new Set();
  /** @type {string[]} */
  const stack = [...unique].sort();

  while (stack.length > 0) {
    const id = stack.pop();
    if (needed.has(id)) continue;
    needed.add(id);
    const block = byId.get(id);
    for (const dep of [...block.dependencies].sort().reverse()) {
      if (!byId.has(dep)) {
        throw new CliError(`Block ${id} depends on missing ${dep}`, {
          code: "MISSING_DEPENDENCY",
        });
      }
      if (!needed.has(dep)) stack.push(dep);
    }
  }

  const kahn = kahnSort(needed, byId);
  return {
    plan: kahn,
    inspectable: kahn.map((id) => {
      const b = byId.get(id);
      return { id, version: b.version, dependencies: [...b.dependencies] };
    }),
  };
}

/**
 * Kahn topological sort with lexical ready-set for determinism.
 * @param {Set<string>} needed
 * @param {Map<string, import('./registry.js').RegistryBlock>} byId
 */
function kahnSort(needed, byId) {
  /** @type {Map<string, number>} */
  const indeg = new Map();
  /** @type {Map<string, string[]>} */
  const dependents = new Map();

  for (const id of needed) {
    indeg.set(id, 0);
    dependents.set(id, []);
  }
  for (const id of needed) {
    const block = byId.get(id);
    for (const dep of block.dependencies) {
      if (!needed.has(dep)) continue;
      indeg.set(id, (indeg.get(id) ?? 0) + 1);
      dependents.get(dep).push(id);
    }
  }
  for (const [, list] of dependents) list.sort();

  /** @type {string[]} */
  const ready = [...needed].filter((id) => indeg.get(id) === 0).sort();
  /** @type {string[]} */
  const out = [];

  while (ready.length > 0) {
    const id = ready.shift();
    out.push(id);
    for (const child of dependents.get(id)) {
      const next = (indeg.get(child) ?? 0) - 1;
      indeg.set(child, next);
      if (next === 0) {
        ready.push(child);
        ready.sort();
      }
    }
  }

  if (out.length !== needed.size) {
    throw new CliError("Dependency cycle detected", { code: "DEP_CYCLE" });
  }
  return out;
}
