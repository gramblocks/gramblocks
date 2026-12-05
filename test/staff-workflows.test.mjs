/**
 * SQLite + fake Bot API coverage for support-desk and mod-report production stores.
 */
import assert from "node:assert/strict";
import { register } from "node:module";
import { mkdtempSync, readdirSync, copyFileSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { describe, it, before, beforeEach } from "node:test";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createSdkStyleDb } from "./helpers/data-sqlite.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const REGISTRY = join(root, "registry");
register("./helpers/sdk-alias-loader.mjs", pathToFileURL(join(root, "test/")));

const BLOCK_IDS = [
  "callback-router",
  "html-format",
  "admin-acl",
  "mod-report",
  "support-desk",
];

function assembleInstallLayout() {
  const dir = mkdtempSync(join(tmpdir(), "gb-staff-workflows-"));
  const lib = join(dir, "tgcloud", "lib", "gramblocks");
  mkdirSync(lib, { recursive: true });
  for (const id of BLOCK_IDS) {
    const filesRoot = join(REGISTRY, id, "files", "tgcloud", "lib", "gramblocks");
    if (!existsSync(filesRoot)) continue;
    for (const name of readdirSync(filesRoot)) {
      if (!name.endsWith(".js") || name.endsWith("-schema.js")) continue;
      const target = join(lib, name);
      if (!existsSync(target)) {
        copyFileSync(join(filesRoot, name), target);
      }
    }
  }
  return lib;
}

/** @type {string} */
let assembledLib;
/** @type {typeof import("../registry/support-desk/files/tgcloud/lib/gramblocks/support-desk.js")} */
let supportDesk;
/** @type {typeof import("../registry/mod-report/files/tgcloud/lib/gramblocks/mod-report.js")} */
let modReport;
/** @type {any} */
let supportSchema;
/** @type {any} */
let modSchema;

before(async () => {
  assembledLib = assembleInstallLayout();
  const load = async (name) => import(pathToFileURL(join(assembledLib, name)).href);
  supportDesk = await load("support-desk.js");
  modReport = await load("mod-report.js");
  supportSchema = await import(
    pathToFileURL(
      join(REGISTRY, "support-desk/files/tgcloud/lib/gramblocks/support-desk-schema.js"),
    ).href
  );
  modSchema = await import(
    pathToFileURL(
      join(REGISTRY, "mod-report/files/tgcloud/lib/gramblocks/mod-report-schema.js"),
    ).href
  );
});

/**
 * @param {Record<string, Function>} impl
 */
function fakeApi(impl = {}) {
  /** @type {object[]} */
  const calls = [];
  const apiInjected = async (method, params) => {
    calls.push({ method, params });
    if (typeof impl[method] === "function") {
      return impl[method](params);
    }
    throw Object.assign(new Error(`Unexpected API call: ${method}`), {
      error_code: 400,
      description: `Unexpected API call: ${method}`,
    });
  };
  return { apiInjected, calls };
}

/** @type {ReturnType<typeof createSdkStyleDb>} */
let db;

beforeEach(() => {
  db = createSdkStyleDb();
  db.exec(supportSchema.SUPPORT_DESK_DDL);
  db.exec(modSchema.MOD_REPORT_DDL);
});

