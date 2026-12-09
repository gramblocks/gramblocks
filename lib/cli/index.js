import { readFile } from "node:fs/promises";
import path from "node:path";
import { CliError } from "./errors.js";
import { helpText } from "./help.js";
import { runInstall } from "./install.js";
import { parseArgs } from "./parse.js";
import { loadRegistry, resolvePackageRoot } from "./registry.js";
import { runStatus } from "./status.js";
import { listRecipes } from "../recipes.js";
import { resolveBlocks } from "../registry.js";
import { collectSchemaTableExports } from "../schema.js";

/**
 * @typedef {{
 *   argv?: string[],
 *   cwd?: string,
 *   packageRoot?: string,
 *   version?: string,
 *   registry?: unknown,
 *   registryPath?: string | null,
 *   stdout?: { write: (s: string) => void },
 *   stderr?: { write: (s: string) => void },
 *   exit?: boolean,
 * }} RunOptions
 *
 * @typedef {{
 *   exitCode: number,
 *   result?: unknown,
 * }} RunOutcome
 */

/**
 * Programmatic CLI entry. Inject `registry` for tests instead of reading dist/registry.json.
 *
 * @param {RunOptions} [options]
 * @returns {Promise<RunOutcome>}
 */
export async function run(options = {}) {
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const argv = options.argv ?? process.argv.slice(2);
  const packageRoot = options.packageRoot ?? resolvePackageRoot();
  const defaultCwd = options.cwd ?? process.cwd();

  try {
    const parsed = parseArgs(argv);
    const version = options.version ?? (await readPackageVersion(packageRoot));

    if (parsed.command === "help") {
      stdout.write(helpText(version));
      return finish(0, options);
    }
    if (parsed.command === "version") {
      stdout.write(`${version}\n`);
      return finish(0, options, { version });
    }

    const loaded = await loadRegistry({
      packageRoot,
      registry: options.registry,
      registryPath: parsed.registry ?? options.registryPath ?? null,
    });

    if (parsed.command === "recipes") {
      const recipes = listRecipes(loaded.byId).filter(recipe => !parsed.ids.length || parsed.ids[0] === recipe.id);
      if (parsed.ids.length && !recipes.length) throw new CliError(`Unavailable recipe: ${parsed.ids[0]}`, { code: "UNKNOWN_RECIPE" });
      const result = { recipes };
      if (parsed.json) stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      else for (const recipe of recipes) {
        stdout.write(`@${recipe.id}  ${recipe.name} — ${recipe.description}\n`);
        if (parsed.ids.length) {
          for (const step of recipe.steps) stdout.write(`  - ${step}\n`);
          writeSchemaExports(stdout, recipe.schemaExports);
        }
      }
      return finish(0, options, result);
    }

    if (parsed.command === "list") {
      let blocks = loaded.snapshot.blocks;
      if (parsed.category) {
        blocks = blocks.filter((b) => b.category === parsed.category);
      }
      const rows = blocks.map((b) => ({
        id: b.id,
        name: b.name,
        category: b.category,
        version: b.version,
        description: b.description,
      }));
      if (parsed.json) {
        stdout.write(`${JSON.stringify({ registry: loaded.source, blocks: rows }, null, 2)}\n`);
      } else {
        if (rows.length === 0) {
          stdout.write("No blocks.\n");
        } else {
          for (const row of rows) {
            stdout.write(`${row.id}\t${row.version}\t${row.category}\t${row.name}\n`);
          }
        }
      }
      return finish(0, options, { blocks: rows });
    }

    if (parsed.command === "view") {
      const block = loaded.byId.get(parsed.ids[0]);
      if (!block) {
        throw new CliError(`Unknown block id: ${parsed.ids[0]}`, { code: "UNKNOWN_BLOCK" });
      }
      const view = {
        id: block.id,
        name: block.name,
        description: block.description,
        category: block.category,
        version: block.version,
        dependencies: block.dependencies,
        integration: block.integration,
        schemaExports: collectSchemaTableExports(resolveBlocks(loaded.byId, [block.id]).flatMap(item => item.files)),
        sources: block.sources,
        verification: block.verification,
        files: block.files.map((f) => ({ path: f.path, sha256: f.sha256 })),
      };
      if (parsed.json) {
        stdout.write(`${JSON.stringify(view, null, 2)}\n`);
      } else {
        stdout.write(`${block.id} ${block.version} (${block.category})\n`);
        stdout.write(`${block.name}\n`);
        stdout.write(`${block.description}\n`);
        if (block.dependencies.length) {
          stdout.write(`dependencies: ${block.dependencies.join(", ")}\n`);
        }
        stdout.write("files:\n");
        for (const f of block.files) {
          stdout.write(`  ${f.path}\n`);
        }
        stdout.write("integration:\n");
        for (const line of block.integration) {
          stdout.write(`  - ${line}\n`);
        }
        writeSchemaExports(stdout, view.schemaExports);
      }
      return finish(0, options, view);
    }

    if (parsed.command === "status") {
      const result = await runStatus({
        cwd: parsed.cwd ?? defaultCwd,
        byId: loaded.byId,
      });
      if (parsed.json) {
        stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        stdout.write(`project: ${result.projectRoot}\n`);
        if (result.installLock) {
          stdout.write(`install-lock: ${result.installLock.detail}\n`);
          if (result.installLock.pid) stdout.write(`  pid: ${result.installLock.pid}\n`);
        }
        if (result.blocks.length === 0 && result.interruptedFresh.length === 0) {
          stdout.write("No blocks installed.\n");
        }
        for (const b of result.blocks) {
          stdout.write(`${b.id}@${b.version} [${b.status}]`);
          if (b.upstreamVersion && b.upstreamVersion !== b.version) {
            stdout.write(` upstream=${b.upstreamVersion}`);
          }
          stdout.write("\n");
          for (const f of b.files) {
            if (f.state === "ok") continue;
            stdout.write(`  ${f.path}: ${f.state}${f.detail ? ` (${f.detail})` : ""}\n`);
          }
        }
        if (result.collisions.length) {
          stdout.write("collisions:\n");
          for (const c of result.collisions) {
            stdout.write(`  ${c.path}: ${c.detail}\n`);
          }
        }
        if (result.interruptedFresh.length) {
          stdout.write("interrupted-fresh:\n");
          for (const item of result.interruptedFresh) {
            stdout.write(`  ${item.blockId}\t${item.path}: ${item.detail}\n`);
          }
        }
        stdout.write(`${result.message}\n`);
        stdout.write(`${result.interruptionNote}\n`);
      }
      return finish(result.ok ? 0 : 1, options, result);
    }

    if (parsed.command === "add" || parsed.command === "update") {
      const recipes = parsed.ids.some(id => id.startsWith("@")) ? listRecipes(loaded.byId) : [];
      const ids = parsed.ids.flatMap(id => {
        if (!id.startsWith("@")) return id;
        const recipe = recipes.find(entry => entry.id === id.slice(1));
        if (!recipe) throw new CliError(`Unavailable recipe: ${id}`, { code: "UNKNOWN_RECIPE" });
        return recipe.roots;
      });
      const result = await runInstall({
        action: parsed.command,
        ids,
        cwd: parsed.cwd ?? defaultCwd,
        dryRun: parsed.dryRun,
        byId: loaded.byId,
      });
      if (parsed.json) {
        stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        stdout.write(`plan: ${result.plan.join(" -> ")}\n`);
        for (const d of result.decisions) {
          stdout.write(`${d.action}\t${d.blockId}\t${d.path}${d.reason ? `\t${d.reason}` : ""}\n`);
          if (d.conflict) {
            stdout.write(
              `  conflict: last=${d.conflict.lastUpstreamSha256} current=${d.conflict.currentSha256} upstream=${d.conflict.upstreamSha256}\n`,
            );
            stdout.write(`  resolution: ${d.conflict.resolution}\n`);
          }
        }
        if (result.wrote.length) {
          stdout.write(`wrote ${result.wrote.length} file(s)\n`);
        }
        if (result.message) stdout.write(`${result.message}\n`);
        if (result.nextAction) stdout.write(`next: ${result.nextAction}\n`);
      }
      return finish(result.ok ? 0 : 2, options, result);
    }

    throw new CliError(`Unhandled command: ${parsed.command}`, { code: "UNKNOWN_COMMAND" });
  } catch (err) {
    const wantsJson = argvIncludesJson(argv);
    if (err instanceof CliError) {
      const payload = {
        ok: false,
        error: { code: err.code, message: err.message, details: err.details ?? null },
      };
      if (wantsJson) {
        stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
      } else {
        stderr.write(`error: ${err.message}\n`);
      }
      return finish(err.exitCode, options, payload);
    }
    const message = err instanceof Error ? err.message : String(err);
    const payload = {
      ok: false,
      error: { code: "UNEXPECTED", message, details: null },
    };
    if (wantsJson) {
      stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      stderr.write(`error: ${message}\n`);
    }
    return finish(1, options, payload);
  }
}

