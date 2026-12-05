import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { register } from "node:module";
import { dirname, join } from "node:path";
import { beforeEach, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createSdkStyleDb } from "./helpers/data-sqlite.mjs";
import {
  MAX_COMMANDS,
  MAX_DESCRIPTION_LENGTH,
  buildSetMyCommandsParams,
  canonicalJson,
  characterLength,
  syncCommandCatalog,
  validateCommand,
  validateCommandList,
  validateCommandName,
  validateCommandDescription,
} from "../registry/command-catalog/files/tgcloud/lib/gramblocks/command-catalog.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const REGISTRY = join(ROOT, "registry");
const BLOCK_ID = "command-catalog";

register("./helpers/sdk-alias-loader.mjs", pathToFileURL(join(ROOT, "test/")));

const CATALOG_DDL = `
CREATE TABLE gb_command_catalog (
  slot_key TEXT PRIMARY KEY NOT NULL,
  payload_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
`;

/** @type {ReturnType<typeof createSdkStyleDb>} */
let db;

/**
 * @param {Record<string, Function>} [impl]
 */
function fakeApi(impl = {}) {
  /** @type {object[]} */
  const calls = [];
  const apiInjected = async (method, params) => {
    calls.push({ method, params });
    if (typeof impl[method] === "function") {
      return impl[method](params);
    }
    if (method === "setMyCommands" || method === "setChatMenuButton") {
      return true;
    }
    throw Object.assign(new Error(`Unexpected API call: ${method}`), {
      error_code: 400,
      description: `Unexpected API call: ${method}`,
    });
  };
  return { apiInjected, calls };
}

function sampleCommands(count = 2) {
  return Array.from({ length: count }, (_, i) => ({
    command: i === 0 ? "start" : `cmd${i}`,
    description: i === 0 ? "Start the bot" : `Command number ${i}`,
  }));
}

beforeEach(() => {
  db = createSdkStyleDb();
  db.exec(CATALOG_DDL);
});