describe("support-desk sqlite store", () => {
  it("scopes open tickets by staff chat and reuses routable topics", async () => {
    const store = supportDesk.createSqliteSupportStore(db);
    let threadSeq = 100;
    const { apiInjected, calls } = fakeApi({
      createForumTopic: async ({ name }) => ({
        message_thread_id: ++threadSeq,
        name,
        icon_color: 0,
      }),
      sendMessage: async () => ({ message_id: 1 }),
    });

    const user = { id: 44, is_bot: false, first_name: "Pat", username: "pat" };
    const opened = await supportDesk.openSupportTicket({
      apiInjected,
      store,
      staffChatId: -700,
      user,
      firstMessage: "help <x>",
    });
    assert.equal(opened.ok, true);
    assert.equal(opened.created, true);
    assert.ok(opened.ticket.messageThreadId > 0);
    assert.ok(calls.some((c) => c.method === "createForumTopic"));

    const otherChat = await supportDesk.openSupportTicket({
      apiInjected,
      store,
      staffChatId: -701,
      user,
      firstMessage: "other desk",
    });
    assert.equal(otherChat.ok, true);
    assert.equal(otherChat.created, true);
    assert.notEqual(otherChat.ticket.id, opened.ticket.id);

    const reused = await supportDesk.openSupportTicket({
      apiInjected,
      store,
      staffChatId: -700,
      user,
      firstMessage: "follow up",
    });
    assert.equal(reused.ok, true);
    assert.equal(reused.created, false);
    assert.equal(reused.ticket.id, opened.ticket.id);
    assert.equal(
      calls.filter((c) => c.method === "createForumTopic").length,
      2,
      "only one topic per staff chat",
    );
  });

  it("single-statement claim prevents duplicate topics under concurrency", async () => {
    const store = supportDesk.createSqliteSupportStore(db);
    let threadSeq = 200;
    let creates = 0;
    const { apiInjected } = fakeApi({
      createForumTopic: async ({ name }) => {
        creates += 1;
        // Yield so concurrent openSupportTicket calls interleave after claim.
        await Promise.resolve();
        return { message_thread_id: ++threadSeq, name, icon_color: 0 };
      },
      sendMessage: async () => ({ message_id: 1 }),
      deleteForumTopic: async () => true,
    });

    const user = { id: 9, is_bot: false, first_name: "Race" };
    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        supportDesk.openSupportTicket({
          apiInjected,
          store,
          staffChatId: -50,
          user,
          firstMessage: "race",
        }),
      ),
    );

    const open = await store.getOpenByUser(9, -50);
    assert.ok(open && open.messageThreadId > 0);
    const createdOk = results.filter((r) => r.ok && r.created);
    assert.equal(createdOk.length, 1);
    assert.ok(
      creates <= 1 || results.some((r) => r.reason === "topic_claim_incomplete" || r.ok),
      "at most one winning create path; losers must not leave parallel opens",
    );
    const routableIds = new Set(
      (await db.all(`SELECT message_thread_id AS t FROM gb_support_tickets WHERE status = 'open'`)).map(
        (r) => r.t,
      ),
    );
    assert.equal(routableIds.size, 1);
  });

  it("does not auto-retry createForumTopic after a failed claim side effect", async () => {
    const store = supportDesk.createSqliteSupportStore(db);
    let attempts = 0;
    const { apiInjected } = fakeApi({
      createForumTopic: async () => {
        attempts += 1;
        throw Object.assign(new Error("fail"), {
          error_code: 400,
          description: "Bad Request: chat is not a forum",
        });
      },
    });

    const user = { id: 3, is_bot: false, first_name: "A" };
    const first = await supportDesk.openSupportTicket({
      apiInjected,
      store,
      staffChatId: -1,
      user,
    });
    assert.equal(first.ok, false);
    assert.match(first.reason, /forum/i);
    assert.equal(attempts, 1);
    assert.equal(await store.getOpenByUser(3, -1), null);

    const second = await supportDesk.openSupportTicket({
      apiInjected,
      store,
      staffChatId: -1,
      user,
    });
    assert.equal(second.ok, false);
    assert.equal(attempts, 2, "explicit new open may try again only after claim release");
  });

  it("surfaces intro_failed without creating a second topic on replay", async () => {
    const store = supportDesk.createSqliteSupportStore(db);
    let threadSeq = 300;
    let intros = 0;
    const { apiInjected } = fakeApi({
      createForumTopic: async ({ name }) => ({
        message_thread_id: ++threadSeq,
        name,
        icon_color: 0,
      }),
      sendMessage: async () => {
        intros += 1;
        if (intros === 1) {
          throw Object.assign(new Error("fail"), {
            description: "Forbidden: bot was blocked by the user",
          });
        }
        return { message_id: 2 };
      },
    });

    const user = { id: 12, is_bot: false, first_name: "Bo" };
    const failed = await supportDesk.openSupportTicket({
      apiInjected,
      store,
      staffChatId: -80,
      user,
      firstMessage: "hi",
    });
    assert.equal(failed.ok, false);
    assert.equal(failed.reason, "Forbidden: bot was blocked by the user");
    assert.equal(failed.created, true);
    assert.ok(failed.ticket?.messageThreadId > 0);

    const replay = await supportDesk.openSupportTicket({
      apiInjected,
      store,
      staffChatId: -80,
      user,
      firstMessage: "hi again",
    });
    assert.equal(replay.created, false);
    assert.equal(
      (await db.all(`SELECT id FROM gb_support_tickets`)).length,
      1,
    );

    const recovered = await supportDesk.sendSupportTicketIntro({
      apiInjected,
      ticket: failed.ticket,
      user,
      firstMessage: "hi",
    });
    assert.equal(recovered.ok, true);
  });

  it("gates staff relay and close on admin rights in the staff chat", async () => {
    const store = supportDesk.createSqliteSupportStore(db);
    let threadSeq = 400;
    const { apiInjected } = fakeApi({
      createForumTopic: async ({ name }) => ({
        message_thread_id: ++threadSeq,
        name,
        icon_color: 0,
      }),
      sendMessage: async () => ({ message_id: 1 }),
      getChatMember: async ({ user_id }) => {
        if (user_id === 1) {
          return { status: "creator", user: { id: 1, is_bot: false, first_name: "Owner" } };
        }
        return { status: "member", user: { id: user_id, is_bot: false, first_name: "U" } };
      },
      closeForumTopic: async () => true,
    });

    const opened = await supportDesk.openSupportTicket({
      apiInjected,
      store,
      staffChatId: -700,
      user: { id: 44, is_bot: false, first_name: "Pat" },
      firstMessage: "need help",
    });
    assert.equal(opened.ok, true);

    const denied = await supportDesk.relayStaffToUser({
      apiInjected,
      store,
      message: {
        message_id: 3,
        message_thread_id: opened.ticket.messageThreadId,
        chat: { id: -700, type: "supergroup", is_forum: true },
        from: { id: 99, is_bot: false, first_name: "Random" },
        text: "nope",
        date: 1,
      },
    });
    assert.equal(denied.ok, false);
    assert.equal(denied.reason, "not_admin");

    const wrongChat = await store.getOpenByUser(44, -999);
    assert.equal(wrongChat, null);

    const closed = await supportDesk.closeSupportTicket({
      apiInjected,
      store,
      ticketId: opened.ticket.id,
      actorId: 1,
      allowCloseTopic: true,
      actorValidated: true,
    });
    assert.equal(closed.ok, true);
    assert.equal(closed.topicClosed, true);
  });
});

