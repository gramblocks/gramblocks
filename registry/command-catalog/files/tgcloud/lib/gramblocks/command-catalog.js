/**
 * Idempotent Bot API command-list (and optional menu-button) sync.
 *
 * Enforces Telegram BotCommand limits: at most 100 commands, command names of
 * 1..32 lowercase ASCII letters/digits/underscores starting with a letter, and
 * descriptions of 1..256 characters. Unchanged payloads skip the API. This
 * module calls setMyCommands, and setChatMenuButton only when a menu button is
 * requested. It never calls setMySettings (Bot API 10.5; verify-first elsewhere).
 *
 * @see https://core.telegram.org/bots/api#setmycommands
 * @see https://core.telegram.org/bots/api#botcommand
 * @see https://core.telegram.org/bots/api#setchatmenubutton
 */

/**
 * @typedef {object} SdkDb
 * @property {(query: string, params?: Record<string, unknown>) => Promise<{ rowsAffected: number, lastInsertRowid: number, rows: object[] }>} run
 * @property {(query: string, params?: Record<string, unknown>) => Promise<object | null>} get
 */

/**
 * @typedef {object} BotCommandInput
 * @property {unknown} command
 * @property {unknown} description
 */

/**
 * @typedef {{ type: 'default' } | { type: 'all_private_chats' } | { type: 'all_group_chats' } | { type: 'all_chat_administrators' } | { type: 'chat', chat_id: number | string } | { type: 'chat_administrators', chat_id: number | string } | { type: 'chat_member', chat_id: number | string, user_id: number }} BotCommandScope
 */

/**
 * @typedef {{ type: 'default' } | { type: 'commands' } | { type: 'web_app', text: string, web_app: { url: string } }} MenuButton
 */

export const MAX_COMMANDS = 100;
export const MIN_COMMAND_NAME_LENGTH = 1;
export const MAX_COMMAND_NAME_LENGTH = 32;
export const MAX_DESCRIPTION_LENGTH = 256;
export const COMMAND_NAME_RE = /^[a-z][a-z0-9_]{0,31}$/;

const SCOPE_TYPES_WITHOUT_CHAT = new Set([
  "default",
  "all_private_chats",
  "all_group_chats",
  "all_chat_administrators",
]);
const SCOPE_TYPES_WITH_CHAT = new Set(["chat", "chat_administrators", "chat_member"]);

/**
 * @param {unknown} value
 * @returns {string}
 */
function asString(value) {
  return typeof value === "string" ? value : "";
}

/**
 * Telegram counts BotCommand description length in UTF-16 code units.
 * @param {string} value
 * @returns {number}
 */
export function characterLength(value) {
  return value.length;
}

/**
 * Stable JSON for payload comparison. Object keys are sorted; arrays keep order.
 * @param {unknown} value
 * @returns {string}
 */
export function canonicalJson(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const record = /** @type {Record<string, unknown>} */ (value);
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
}

/**
 * @param {unknown} command
 * @returns {{ ok: true, command: string } | { ok: false, reason: 'short_command_name' | 'invalid_command_name' }}
 */
export function validateCommandName(command) {
  if (typeof command !== "string" || command.length < MIN_COMMAND_NAME_LENGTH) {
    return { ok: false, reason: "short_command_name" };
  }
  if (command.length > MAX_COMMAND_NAME_LENGTH || !COMMAND_NAME_RE.test(command)) {
    return { ok: false, reason: "invalid_command_name" };
  }
  return { ok: true, command };
}

/**
 * @param {unknown} description
 * @returns {{ ok: true, description: string } | { ok: false, reason: 'bad_description' }}
 */
export function validateCommandDescription(description) {
  if (typeof description !== "string") {
    return { ok: false, reason: "bad_description" };
  }
  const length = characterLength(description);
  if (length < 1 || length > MAX_DESCRIPTION_LENGTH || description.trim().length === 0) {
    return { ok: false, reason: "bad_description" };
  }
  return { ok: true, description };
}

/**
 * @param {unknown} item
 * @returns {{ ok: true, command: string, description: string } | { ok: false, reason: string }}
 */
export function validateCommand(item) {
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    return { ok: false, reason: "invalid_command" };
  }
  const rec = /** @type {BotCommandInput} */ (item);
  const name = validateCommandName(rec.command);
  if (!name.ok) return name;
  const description = validateCommandDescription(rec.description);
  if (!description.ok) return description;
  return { ok: true, command: name.command, description: description.description };
}

/**
 * @param {unknown} commands
 * @returns {{ ok: true, commands: Array<{ command: string, description: string }> } | { ok: false, reason: string }}
 */
export function validateCommandList(commands) {
  if (!Array.isArray(commands)) {
    return { ok: false, reason: "invalid_commands" };
  }
  if (commands.length > MAX_COMMANDS) {
    return { ok: false, reason: "too_many_commands" };
  }
  /** @type {Array<{ command: string, description: string }>} */
  const normalized = [];
  const seen = new Set();
  for (const item of commands) {
    const checked = validateCommand(item);
    if (!checked.ok) return checked;
    if (seen.has(checked.command)) {
      return { ok: false, reason: "duplicate_command" };
    }
    seen.add(checked.command);
    normalized.push({ command: checked.command, description: checked.description });
  }
  return { ok: true, commands: normalized };
}