describe("command-catalog manifest", () => {
  it("ships a valid local-only bot block with no dependencies", () => {
    const manifest = JSON.parse(readFileSync(join(REGISTRY, BLOCK_ID, "block.json"), "utf8"));
    assert.equal(manifest.id, BLOCK_ID);
    assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
    assert.equal(manifest.category, "bot");
    assert.deepEqual(manifest.dependencies, []);
    assert.ok(Array.isArray(manifest.integration) && manifest.integration.length >= 1);
    assert.ok(Array.isArray(manifest.sources) && manifest.sources.length >= 1);
    assert.deepEqual(manifest.verification, ["local"]);
    assert.ok(!manifest.verification.includes("live"));

    const filesDir = join(REGISTRY, BLOCK_ID, "files");
    assert.equal(existsSync(filesDir), true);
    const jsFiles = [];
    const walk = (dir) => {
      for (const name of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, name.name);
        if (name.isDirectory()) walk(p);
        else if (name.name.endsWith(".js")) jsFiles.push(p);
      }
    };
    walk(filesDir);
    assert.ok(jsFiles.some((p) => p.endsWith("command-catalog.js")));
    assert.ok(jsFiles.some((p) => p.endsWith("command-catalog-schema.js")));
    for (const file of jsFiles) {
      const content = readFileSync(file, "utf8");
      assert.ok(!/\bfrom\s+["']node:|\bimport\s*\(\s*["']node:/.test(content));
      assert.ok(!content.includes("setMySettings("));
    }
  });
});

describe("command-catalog schema", () => {
  it("loads via sdk/db and exports gb_command_catalog", async () => {
    const schema = await import(
      "../registry/command-catalog/files/tgcloud/lib/gramblocks/command-catalog-schema.js"
    );
    assert.ok(schema.gbCommandCatalog);
    assert.equal(schema.gbCommandCatalog.__table, "gb_command_catalog");
  });
});

describe("command catalog validation", () => {
  it("rejects more than 100 commands", () => {
    const commands = sampleCommands(MAX_COMMANDS + 1);
    const result = validateCommandList(commands);
    assert.equal(result.ok, false);
    assert.equal(result.reason, "too_many_commands");
  });

  it("accepts exactly 100 valid commands", () => {
    const result = validateCommandList(sampleCommands(MAX_COMMANDS));
    assert.equal(result.ok, true);
    assert.equal(result.commands.length, MAX_COMMANDS);
  });

  it("rejects a short command name", () => {
    assert.equal(validateCommandName("").ok, false);
    assert.equal(validateCommandName("").reason, "short_command_name");
    assert.equal(validateCommandName(null).reason, "short_command_name");
    assert.equal(
      validateCommand({ command: "", description: "Start the bot" }).reason,
      "short_command_name",
    );
  });

  it("rejects a command name that is not a 1..32 lowercase token", () => {
    assert.equal(validateCommandName("Start").reason, "invalid_command_name");
    assert.equal(validateCommandName("/start").reason, "invalid_command_name");
    assert.equal(validateCommandName("1start").reason, "invalid_command_name");
    assert.equal(validateCommandName("a".repeat(33)).reason, "invalid_command_name");
    assert.equal(validateCommandName("a").ok, true);
    assert.equal(validateCommandName("help_2").ok, true);
  });

  it("rejects a bad description", () => {
    assert.equal(validateCommandDescription("").reason, "bad_description");
    assert.equal(validateCommandDescription("   ").reason, "bad_description");
    assert.equal(validateCommandDescription(null).reason, "bad_description");
    assert.equal(validateCommandDescription(12).reason, "bad_description");
    assert.equal(
      validateCommandDescription("x".repeat(MAX_DESCRIPTION_LENGTH + 1)).reason,
      "bad_description",
    );
    assert.equal(validateCommandDescription("x".repeat(MAX_DESCRIPTION_LENGTH)).ok, true);
    assert.equal(
      validateCommand({ command: "start", description: "" }).reason,
      "bad_description",
    );
  });

  it("counts description length in UTF-16 code units", () => {
    assert.equal(characterLength("é"), 1);
    assert.equal(characterLength("😀"), 2);
    assert.equal(validateCommandDescription("😀".repeat(MAX_DESCRIPTION_LENGTH / 2)).ok, true);
    assert.equal(
      validateCommandDescription("😀".repeat(MAX_DESCRIPTION_LENGTH / 2 + 1)).reason,
      "bad_description",
    );
  });
});

describe("command catalog sync", () => {
  it("does not call the API when more than 100 commands, a short name, or a bad description is rejected", async () => {
    const { apiInjected, calls } = fakeApi();
    const tooMany = await syncCommandCatalog({
      db,
      apiInjected,
      commands: sampleCommands(MAX_COMMANDS + 1),
    });
    assert.equal(tooMany.ok, false);
    assert.equal(tooMany.reason, "too_many_commands");

    const shortName = await syncCommandCatalog({
      db,
      apiInjected,
      commands: [{ command: "", description: "Start the bot" }],
    });
    assert.equal(shortName.ok, false);
    assert.equal(shortName.reason, "short_command_name");

    const badDescription = await syncCommandCatalog({
      db,
      apiInjected,
      commands: [{ command: "start", description: "" }],
    });
    assert.equal(badDescription.ok, false);
    assert.equal(badDescription.reason, "bad_description");

    assert.equal(calls.length, 0);
  });

  it("calls setMyCommands on the first sync and skips the API when the payload is unchanged", async () => {
    const { apiInjected, calls } = fakeApi();
    const commands = sampleCommands();
    const first = await syncCommandCatalog({ db, apiInjected, commands });
    assert.equal(first.ok, true);
    assert.equal(first.applied, true);
    assert.equal(first.skipped, false);
    assert.deepEqual(first.methods, ["setMyCommands"]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "setMyCommands");
    assert.deepEqual(calls[0].params.commands, [
      { command: "start", description: "Start the bot" },
      { command: "cmd1", description: "Command number 1" },
    ]);
    assert.equal("scope" in calls[0].params, false);
    assert.equal("language_code" in calls[0].params, false);

    const second = await syncCommandCatalog({ db, apiInjected, commands });
    assert.equal(second.ok, true);
    assert.equal(second.applied, false);
    assert.equal(second.skipped, true);
    assert.deepEqual(second.methods, []);
    assert.equal(calls.length, 1);
  });

  it("calls setMyCommands again when the payload changes", async () => {
    const { apiInjected, calls } = fakeApi();
    await syncCommandCatalog({
      db,
      apiInjected,
      commands: [{ command: "start", description: "Start the bot" }],
    });
    const updated = await syncCommandCatalog({
      db,
      apiInjected,
      commands: [{ command: "start", description: "Begin" }],
    });
    assert.equal(updated.applied, true);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].params.commands[0].description, "Begin");
  });

  it("keeps per-scope catalogs independent", async () => {
    const { apiInjected, calls } = fakeApi();
    const commands = [{ command: "help", description: "Show help" }];
    await syncCommandCatalog({ db, apiInjected, commands });
    const scoped = await syncCommandCatalog({
      db,
      apiInjected,
      commands,
      scope: { type: "all_private_chats" },
      languageCode: "es",
    });
    assert.equal(scoped.applied, true);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1].params.scope, { type: "all_private_chats" });
    assert.equal(calls[1].params.language_code, "es");

    const repeatScoped = await syncCommandCatalog({
      db,
      apiInjected,
      commands,
      scope: { type: "all_private_chats" },
      languageCode: "es",
    });
    assert.equal(repeatScoped.skipped, true);
    assert.equal(calls.length, 2);
  });

  it("does not call setMySettings, even when settings are supplied", async () => {
    const { apiInjected, calls } = fakeApi({
      setMySettings: async () => {
        throw new Error("setMySettings must not be called");
      },
    });
    const result = await syncCommandCatalog({
      db,
      apiInjected,
      commands: sampleCommands(),
      settings: {
        can_join_groups: true,
        can_read_all_group_messages: false,
        supports_inline_queries: true,
      },
      menuButton: { type: "commands" },
    });
    assert.equal(result.ok, true);
    assert.ok(result.methods.includes("setMyCommands"));
    assert.ok(result.methods.includes("setChatMenuButton"));
    assert.equal(
      calls.some((call) => call.method === "setMySettings"),
      false,
    );
    for (const call of calls) {
      assert.notEqual(call.method, "setMySettings");
    }
  });

  it("syncs the menu button once and skips a repeat with the same button", async () => {
    const { apiInjected, calls } = fakeApi();
    const commands = [{ command: "start", description: "Start the bot" }];
    const first = await syncCommandCatalog({
      db,
      apiInjected,
      commands,
      menuButton: { type: "web_app", text: "Open", web_app: { url: "https://example.test/app" } },
      menuChatId: 42,
    });
    assert.equal(first.ok, true);
    assert.deepEqual(first.methods, ["setMyCommands", "setChatMenuButton"]);
    assert.equal(calls[1].method, "setChatMenuButton");
    assert.equal(calls[1].params.chat_id, 42);
    assert.equal(calls[1].params.menu_button.type, "web_app");

    const repeat = await syncCommandCatalog({
      db,
      apiInjected,
      commands,
      menuButton: { type: "web_app", text: "Open", web_app: { url: "https://example.test/app" } },
      menuChatId: 42,
    });
    assert.equal(repeat.skipped, true);
    assert.equal(calls.length, 2);
  });

  it("does not persist a payload when setMyCommands fails", async () => {
    let attempts = 0;
    const { apiInjected, calls } = fakeApi({
      setMyCommands: async () => {
        attempts += 1;
        if (attempts === 1) {
          throw Object.assign(new Error("temporarily unavailable"), { error_code: 502 });
        }
        return true;
      },
    });
    const commands = [{ command: "start", description: "Start the bot" }];
    await assert.rejects(() => syncCommandCatalog({ db, apiInjected, commands }), /temporarily unavailable/);
    const retry = await syncCommandCatalog({ db, apiInjected, commands });
    assert.equal(retry.applied, true);
    assert.equal(calls.filter((call) => call.method === "setMyCommands").length, 2);
  });

  it("omits default scope from the Bot API params but still canonicalizes it", () => {
    const params = buildSetMyCommandsParams({
      commands: [{ command: "start", description: "Start the bot" }],
      scope: { type: "default" },
      languageCode: null,
    });
    assert.deepEqual(Object.keys(params), ["commands"]);
    const a = canonicalJson({
      commands: [{ command: "start", description: "Start the bot" }],
      scope: { type: "default" },
      language_code: null,
    });
    const b = canonicalJson({
      language_code: null,
      scope: { type: "default" },
      commands: [{ command: "start", description: "Start the bot" }],
    });
    assert.equal(a, b);
  });
});
