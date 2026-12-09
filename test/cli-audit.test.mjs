import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { run } from "../lib/cli/index.js";
import { compareVersions } from "../lib/cli/install.js";
import { PROJECT_LOCK_NAME, withProjectLock } from "../lib/cli/project-lock.js";
import { sha256 } from "../lib/registry.js";

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function fileEntry(filePath, content) {
  return { path: filePath, content, sha256: sha256(content) };
}

function baseRegistry() {
  const shared = fileEntry(
    "tgcloud/lib/gramblocks/shared.js",
    "export const shared = 'a';\n",
  );
  const onlyA = fileEntry(
    "tgcloud/lib/gramblocks/only-a.js",
    "export const onlyA = 1;\n",
  );
  const onlyB = fileEntry(
    "tgcloud/lib/gramblocks/only-b.js",
    "export const onlyB = 1;\n",
  );
  return {
    schemaVersion: 1,
    blocks: [
      {
        id: "block-a",
        name: "Block A",
        description: "Owner A",
        category: "data",
        version: "1.0.0",
        dependencies: [],
        integration: ["Use A"],
        sources: ["https://example.test/a"],
        verification: ["local"],
        files: [shared, onlyA],
      },
      {
        id: "block-b",
        name: "Block B",
        description: "Owner B",
        category: "data",
        version: "1.0.0",
        dependencies: [],
        integration: ["Use B"],
        sources: ["https://example.test/b"],
        verification: ["local"],
        files: [onlyB],
      },
      {
        id: "leaf-block",
        name: "Leaf",
        description: "Leaf",
        category: "operations",
        version: "1.0.0",
        dependencies: [],
        integration: ["Import leaf"],
        sources: ["https://example.test/leaf"],
        verification: ["local"],
        files: [
          fileEntry("tgcloud/lib/gramblocks/leaf.js", "export const leaf = 'v1';\n"),
        ],
      },
    ],
  };
}

async function makeProject() {
  const root = await mkdtemp(path.join(tmpdir(), "gramblocks-cli-audit-"));
  await mkdir(path.join(root, "tgcloud"), { recursive: true });
  await writeFile(path.join(root, "tgcloud", "README"), "tgcloud project\n");
  return root;
}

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
    registry: extra.registry ?? baseRegistry(),
    cwd: extra.cwd,
    stdout: { write: (s) => out.push(s) },
    stderr: { write: (s) => err.push(s) },
    ...extra,
  });
  return { ...outcome, stdout: out.join(""), stderr: err.join("") };
}