describe("mod-report sqlite store", () => {
  it("dedupes staff notify on stable eventId replay", async () => {
    const store = modReport.createSqliteReportStore(db);
    const { apiInjected, calls } = fakeApi({
      sendMessage: async () => ({ message_id: 100 }),
    });

    const message = {
      message_id: 20,
      chat: { id: -200, type: "supergroup" },
      from: { id: 11, is_bot: false, first_name: "Reporter" },
      text: "/report spam",
      date: 1,
      reply_to_message: {
        message_id: 19,
        from: { id: 12, is_bot: false, first_name: "Suspect" },
        date: 1,
        chat: { id: -200, type: "supergroup" },
        text: "spam link",
      },
    };

    const draft = modReport.draftReportFromMessage({
      message,
      reason: "spam link",
      eventId: "update:55",
    });
    assert.equal(draft.ok, true);
    assert.equal(draft.draft.eventId, "update:55");

    const first = await modReport.submitReport({
      apiInjected,
      store,
      draft: draft.draft,
      staffChatId: -900,
    });
    assert.equal(first.ok, true);
    assert.equal(first.created, true);
    assert.equal(first.report.notified, true);
    assert.equal(calls.filter((c) => c.method === "sendMessage").length, 1);

    const replay = await modReport.submitReport({
      apiInjected,
      store,
      draft: draft.draft,
      staffChatId: -900,
    });
    assert.equal(replay.ok, true);
    assert.equal(replay.replayed, true);
    assert.equal(replay.report.id, first.report.id);
    assert.equal(calls.filter((c) => c.method === "sendMessage").length, 1);
  });

  it("does not auto-retry notify_incomplete; recovery is explicit", async () => {
    const store = modReport.createSqliteReportStore(db);
    let sends = 0;
    const { apiInjected } = fakeApi({
      sendMessage: async () => {
        sends += 1;
        if (sends === 1) {
          throw Object.assign(new Error("fail"), { description: "timeout?" });
        }
        return { message_id: 101 };
      },
    });

    const draft = {
      chatId: -200,
      reporterId: 11,
      reason: "abuse",
      eventId: "update:77",
    };

    const failed = await modReport.submitReport({
      apiInjected,
      store,
      draft,
      staffChatId: -900,
    });
    assert.equal(failed.ok, false);
    assert.equal(failed.reason, "timeout?");
    assert.equal(failed.report.notified, false);
    assert.equal(sends, 1);

    const blocked = await modReport.submitReport({
      apiInjected,
      store,
      draft,
      staffChatId: -900,
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.reason, "notify_incomplete");
    assert.equal(sends, 1, "submitReport must not resend on incomplete notify");

    const recovered = await modReport.notifyReportStaff({
      apiInjected,
      store,
      reportId: failed.report.id,
    });
    assert.equal(recovered.ok, true);
    assert.equal(recovered.report.notified, true);
    assert.equal(sends, 2);
  });

  it("gates close on actor rights, origin chat, and staff chat", async () => {
    const store = modReport.createSqliteReportStore(db);
    const { apiInjected } = fakeApi({
      sendMessage: async () => ({ message_id: 100 }),
      getChatMember: async ({ user_id }) => {
        if (user_id === 99) {
          return {
            status: "administrator",
            user: { id: 99, is_bot: false, first_name: "Staff" },
            can_restrict_members: true,
          };
        }
        return {
          status: "member",
          user: { id: user_id, is_bot: false, first_name: "X" },
        };
      },
    });

    const submitted = await modReport.submitReport({
      apiInjected,
      store,
      draft: {
        chatId: -200,
        reporterId: 11,
        reason: "spam",
        eventId: "msg:-200:20",
      },
      staffChatId: -900,
    });
    assert.equal(submitted.ok, true);

    const closePayload = `c|${submitted.report.id}`;
    const denied = await modReport.handleReportStaffAction({
      apiInjected,
      store,
      query: {
        id: "cq",
        from: { id: 11, is_bot: false, first_name: "Reporter" },
        data: `gb:rpt:${closePayload}`,
        message: { chat: { id: -900 } },
      },
      payload: closePayload,
      originChatId: -200,
      staffChatId: -900,
    });
    assert.equal(denied.ok, false);

    const wrongStaffChat = await modReport.handleReportStaffAction({
      apiInjected,
      store,
      query: {
        id: "cq2",
        from: { id: 99, is_bot: false, first_name: "Staff" },
        data: `gb:rpt:${closePayload}`,
        message: { chat: { id: -901 } },
      },
      payload: closePayload,
      originChatId: -200,
      staffChatId: -900,
    });
    assert.equal(wrongStaffChat.ok, false);
    assert.equal(wrongStaffChat.reason, "staff_chat_mismatch");

    const closed = await modReport.handleReportStaffAction({
      apiInjected,
      store,
      query: {
        id: "cq3",
        from: { id: 99, is_bot: false, first_name: "Staff" },
        data: `gb:rpt:${closePayload}`,
        message: { chat: { id: -900 } },
      },
      payload: closePayload,
      originChatId: -200,
      staffChatId: -900,
    });
    assert.equal(closed.ok, true);
    assert.equal(closed.report.status, "closed");
  });
});

describe("schema fragments", () => {
  it("export gb_ tables with unique event/open keys", () => {
    assert.equal(supportSchema.gbSupportTickets.__table, "gb_support_tickets");
    assert.equal(supportSchema.gbSupportTickets.openKey.isUnique, true);
    assert.equal(modSchema.gbModReports.__table, "gb_mod_reports");
    assert.equal(modSchema.gbModReports.eventId.isUnique, true);
  });
});
