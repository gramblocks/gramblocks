import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { run } from "../lib/cli/index.js";
import { sha256 } from "../lib/registry.js";
import { buildDependencyPlan } from "../lib/cli/plan.js";
import { validateSnapshot } from "../lib/cli/registry.js";

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/**
 * @param {string} content
 * @param {string} filePath
 */
function fileEntry(filePath, content) {
  return { path: filePath, content, sha256: sha256(content) };
}

function fixtureRegistry() {
  const base = fileEntry(
    "tgcloud/lib/gramblocks/base.js",
    "export const base = true;\n",
  );
  const feature = fileEntry(
    "tgcloud/lib/gramblocks/feature.js",
    "export const feature = 1;\n",
  );
  const endpoint = fileEntry(
    "tgcloud/endpoints/gramblocks_feature.js",
    "export default async function handler() { return { ok: true }; }\n",
  );
  const web = fileEntry(
    "gramblocks-web/feature.js",
    "export const ui = 'feature';\n",
  );
  const leaf = fileEntry(
    "tgcloud/lib/gramblocks/leaf.js",
    "export const leaf = 'v1';\n",
  );

  return {
    schemaVersion: 1,
    blocks: [
      {
        id: "base-util",
        name: "Base util",
        description: "Shared base helper.",
        category: "data",
        version: "1.0.0",
        dependencies: [],
        integration: ["Import base from tgcloud/lib/gramblocks/base.js"],
        sources: ["https://example.test/base"],
        verification: ["local"],
        files: [base],
      },
      {
        id: "feature-kit",
        name: "Feature kit",
        description: "Feature that depends on base.",
        category: "bot",
        version: "1.0.0",
        dependencies: ["base-util"],
        integration: ["Wire feature handler from tgcloud/lib/gramblocks/feature.js"],
        sources: ["https://example.test/feature"],
        verification: ["local"],
        files: [feature, endpoint, web],
      },
      {
        id: "leaf-block",
        name: "Leaf",
        description: "Independent leaf.",
        category: "operations",
        version: "1.0.0",
        dependencies: [],
        integration: ["Import leaf"],
        sources: ["https://example.test/leaf"],
        verification: ["local"],
        files: [leaf],
      },
    ],
  };
}

/**
 * @param {unknown} registry
 */
function registryV2(registry) {
  const next = structuredClone(registry);
  const leaf = next.blocks.find((b) => b.id === "leaf-block");
  leaf.version = "1.1.0";
  leaf.files[0].content = "export const leaf = 'v2';\n";
  leaf.files[0].sha256 = sha256(leaf.files[0].content);
  return next;
}

async function makeProject() {
  const root = await mkdtemp(path.join(tmpdir(), "gramblocks-cli-"));
  await mkdir(path.join(root, "tgcloud"), { recursive: true });
  await writeFile(path.join(root, "tgcloud", "README"), "tgcloud project\n");
  return root;
}

/**
 * @param {string[]} argv
 * @param {object} extra
 */
async function invoke(argv, extra = {}) {
  /** @type {string[]} */
  const out = [];
  /** @type {string[]} */
  const err = [];
  const outcome = await run({
    argv,
    exit: false,
    packageRoot: PACKAGE_ROOT,
    version: "0.0.0-test",
    registry: extra.registry ?? fixtureRegistry(),
    cwd: extra.cwd,
    stdout: { write: (s) => out.push(s) },
    stderr: { write: (s) => err.push(s) },
    ...extra,
  });
  return {
    ...outcome,
    stdout: out.join(""),
    stderr: err.join(""),
  };
}