function writeSchemaExports(stdout, schemaExports) {
  if (!schemaExports.length) return;
  stdout.write("Available table exports for tgcloud/schema.js:\n");
  for (const { symbol, from } of schemaExports) {
    stdout.write(`  export { ${symbol} } from '${from}'\n`);
  }
}

/**
 * @param {number} exitCode
 * @param {RunOptions} options
 * @param {unknown} [result]
 * @returns {RunOutcome}
 */
function finish(exitCode, options, result) {
  // Bin entry calls run() without argv; tests pass argv and exit:false.
  const shouldExit =
    options.exit === true || (options.exit !== false && options.argv === undefined);
  if (shouldExit) {
    process.exitCode = exitCode;
  }
  return { exitCode, result };
}

/**
 * @param {string[]} argv
 */
function argvIncludesJson(argv) {
  return argv.includes("--json");
}

/**
 * @param {string} packageRoot
 */
async function readPackageVersion(packageRoot) {
  try {
    const text = await readFile(path.join(packageRoot, "package.json"), "utf8");
    const pkg = JSON.parse(text);
    if (typeof pkg.version === "string" && pkg.version) return pkg.version;
  } catch {
    // Parent owns package.json; tolerate absence in incomplete checkouts / tests.
  }
  return "0.0.0-dev";
}

export { CliError } from "./errors.js";
export { buildDependencyPlan } from "./plan.js";
export { loadRegistry, validateSnapshot, resolvePackageRoot } from "./registry.js";
export { helpText } from "./help.js";