/**
 * @param {unknown} scope
 * @returns {{ ok: true, scope: BotCommandScope } | { ok: false, reason: 'invalid_scope' }}
 */
export function validateCommandScope(scope) {
  if (scope == null) {
    return { ok: true, scope: { type: "default" } };
  }
  if (!scope || typeof scope !== "object" || Array.isArray(scope)) {
    return { ok: false, reason: "invalid_scope" };
  }
  const rec = /** @type {{ type?: unknown, chat_id?: unknown, user_id?: unknown }} */ (scope);
  const type = rec.type;
  if (typeof type !== "string") {
    return { ok: false, reason: "invalid_scope" };
  }
  if (SCOPE_TYPES_WITHOUT_CHAT.has(type)) {
    return { ok: true, scope: { type: /** @type {'default' | 'all_private_chats' | 'all_group_chats' | 'all_chat_administrators'} */ (type) } };
  }
  if (!SCOPE_TYPES_WITH_CHAT.has(type)) {
    return { ok: false, reason: "invalid_scope" };
  }
  const chatId = rec.chat_id;
  const chatOk =
    (typeof chatId === "number" && Number.isInteger(chatId)) ||
    (typeof chatId === "string" && chatId.length > 0 && chatId.length <= 64);
  if (!chatOk) {
    return { ok: false, reason: "invalid_scope" };
  }
  if (type === "chat_member") {
    if (typeof rec.user_id !== "number" || !Number.isInteger(rec.user_id) || rec.user_id <= 0) {
      return { ok: false, reason: "invalid_scope" };
    }
    return {
      ok: true,
      scope: { type: "chat_member", chat_id: chatId, user_id: rec.user_id },
    };
  }
  return {
    ok: true,
    scope: {
      type: /** @type {'chat' | 'chat_administrators'} */ (type),
      chat_id: chatId,
    },
  };
}

/**
 * @param {unknown} languageCode
 * @returns {{ ok: true, languageCode: string | null } | { ok: false, reason: 'invalid_language_code' }}
 */
export function validateLanguageCode(languageCode) {
  if (languageCode == null || languageCode === "") {
    return { ok: true, languageCode: null };
  }
  if (typeof languageCode !== "string" || !/^[a-z]{2}(?:-[A-Z]{2})?$/.test(languageCode)) {
    return { ok: false, reason: "invalid_language_code" };
  }
  return { ok: true, languageCode };
}

/**
 * @param {unknown} menuButton
 * @returns {{ ok: true, menuButton: MenuButton } | { ok: false, reason: 'invalid_menu_button' }}
 */
export function validateMenuButton(menuButton) {
  if (!menuButton || typeof menuButton !== "object" || Array.isArray(menuButton)) {
    return { ok: false, reason: "invalid_menu_button" };
  }
  const rec = /** @type {{ type?: unknown, text?: unknown, web_app?: unknown }} */ (menuButton);
  if (rec.type === "default" || rec.type === "commands") {
    return { ok: true, menuButton: { type: rec.type } };
  }
  if (rec.type !== "web_app") {
    return { ok: false, reason: "invalid_menu_button" };
  }
  const text = rec.text;
  if (typeof text !== "string" || characterLength(text) < 1 || characterLength(text) > 64) {
    return { ok: false, reason: "invalid_menu_button" };
  }
  const webApp = rec.web_app;
  const url =
    webApp && typeof webApp === "object" && !Array.isArray(webApp)
      ? /** @type {{ url?: unknown }} */ (webApp).url
      : undefined;
  if (typeof url !== "string" || !/^https:\/\//i.test(url)) {
    return { ok: false, reason: "invalid_menu_button" };
  }
  return { ok: true, menuButton: { type: "web_app", text, web_app: { url } } };
}

/**
 * @param {BotCommandScope} scope
 * @param {string | null} languageCode
 * @returns {string}
 */
export function commandSlotKey(scope, languageCode) {
  const chatId = "chat_id" in scope ? String(scope.chat_id) : "";
  const userId = "user_id" in scope ? String(scope.user_id) : "";
  return `commands:${scope.type}:${chatId}:${userId}:${languageCode ?? ""}`;
}

/**
 * @param {number | string | null | undefined} chatId
 * @returns {string}
 */
export function menuSlotKey(chatId) {
  return `menu:${chatId == null ? "default" : String(chatId)}`;
}

/**
 * @param {object} options
 * @param {Array<{ command: string, description: string }>} options.commands
 * @param {BotCommandScope} options.scope
 * @param {string | null} options.languageCode
 * @returns {Record<string, unknown>}
 */