describe("gramblocks CLI", () => {
  it("validates snapshot digests and indexes blocks", () => {
    const snap = validateSnapshot(fixtureRegistry(), "fixture");
    assert.equal(snap.blocks.length, 3);
    assert.equal(snap.blocks[0].id, "base-util");
  });

  it("builds a deterministic topological dependency plan", () => {
    const snap = validateSnapshot(fixtureRegistry(), "fixture");
    const byId = new Map(snap.blocks.map((b) => [b.id, b]));
    const { plan, inspectable } = buildDependencyPlan(["feature-kit"], byId);
    assert.deepEqual(plan, ["base-util", "feature-kit"]);
    assert.deepEqual(
      inspectable.map((x) => x.id),
      plan,
    );
  });

  it("prints help and version", async () => {
    const help = await invoke(["--help"]);
    assert.equal(help.exitCode, 0);
    assert.match(help.stdout, /gramblocks 0\.0\.0-test/);
    assert.match(help.stdout, /interrupted/);

    const ver = await invoke(["--version"]);
    assert.equal(ver.exitCode, 0);
    assert.equal(ver.stdout.trim(), "0.0.0-test");
  });

  it("lists and views blocks with JSON", async () => {
    const list = await invoke(["list", "--json"]);
    assert.equal(list.exitCode, 0);
    const listJson = JSON.parse(list.stdout);
    assert.equal(listJson.blocks.length, 3);

    const filtered = await invoke(["list", "--category", "bot", "--json"]);
    const filteredJson = JSON.parse(filtered.stdout);
    assert.equal(filteredJson.blocks.length, 1);
    assert.equal(filteredJson.blocks[0].id, "feature-kit");

    const view = await invoke(["view", "feature-kit", "--json"]);
    const viewJson = JSON.parse(view.stdout);
    assert.equal(viewJson.id, "feature-kit");
    assert.equal(viewJson.dependencies[0], "base-util");
    assert.equal(viewJson.files.length, 3);
  });

  it("installs a multi-block dependency plan into a temp project", async () => {
    const project = await makeProject();
    const result = await invoke(["add", "feature-kit", "--cwd", project, "--json"]);
    assert.equal(result.exitCode, 0, result.stdout + result.stderr);
    const body = JSON.parse(result.stdout);
    assert.deepEqual(body.plan, ["base-util", "feature-kit"]);
    assert.equal(body.ok, true);
    assert.ok(body.wrote.length >= 3);

    const base = await readFile(path.join(project, "tgcloud/lib/gramblocks/base.js"), "utf8");
    assert.match(base, /base = true/);
    const endpoint = await readFile(
      path.join(project, "tgcloud/endpoints/gramblocks_feature.js"),
      "utf8",
    );
    assert.match(endpoint, /handler/);
    const web = await readFile(path.join(project, "gramblocks-web/feature.js"), "utf8");
    assert.match(web, /feature/);

    const lock = JSON.parse(await readFile(path.join(project, ".gramblocks-lock.json"), "utf8"));
    assert.equal(lock.blocks["base-util"].version, "1.0.0");
    assert.equal(lock.blocks["feature-kit"].version, "1.0.0");
    assert.ok(lock.blocks["feature-kit"].files["tgcloud/lib/gramblocks/feature.js"]);
  });

  it("supports dry-run without writing", async () => {
    const project = await makeProject();
    const result = await invoke(["add", "leaf-block", "--cwd", project, "--dry-run", "--json"]);
    assert.equal(result.exitCode, 0);
    const body = JSON.parse(result.stdout);
    assert.equal(body.dryRun, true);
    assert.ok(body.decisions.some((d) => d.action === "write"));

    await assert.rejects(readFile(path.join(project, ".gramblocks-lock.json")));
    await assert.rejects(readFile(path.join(project, "tgcloud/lib/gramblocks/leaf.js")));
  });

  it("skips identical existing files and conflicts on custom overwrites", async () => {
    const project = await makeProject();
    const rel = "tgcloud/lib/gramblocks/leaf.js";
    await mkdir(path.join(project, "tgcloud/lib/gramblocks"), { recursive: true });
    await writeFile(path.join(project, rel), "export const leaf = 'v1';\n");

    const identical = await invoke(["add", "leaf-block", "--cwd", project, "--json"]);
    assert.equal(identical.exitCode, 0);
    const identicalBody = JSON.parse(identical.stdout);
    assert.ok(identicalBody.decisions.every((d) => d.action === "skip-identical"));

    const project2 = await makeProject();
    await mkdir(path.join(project2, "tgcloud/lib/gramblocks"), { recursive: true });
    await writeFile(path.join(project2, rel), "export const leaf = 'custom';\n");
    const conflict = await invoke(["add", "leaf-block", "--cwd", project2, "--json"]);
    assert.equal(conflict.exitCode, 2);
    const conflictBody = JSON.parse(conflict.stdout);
    assert.equal(conflictBody.ok, false);
    assert.ok(conflictBody.conflicts.length >= 1);
    const still = await readFile(path.join(project2, rel), "utf8");
    assert.equal(still, "export const leaf = 'custom';\n");
  });

  it("blocks drifted updates when upstream changed; applies clean upstream bumps", async () => {
    const project = await makeProject();
    const v1 = fixtureRegistry();
    const first = await invoke(["add", "leaf-block", "--cwd", project, "--json"], {
      registry: v1,
    });
    assert.equal(first.exitCode, 0);

    // Local edit + upstream change → conflict; installed version preserved
    const leafPath = path.join(project, "tgcloud/lib/gramblocks/leaf.js");
    await writeFile(leafPath, "export const leaf = 'local';\n");

    const v2 = registryV2(v1);
    const drifted = await invoke(["update", "leaf-block", "--cwd", project, "--json"], {
      registry: v2,
    });
    assert.equal(drifted.exitCode, 2);
    const driftedBody = JSON.parse(drifted.stdout);
    assert.equal(driftedBody.ok, false);
    assert.ok(driftedBody.conflicts.some((c) => c.code === "DRIFT_UPSTREAM"));
    assert.equal(await readFile(leafPath, "utf8"), "export const leaf = 'local';\n");
    const locked = JSON.parse(await readFile(path.join(project, ".gramblocks-lock.json"), "utf8"));
    assert.equal(locked.blocks["leaf-block"].version, "1.0.0");

    // Clean project gets update write
    const clean = await makeProject();
    assert.equal(
      (
        await invoke(["add", "leaf-block", "--cwd", clean, "--json"], { registry: v1 })
      ).exitCode,
      0,
    );
    const updated = await invoke(["update", "leaf-block", "--cwd", clean, "--json"], {
      registry: v2,
    });
    assert.equal(updated.exitCode, 0);
    assert.equal(await readFile(path.join(clean, "tgcloud/lib/gramblocks/leaf.js"), "utf8"), "export const leaf = 'v2';\n");
    const lock = JSON.parse(await readFile(path.join(clean, ".gramblocks-lock.json"), "utf8"));
    assert.equal(lock.blocks["leaf-block"].version, "1.1.0");
  });

  it("status reports drift, missing, and JSON shape", async () => {
    const project = await makeProject();
    assert.equal(
      (await invoke(["add", "leaf-block", "--cwd", project, "--json"])).exitCode,
      0,
    );
    const leafPath = path.join(project, "tgcloud/lib/gramblocks/leaf.js");
    await writeFile(leafPath, "export const leaf = 'edited';\n");

    const status = await invoke(["status", "--cwd", project, "--json"]);
    assert.equal(status.exitCode, 1);
    const body = JSON.parse(status.stdout);
    assert.equal(body.ok, false);
    assert.match(body.message, /issues/i);
    assert.ok(body.interruptionNote);
    const leaf = body.blocks.find((b) => b.id === "leaf-block");
    assert.equal(leaf.status, "drift");
    assert.ok(leaf.files.some((f) => f.state === "drift"));
  });

  it("rejects symlink path segments and missing tgcloud", async () => {
    const project = await makeProject();
    await mkdir(path.join(project, "tgcloud/lib"), { recursive: true });
    const target = path.join(project, "elsewhere");
    await mkdir(target, { recursive: true });
    await symlink(target, path.join(project, "tgcloud/lib/gramblocks"));

    const result = await invoke(["add", "leaf-block", "--cwd", project, "--json"]);
    assert.notEqual(result.exitCode, 0);
    const body = JSON.parse(result.stdout);
    assert.equal(body.error.code, "SYMLINK_BLOCKED");

    const bare = await mkdtemp(path.join(tmpdir(), "gramblocks-bare-"));
    const missing = await invoke(["add", "leaf-block", "--cwd", bare, "--json"]);
    assert.notEqual(missing.exitCode, 0);
    assert.equal(JSON.parse(missing.stdout).error.code, "MISSING_TGCLOUD");
  });

  it("accepts --registry local path with trusted semantics", async () => {
    const project = await makeProject();
    const regPath = path.join(project, "local-registry.json");
    await writeFile(regPath, JSON.stringify(fixtureRegistry()));
    /** @type {string[]} */
    const out = [];
    const listed = await run({
      argv: ["list", "--registry", regPath, "--json"],
      exit: false,
      packageRoot: PACKAGE_ROOT,
      version: "0.0.0-test",
      stdout: { write: (s) => out.push(s) },
      stderr: { write() {} },
    });
    assert.equal(listed.exitCode, 0);
    const body = JSON.parse(out.join(""));
    assert.match(body.registry, /trusted local snapshot/);
    assert.equal(body.blocks.length, 3);
  });

  it("rejects bad digests in injected snapshots", async () => {
    const bad = fixtureRegistry();
    bad.blocks[0].files[0].sha256 = createHash("sha256").update("nope").digest("hex");
    const result = await invoke(["list", "--json"], { registry: bad });
    assert.notEqual(result.exitCode, 0);
    assert.equal(JSON.parse(result.stdout).error.code, "BAD_DIGEST");
  });
});
