import { resolveBlocks } from "../registry.js";
import { CliError } from "./errors.js";

export function buildDependencyPlan(requestIds, byId) {
  for (const id of requestIds) {
    if (!byId.has(id)) throw new CliError(`Unknown block id: ${id}`, { code: "UNKNOWN_BLOCK" });
  }
  const blocks = resolveBlocks(byId, [...requestIds].sort());
  return {
    plan: blocks.map((block) => block.id),
    inspectable: blocks.map(({ id, version, dependencies }) => ({ id, version, dependencies })),
  };
}