export function buildSetMyCommandsParams({ commands, scope, languageCode }) {
  /** @type {Record<string, unknown>} */
  const params = { commands };
  if (scope.type !== "default") {
    params.scope = scope;
  }
  if (languageCode) {
    params.language_code = languageCode;
  }
  return params;
}

/**
 * @param {SdkDb | undefined} db
 * @returns {boolean}
 */
function hasDb(db) {
  return Boolean(db && typeof db.run === "function" && typeof db.get === "function");
}

/**
 * @param {SdkDb} db
 * @param {string} slotKey
 * @param {string} payloadJson
 * @returns {Promise<boolean>}
 */
async function payloadUnchanged(db, slotKey, payloadJson) {
  const row = await db.get(
    `SELECT payload_json FROM gb_command_catalog WHERE slot_key = :key`,
    { ":key": slotKey },
  );
  return Boolean(row && String(row.payload_json) === payloadJson);
}

/**
 * @param {SdkDb} db
 * @param {string} slotKey
 * @param {string} payloadJson
 * @param {number} now
 */
async function rememberPayload(db, slotKey, payloadJson, now) {
  await db.run(
    `INSERT INTO gb_command_catalog (slot_key, payload_json, updated_at)
     VALUES (:key, :payload, :now)
     ON CONFLICT(slot_key) DO UPDATE SET
       payload_json = excluded.payload_json,
       updated_at = excluded.updated_at`,
    { ":key": slotKey, ":payload": payloadJson, ":now": now },
  );
}

/**
 * Sync bot commands (and optionally the chat menu button) through the Bot API.
 * A repeat call with the same canonical payload does not call the API.
 * Extra `settings` on the options object are ignored; setMySettings is never invoked.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {(method: string, params: object) => Promise<unknown>} options.apiInjected
 * @param {unknown} options.commands
 * @param {unknown} [options.scope]
 * @param {unknown} [options.languageCode]
 * @param {unknown} [options.menuButton]
 * @param {unknown} [options.menuChatId]
 * @param {unknown} [options.settings] Ignored. setMySettings is not called.
 * @param {number} [options.now]
 * @returns {Promise<{ ok: true, applied: boolean, skipped: boolean, methods: string[] } | { ok: false, reason: string }>}
 */
export async function syncCommandCatalog(options) {
  const {
    db,
    apiInjected,
    commands,
    scope,
    languageCode,
    menuButton,
    menuChatId,
    now = Date.now(),
    settings: _ignoredSettings,
  } = options || {};

  void _ignoredSettings;

  if (!hasDb(db)) {
    return { ok: false, reason: "missing_db" };
  }
  if (typeof apiInjected !== "function") {
    return { ok: false, reason: "missing_api" };
  }

  const commandList = validateCommandList(commands);
  if (!commandList.ok) return commandList;

  const scoped = validateCommandScope(scope);
  if (!scoped.ok) return scoped;

  const lang = validateLanguageCode(languageCode);
  if (!lang.ok) return lang;

  /** @type {MenuButton | null} */
  let menu = null;
  if (menuButton != null) {
    const checkedMenu = validateMenuButton(menuButton);
    if (!checkedMenu.ok) return checkedMenu;
    menu = checkedMenu.menuButton;
    if (
      menuChatId != null &&
      !(
        (typeof menuChatId === "number" && Number.isInteger(menuChatId)) ||
        (typeof menuChatId === "string" && asString(menuChatId).length > 0)
      )
    ) {
      return { ok: false, reason: "invalid_menu_chat_id" };
    }
  }

  const commandPayload = canonicalJson({
    commands: commandList.commands,
    scope: scoped.scope,
    language_code: lang.languageCode,
  });
  const commandKey = commandSlotKey(scoped.scope, lang.languageCode);
  const skipCommands = await payloadUnchanged(db, commandKey, commandPayload);

  let skipMenu = true;
  /** @type {string | null} */
  let menuPayload = null;
  /** @type {string | null} */
  let menuKey = null;
  if (menu) {
    menuPayload = canonicalJson({
      menu_button: menu,
      chat_id: menuChatId ?? null,
    });
    menuKey = menuSlotKey(menuChatId);
    skipMenu = await payloadUnchanged(db, menuKey, menuPayload);
  }

  /** @type {string[]} */
  const methods = [];

  if (!skipCommands) {
    const params = buildSetMyCommandsParams({
      commands: commandList.commands,
      scope: scoped.scope,
      languageCode: lang.languageCode,
    });
    await apiInjected("setMyCommands", params);
    methods.push("setMyCommands");
    await rememberPayload(db, commandKey, commandPayload, now);
  }

  if (menu && menuKey && menuPayload && !skipMenu) {
    /** @type {Record<string, unknown>} */
    const params = { menu_button: menu };
    if (menuChatId != null) params.chat_id = menuChatId;
    await apiInjected("setChatMenuButton", params);
    methods.push("setChatMenuButton");
    await rememberPayload(db, menuKey, menuPayload, now);
  }

  const applied = methods.length > 0;
  return { ok: true, applied, skipped: !applied, methods };
}
