import { CliError } from "./errors.js";

/**
 * @typedef {{
 *   command: 'list' | 'view' | 'add' | 'update' | 'status' | 'recipes' | 'help' | 'version',
 *   ids: string[],
 *   category: string | null,
 *   cwd: string | null,
 *   registry: string | null,
 *   json: boolean,
 *   dryRun: boolean,
 * }} ParsedArgs
 */

/**
 * @param {string[]} argv
 * @returns {ParsedArgs}
 */
export function parseArgs(argv) {
  const args = [...argv];
  /** @type {ParsedArgs} */
  const out = {
    command: "help",
    ids: [],
    category: null,
    cwd: null,
    registry: null,
    json: false,
    dryRun: false,
  };

  if (args.length === 0) {
    return out;
  }

  const first = args[0];
  if (first === "--help" || first === "-h") {
    out.command = "help";
    return out;
  }
  if (first === "--version" || first === "-V") {
    out.command = "version";
    return out;
  }

  const commands = new Set(["list", "view", "add", "update", "status", "recipes", "help", "version"]);
  if (!commands.has(first)) {
    throw new CliError(`Unknown command: ${first}`, { code: "UNKNOWN_COMMAND" });
  }
  out.command = /** @type {ParsedArgs['command']} */ (first);
  args.shift();

  while (args.length > 0) {
    const token = args.shift();
    if (token === "--json") {
      out.json = true;
      continue;
    }
    if (token === "--dry-run") {
      out.dryRun = true;
      continue;
    }
    if (token === "--help" || token === "-h") {
      out.command = "help";
      return out;
    }
    if (token === "--version" || token === "-V") {
      out.command = "version";
      return out;
    }
    if (token === "--category") {
      out.category = requireFlagValue("--category", args.shift());
      continue;
    }
    if (token.startsWith("--category=")) {
      out.category = requireInlineValue("--category", token.slice("--category=".length));
      continue;
    }
    if (token === "--cwd") {
      out.cwd = requireFlagValue("--cwd", args.shift());
      continue;
    }
    if (token.startsWith("--cwd=")) {
      out.cwd = requireInlineValue("--cwd", token.slice("--cwd=".length));
      continue;
    }
    if (token === "--registry") {
      out.registry = requireFlagValue("--registry", args.shift());
      continue;
    }
    if (token.startsWith("--registry=")) {
      out.registry = requireInlineValue("--registry", token.slice("--registry=".length));
      continue;
    }
    if (token.startsWith("-")) {
      throw new CliError(`Unknown option: ${token}`, { code: "BAD_ARGS" });
    }
    out.ids.push(token);
  }

  if (out.command === "recipes" && out.ids.length > 1) {
    throw new CliError("recipes takes at most one recipe ID", { code: "BAD_ARGS" });
  }
  if (out.command === "view" && out.ids.length !== 1) {
    throw new CliError("view requires exactly one block ID", { code: "BAD_ARGS" });
  }
  if ((out.command === "add" || out.command === "update") && out.ids.length < 1) {
    throw new CliError(`${out.command} requires at least one block ID`, { code: "BAD_ARGS" });
  }
  if (out.command === "list" && out.ids.length > 0) {
    throw new CliError("list does not take block IDs", { code: "BAD_ARGS" });
  }
  if (out.command === "status" && out.ids.length > 0) {
    throw new CliError("status does not take block IDs", { code: "BAD_ARGS" });
  }
  if (out.category !== null && out.command !== "list") {
    throw new CliError("--category is only valid with list", { code: "BAD_ARGS" });
  }
  if (out.dryRun && out.command !== "add" && out.command !== "update") {
    throw new CliError("--dry-run is only valid with add or update", { code: "BAD_ARGS" });
  }
  if (out.cwd !== null && !["add", "update", "status"].includes(out.command)) {
    throw new CliError("--cwd is only valid with add, update, or status", { code: "BAD_ARGS" });
  }

  return out;
}

/**
 * @param {string} flag
 * @param {string | undefined} value
 */
function requireFlagValue(flag, value) {
  if (!value || value.startsWith("--")) {
    throw new CliError(`${flag} requires a value`, { code: "BAD_ARGS" });
  }
  return value;
}

/**
 * @param {string} flag
 * @param {string} value
 */
function requireInlineValue(flag, value) {
  if (!value) {
    throw new CliError(`${flag} requires a non-empty value`, { code: "BAD_ARGS" });
  }
  return value;
}