describe("gramblocks CLI audit fixes", () => {
  it("installs new dependencies while updating an installed root", async (t) => {
    const root = await makeProject();
    t.after(() => rm(root, { recursive: true, force: true }));
    assert.equal((await invoke(["add", "block-a"], { cwd: root })).exitCode, 0);
    const registry = baseRegistry();
    const [block] = registry.blocks;
    block.version = "1.1.0";
    block.dependencies = ["block-b"];
    const result = await invoke(["update", "block-a"], { cwd: root, registry });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(result.result.plan, ["block-b", "block-a"]);
    const lock = JSON.parse(await readFile(path.join(root, ".gramblocks-lock.json"), "utf8"));
    assert.equal(lock.blocks["block-a"].version, "1.1.0");
    assert.equal(lock.blocks["block-b"].version, "1.0.0");
  });

  it("rejects empty inline flag values", async () => {
    for (const argv of [
      ["list", "--category=", "--json"],
      ["status", "--cwd=", "--json"],
      ["list", "--registry=", "--json"],
    ]) {
      const json = await invoke(argv);
      assert.equal(json.exitCode, 1, argv.join(" "));
      assert.equal(JSON.parse(json.stdout).error.code, "BAD_ARGS");
    }
  });

  it("emits JSON for unexpected non-CliError failures", async () => {
    /** @type {string[]} */
    const out = [];
    /** @type {string[]} */
    const err = [];
    let writes = 0;
    const outcome = await run({
      argv: ["list", "--json"],
      exit: false,
      packageRoot: PACKAGE_ROOT,
      version: "0.0.0-test",
      registry: baseRegistry(),
      stdout: {
        write(s) {
          writes += 1;
          if (writes === 1) throw new TypeError("boom-injected");
          out.push(s);
        },
      },
      stderr: { write: (s) => err.push(s) },
    });
    assert.equal(outcome.exitCode, 1);
    const payload = JSON.parse(out.join(""));
    assert.equal(payload.ok, false);
    assert.equal(payload.error.code, "UNEXPECTED");
    assert.match(payload.error.message, /boom-injected/);
    assert.equal(err.join(""), "");
  });

  it("preserves local edits when upstream content is unchanged", async () => {
    const project = await makeProject();
    const v1 = baseRegistry();
    assert.equal(
      (await invoke(["add", "leaf-block", "--cwd", project, "--json"], { registry: v1 })).exitCode,
      0,
    );
    const leafPath = path.join(project, "tgcloud/lib/gramblocks/leaf.js");
    await writeFile(leafPath, "export const leaf = 'custom';\n");

    const sameDigest = structuredClone(v1);
    const leaf = sameDigest.blocks.find((b) => b.id === "leaf-block");
    leaf.version = "1.0.1";

    const updated = await invoke(["update", "leaf-block", "--cwd", project, "--json"], {
      registry: sameDigest,
    });
    assert.equal(updated.exitCode, 0, updated.stdout + updated.stderr);
    const body = JSON.parse(updated.stdout);
    assert.ok(body.drift.some((d) => d.path.endsWith("leaf.js")));
    assert.equal(await readFile(leafPath, "utf8"), "export const leaf = 'custom';\n");
    const lock = JSON.parse(await readFile(path.join(project, ".gramblocks-lock.json"), "utf8"));
    assert.equal(lock.blocks["leaf-block"].version, "1.0.1");
    assert.equal(
      lock.blocks["leaf-block"].files["tgcloud/lib/gramblocks/leaf.js"],
      sha256("export const leaf = 'v1';\n"),
    );
  });

  it("refuses silent downgrade and update of missing roots", async () => {
    const project = await makeProject();
    const v1 = baseRegistry();
    assert.equal(
      (await invoke(["add", "leaf-block", "--cwd", project, "--json"], { registry: v1 })).exitCode,
      0,
    );

    const older = structuredClone(v1);
    const leaf = older.blocks.find((b) => b.id === "leaf-block");
    leaf.version = "0.9.0";
    leaf.files[0].content = "export const leaf = 'old';\n";
    leaf.files[0].sha256 = sha256(leaf.files[0].content);

    const down = await invoke(["update", "leaf-block", "--cwd", project, "--json"], {
      registry: older,
    });
    assert.equal(down.exitCode, 2);
    assert.equal(JSON.parse(down.stdout).conflicts[0].code, "DOWNGRADE");
    const lock = JSON.parse(await readFile(path.join(project, ".gramblocks-lock.json"), "utf8"));
    assert.equal(lock.blocks["leaf-block"].version, "1.0.0");

    const bare = await makeProject();
    const missing = await invoke(["update", "leaf-block", "--cwd", bare, "--json"], {
      registry: v1,
    });
    assert.equal(missing.exitCode, 2);
    assert.equal(JSON.parse(missing.stdout).conflicts[0].code, "NOT_INSTALLED");
  });

  it("transfers exact-path ownership when old owner drops an unmodified file", async () => {
    const project = await makeProject();
    const v1 = baseRegistry();
    assert.equal(
      (await invoke(["add", "block-a", "block-b", "--cwd", project, "--json"], { registry: v1 }))
        .exitCode,
      0,
    );

    const v2 = structuredClone(v1);
    const a = v2.blocks.find((b) => b.id === "block-a");
    const b = v2.blocks.find((b) => b.id === "block-b");
    a.version = "1.1.0";
    a.files = a.files.filter((f) => f.path.endsWith("only-a.js"));
    b.version = "1.1.0";
    b.files = [
      fileEntry("tgcloud/lib/gramblocks/shared.js", "export const shared = 'a';\n"),
      ...b.files,
    ];

    const transferred = await invoke(["update", "block-a", "block-b", "--cwd", project, "--json"], {
      registry: v2,
    });
    assert.equal(transferred.exitCode, 0, transferred.stdout + transferred.stderr);
    const lock = JSON.parse(await readFile(path.join(project, ".gramblocks-lock.json"), "utf8"));
    assert.equal(lock.blocks["block-a"].files["tgcloud/lib/gramblocks/shared.js"], undefined);
    assert.ok(lock.blocks["block-b"].files["tgcloud/lib/gramblocks/shared.js"]);
    assert.equal(
      await readFile(path.join(project, "tgcloud/lib/gramblocks/shared.js"), "utf8"),
      "export const shared = 'a';\n",
    );
  });

  it("preserves retired source and drops its ownership after the developer moves it", async (t) => {
    const cwd = await makeProject();
    t.after(() => rm(cwd, { recursive: true, force: true }));
    const v1 = baseRegistry();
    assert.equal((await invoke(["add", "block-a"], { cwd, registry: v1 })).exitCode, 0);
    const retired = v1.blocks[0].files[0].path;
    const v2 = structuredClone(v1);
    v2.blocks[0].version = "1.1.0";
    v2.blocks[0].files.shift();

    await writeFile(path.join(cwd, retired), "// customized\n");
    assert.equal((await invoke(["update", "block-a"], { cwd, registry: v2 })).exitCode, 0);
    assert.equal(await readFile(path.join(cwd, retired), "utf8"), "// customized\n");
    await rm(path.join(cwd, retired));
    const preview = await invoke(["update", "block-a", "--dry-run"], { cwd, registry: v2 });
    assert.equal(preview.result.decisions.find(item => item.path === retired).action, "forget-obsolete");
    const lockPath = path.join(cwd, ".gramblocks-lock.json");
    assert.ok(JSON.parse(await readFile(lockPath, "utf8")).blocks["block-a"].files[retired]);
    assert.equal((await invoke(["update", "block-a"], { cwd, registry: v2 })).exitCode, 0);
    assert.equal(JSON.parse(await readFile(lockPath, "utf8")).blocks["block-a"].files[retired], undefined);
    assert.equal((await invoke(["status"], { cwd, registry: v2 })).exitCode, 0);
  });

  it("status reports install locks, interrupted fresh adds, and path-error (not symlink)", async () => {
    const project = await makeProject();
    const registry = baseRegistry();

    await mkdir(path.join(project, "tgcloud/lib/gramblocks"), { recursive: true });
    await writeFile(
      path.join(project, "tgcloud/lib/gramblocks/leaf.js"),
      "export const leaf = 'v1';\n",
    );

    await mkdir(path.join(project, "tgcloud/lib/gramblocks/only-a.js"), { recursive: true });
    await writeFile(
      path.join(project, ".gramblocks-lock.json"),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          blocks: {
            "block-a": {
              version: "1.0.0",
              files: {
                "tgcloud/lib/gramblocks/only-a.js": sha256("export const onlyA = 1;\n"),
                "tgcloud/lib/gramblocks/shared.js": sha256("export const shared = 'a';\n"),
              },
            },
          },
        },
        null,
        2,
      )}\n`,
    );

    await writeFile(path.join(project, PROJECT_LOCK_NAME), `${process.pid}\n`);

    const status = await invoke(["status", "--cwd", project, "--json"], { registry });
    assert.equal(status.exitCode, 1);
    const body = JSON.parse(status.stdout);
    assert.equal(body.ok, false);
    assert.match(body.message, /issues/i);
    assert.ok(body.installLock);
    assert.equal(body.installLock.pid, String(process.pid));
    assert.ok(body.interruptedFresh.some((item) => item.blockId === "leaf-block"));
    const blockA = body.blocks.find((b) => b.id === "block-a");
    const pathIssue = blockA.files.find((f) => f.path.endsWith("only-a.js"));
    assert.equal(pathIssue.state, "path-error");
    assert.notEqual(pathIssue.state, "symlink-blocked");
  });

  it("project lock cleanup keeps original failure and does not delete a replaced lock", async () => {
    const project = await makeProject();
    const lockPath = path.join(project, PROJECT_LOCK_NAME);

    await assert.rejects(
      () =>
        withProjectLock(project, async () => {
          throw new Error("primary-failure");
        }),
      /primary-failure/,
    );
    await assert.rejects(readFile(lockPath));

    let saw = false;
    await assert.rejects(
      () =>
        withProjectLock(project, async () => {
          await writeFile(lockPath, "99999\n");
          saw = true;
          throw new Error("fail-after-replace");
        }),
      /fail-after-replace/,
    );
    assert.equal(saw, true);
    assert.equal(await readFile(lockPath, "utf8"), "99999\n");
  });

  it("compareVersions orders dotted numeric versions", () => {
    assert.ok(compareVersions("1.1.0", "1.0.0") > 0);
    assert.ok(compareVersions("0.9.0", "1.0.0") < 0);
    assert.equal(compareVersions("1.0.0", "1.0.0"), 0);
  });

  it("includes nextAction on successful install JSON", async () => {
    const project = await makeProject();
    const result = await invoke(["add", "leaf-block", "--cwd", project, "--json"]);
    assert.equal(result.exitCode, 0);
    const body = JSON.parse(result.stdout);
    assert.match(body.nextAction, /status/);
  });
});
