import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createSdkStyleDb, installBlockSchemas } from "./helpers/data-sqlite.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const BLOCK_DIR = join(ROOT, "registry", "chat-membership-lifecycle");
const LIB_DIR = join(BLOCK_DIR, "files", "tgcloud", "lib", "gramblocks");

register("./helpers/sdk-alias-loader.mjs", pathToFileURL(join(ROOT, "test/")));

/** @type {string} */
let tempInstallRoot;
/** @type {typeof import("../registry/chat-membership-lifecycle/files/tgcloud/lib/gramblocks/chat-membership-lifecycle.js")} */
let lifecycle;

before(async () => {
  tempInstallRoot = mkdtempSync(join(tmpdir(), "gb-chat-membership-"));
  const installedLib = join(tempInstallRoot, "tgcloud", "lib", "gramblocks");
  mkdirSync(installedLib, { recursive: true });
  copyFileSync(
    join(LIB_DIR, "chat-membership-lifecycle.js"),
    join(installedLib, "chat-membership-lifecycle.js"),
  );
  lifecycle = await import(
    pathToFileURL(join(installedLib, "chat-membership-lifecycle.js")).href
  );
});

after(() => {
  if (tempInstallRoot) {
    rmSync(tempInstallRoot, { recursive: true, force: true });
  }
});

/**
 * @param {object} [overrides]
 */
function makeMyChatMember({
  chatId = 1001,
  chatType = "private",
  chatTitle,
  fromId = 1001,
  botId = 999000,
  date = 1_700_000_100,
  oldStatus = "member",
  newStatus = "kicked",
  oldExtra = {},
  newExtra = {},
  extra = {},
} = {}) {
  return {
    chat: {
      id: chatId,
      type: chatType,
      ...(chatTitle !== undefined ? { title: chatTitle } : {}),
    },
    from: { id: fromId, is_bot: false, first_name: "Ada" },
    date,
    old_chat_member: {
      user: { id: botId, is_bot: true, first_name: "Bot" },
      status: oldStatus,
      ...oldExtra,
    },
    new_chat_member: {
      user: { id: botId, is_bot: true, first_name: "Bot" },
      status: newStatus,
      ...newExtra,
    },
    ...extra,
  };
}

describe("chat-membership-lifecycle manifest and schema", () => {
  it("has a valid Phase 1 manifest with no dependencies", () => {
    const manifest = JSON.parse(readFileSync(join(BLOCK_DIR, "block.json"), "utf8"));
    assert.equal(manifest.id, "chat-membership-lifecycle");
    assert.equal(manifest.category, "bot");
    assert.deepEqual(manifest.dependencies, []);
    assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
    assert.ok(Array.isArray(manifest.integration) && manifest.integration.length >= 1);
    assert.ok(Array.isArray(manifest.sources) && manifest.sources.length >= 1);
    assert.ok(Array.isArray(manifest.verification) && manifest.verification.length >= 1);
    assert.ok(!manifest.verification.includes("live"));
  });

  it("loads schema fragment via sdk/db without foreign keys", async () => {
    const schemaMod = await import(
      pathToFileURL(join(LIB_DIR, "chat-membership-lifecycle-schema.js")).href
    );
    assert.ok(schemaMod.gbChatMemberships);
    assert.equal(schemaMod.gbChatMemberships.__table, "gb_chat_memberships");
    assert.equal(schemaMod.gbChatMemberships.__columns.chatId.name, "chat_id");
    assert.equal(schemaMod.gbChatMemberships.__columns.status.name, "status");
    assert.equal(schemaMod.gbChatMemberships.__columns.isBlocked.name, "is_blocked");
  });
});

describe("chat-membership-lifecycle behavior", () => {
  /** @type {ReturnType<typeof createSdkStyleDb>} */
  let db;

  beforeEach(async () => {
    db = createSdkStyleDb();
    await installBlockSchemas(db, "chat-membership-lifecycle");
  });

  it("stores private kicked as blocked and marks chat unreachable", async () => {
    const res = await lifecycle.recordMyChatMember({
      db,
      update: {
        update_id: 101,
        my_chat_member: makeMyChatMember({
          chatId: 4242,
          chatType: "private",
          fromId: 4242,
          date: 1_700_000_200,
          oldStatus: "member",
          newStatus: "kicked",
        }),
      },
      now: 5000,
    });

    assert.equal(res.applied, true);
    assert.equal(res.stale, false);
    assert.equal(res.duplicate, false);
    assert.equal(res.membership?.status, "blocked");
    assert.equal(res.membership?.rawStatus, "kicked");
    assert.equal(res.membership?.oldStatus, "member");
    assert.equal(res.membership?.isBlocked, true);
    assert.equal(res.membership?.isMember, false);
    assert.equal(res.membership?.canSendMessages, false);

    const rawRow = await db.get(
      "SELECT status, raw_status, is_blocked, is_member, can_send_messages FROM gb_chat_memberships WHERE chat_id = :id",
      { ":id": 4242 },
    );
    assert.deepEqual(rawRow, {
      status: "blocked",
      raw_status: "kicked",
      is_blocked: 1,
      is_member: 0,
      can_send_messages: 0,
    });

    const reach = await lifecycle.isChatReachable({ db, chatId: 4242 });
    assert.equal(reach.known, true);
    assert.equal(reach.reachable, false);
    assert.equal(reach.blocked, true);
    assert.equal(reach.status, "blocked");
  });

  it("keeps group, supergroup, and channel kicked as kicked (not blocked)", async () => {
    for (const [chatId, chatType] of [
      [-1001, "group"],
      [-10010002, "supergroup"],
      [-10010003, "channel"],
    ]) {
      const res = await lifecycle.recordMyChatMember({
        db,
        updateId: 10,
        myChatMember: makeMyChatMember({
          chatId,
          chatType,
          chatTitle: `Test ${chatType}`,
          fromId: 77,
          date: 1_700_000_200,
          oldStatus: "administrator",
          newStatus: "kicked",
        }),
        now: 1000,
      });

      assert.equal(res.applied, true);
      assert.equal(res.membership?.status, "kicked");
      assert.equal(res.membership?.rawStatus, "kicked");
      assert.equal(res.membership?.isBlocked, false);
      assert.equal(res.membership?.isMember, false);

      const reach = await lifecycle.isChatReachable({ db, chatId });
      assert.equal(reach.known, true);
      assert.equal(reach.reachable, false);
      assert.equal(reach.blocked, false);
      assert.equal(reach.status, "kicked");
    }
  });

  it("transitions private blocked back to member on a newer unblock update", async () => {
    await lifecycle.recordMyChatMember({
      db,
      updateId: 10,
      myChatMember: makeMyChatMember({
        chatId: 500,
        chatType: "private",
        date: 1000,
        oldStatus: "member",
        newStatus: "kicked",
      }),
      now: 10_000,
    });

    const unblocked = await lifecycle.recordMyChatMember({
      db,
      updateId: 11,
      myChatMember: makeMyChatMember({
        chatId: 500,
        chatType: "private",
        date: 1005,
        oldStatus: "kicked",
        newStatus: "member",
      }),
      now: 15_000,
    });

    assert.equal(unblocked.applied, true);
    assert.equal(unblocked.membership?.status, "member");
    assert.equal(unblocked.membership?.rawStatus, "member");
    assert.equal(unblocked.membership?.isBlocked, false);
    assert.equal(unblocked.membership?.isMember, true);
    assert.equal(unblocked.membership?.createdAt, 10_000);
    assert.equal(unblocked.membership?.updatedAt, 15_000);

    const reach = await lifecycle.isChatReachable({ db, chatId: 500 });
    assert.equal(reach.reachable, true);
    assert.equal(reach.blocked, false);
  });

  it("does not overwrite a newer status with an older my_chat_member update", async () => {
    // Newer update arrives first: user blocked the bot at t=2000 (update_id=20)
    const newer = await lifecycle.recordMyChatMember({
      db,
      update: {
        update_id: 20,
        my_chat_member: makeMyChatMember({
          chatId: 888,
          chatType: "private",
          date: 2000,
          oldStatus: "member",
          newStatus: "kicked",
        }),
      },
      now: 20_000,
    });
    assert.equal(newer.applied, true);
    assert.equal(newer.membership?.status, "blocked");

    // Older update arrives out of order: bot became member at t=1000 (update_id=10)
    const older = await lifecycle.recordMyChatMember({
      db,
      update: {
        update_id: 10,
        my_chat_member: makeMyChatMember({
          chatId: 888,
          chatType: "private",
          date: 1000,
          oldStatus: "left",
          newStatus: "member",
        }),
      },
      now: 21_000,
    });
    assert.equal(older.applied, false);
    assert.equal(older.stale, true);
    assert.equal(older.duplicate, false);
    assert.equal(older.reason, "stale_update");
    assert.equal(older.membership?.status, "blocked");
    assert.equal(older.membership?.eventDate, 2000);
    assert.equal(older.membership?.lastUpdateId, 20);
    assert.equal(older.membership?.updatedAt, 20_000);

    // Also verify reverse direction: newer member is not overwritten by older kicked/blocked
    const newerUnblock = await lifecycle.recordMyChatMember({
      db,
      update: {
        update_id: 30,
        my_chat_member: makeMyChatMember({
          chatId: 888,
          chatType: "private",
          date: 3000,
          oldStatus: "kicked",
          newStatus: "member",
        }),
      },
      now: 30_000,
    });
    assert.equal(newerUnblock.applied, true);
    assert.equal(newerUnblock.membership?.status, "member");

    const olderBlock = await lifecycle.recordMyChatMember({
      db,
      update: {
        update_id: 25,
        my_chat_member: makeMyChatMember({
          chatId: 888,
          chatType: "private",
          date: 2500,
          oldStatus: "member",
          newStatus: "kicked",
        }),
      },
      now: 31_000,
    });
    assert.equal(olderBlock.applied, false);
    assert.equal(olderBlock.stale, true);
    assert.equal(olderBlock.membership?.status, "member");
    assert.equal(olderBlock.membership?.isBlocked, false);
  });

  it("orders same-second transitions by update_id and ignores exact replays", async () => {
    const first = await lifecycle.recordMyChatMember({
      db,
      updateId: 10,
      myChatMember: makeMyChatMember({
        chatId: 901,
        chatType: "private",
        date: 1000,
        oldStatus: "left",
        newStatus: "member",
      }),
      now: 100,
    });
    assert.equal(first.applied, true);

    // Same second, higher update_id -> applies
    const second = await lifecycle.recordMyChatMember({
      db,
      updateId: 11,
      myChatMember: makeMyChatMember({
        chatId: 901,
        chatType: "private",
        date: 1000,
        oldStatus: "member",
        newStatus: "kicked",
      }),
      now: 200,
    });
    assert.equal(second.applied, true);
    assert.equal(second.membership?.status, "blocked");

    // Exact replay of update_id=11 -> duplicate, not overwritten
    const replay = await lifecycle.recordMyChatMember({
      db,
      updateId: 11,
      myChatMember: makeMyChatMember({
        chatId: 901,
        chatType: "private",
        date: 1000,
        oldStatus: "member",
        newStatus: "kicked",
      }),
      now: 300,
    });
    assert.equal(replay.applied, false);
    assert.equal(replay.duplicate, true);
    assert.equal(replay.stale, false);
    assert.equal(replay.reason, "duplicate_update");
    assert.equal(replay.membership?.updatedAt, 200);

    // Earlier update_id=9 in the same second -> stale
    const older = await lifecycle.recordMyChatMember({
      db,
      updateId: 9,
      myChatMember: makeMyChatMember({
        chatId: 901,
        chatType: "private",
        date: 1000,
        oldStatus: "left",
        newStatus: "member",
      }),
      now: 400,
    });
    assert.equal(older.applied, false);
    assert.equal(older.stale, true);
    assert.equal(older.membership?.status, "blocked");
  });

  it("accepts a restarted update sequence after a week and still rejects old deliveries", async () => {
    const chatId = 901;
    const first = makeMyChatMember({ chatId, date: 1000, newStatus: "kicked" });
    const afterWeek = makeMyChatMember({ chatId, date: 1000 + 7 * 24 * 60 * 60, newStatus: "member" });
    await lifecycle.recordMyChatMember({ db, myChatMember: first, updateId: 1000 });
    const reset = await lifecycle.recordMyChatMember({ db, myChatMember: afterWeek, updateId: 42 });
    assert.equal(reset.applied, true);
    assert.equal(reset.membership?.lastUpdateId, 42);
    assert.equal(reset.membership?.status, "member");
    const stale = await lifecycle.recordMyChatMember({ db, myChatMember: first, updateId: 1000 });
    assert.equal(stale.stale, true);
    assert.equal(stale.membership?.status, "member");
  });

  it("enforces monotonic date ordering when update_id is absent or mixed", async () => {
    // Unsequenced newer update stored first
    const newer = await lifecycle.recordMyChatMember({
      db,
      myChatMember: makeMyChatMember({
        chatId: 902,
        chatType: "private",
        date: 2000,
        newStatus: "kicked",
      }),
      now: 1000,
    });
    assert.equal(newer.applied, true);
    assert.equal(newer.membership?.status, "blocked");
    assert.equal(newer.membership?.lastUpdateId, null);

    // Unsequenced older date -> rejected
    const older = await lifecycle.recordMyChatMember({
      db,
      myChatMember: makeMyChatMember({
        chatId: 902,
        chatType: "private",
        date: 1500,
        newStatus: "member",
      }),
      now: 2000,
    });
    assert.equal(older.applied, false);
    assert.equal(older.stale, true);
    assert.equal(older.membership?.status, "blocked");

    // Sequenced update with an OLDER date (even with update_id=5) must NOT overwrite
    const mixedOlder = await lifecycle.recordMyChatMember({
      db,
      updateId: 5,
      myChatMember: makeMyChatMember({
        chatId: 902,
        chatType: "private",
        date: 1800,
        newStatus: "member",
      }),
      now: 2500,
    });
    assert.equal(mixedOlder.applied, false);
    assert.equal(mixedOlder.stale, true);
    assert.equal(mixedOlder.membership?.status, "blocked");

    // Unsequenced same date -> rejected as duplicate
    const sameDate = await lifecycle.recordMyChatMember({
      db,
      myChatMember: makeMyChatMember({
        chatId: 902,
        chatType: "private",
        date: 2000,
        newStatus: "member",
      }),
      now: 3000,
    });
    assert.equal(sameDate.applied, false);
    assert.equal(sameDate.duplicate, true);
    assert.equal(sameDate.membership?.status, "blocked");

    // Newer sequenced date -> applies
    const newerSeq = await lifecycle.recordMyChatMember({
      db,
      updateId: 50,
      myChatMember: makeMyChatMember({
        chatId: 902,
        chatType: "private",
        date: 2100,
        newStatus: "member",
      }),
      now: 4000,
    });
    assert.equal(newerSeq.applied, true);
    assert.equal(newerSeq.membership?.status, "member");
    assert.equal(newerSeq.membership?.lastUpdateId, 50);

    // Unsequenced update at same second as sequenced row -> must not overwrite
    const sameSecondUnseq = await lifecycle.recordMyChatMember({
      db,
      myChatMember: makeMyChatMember({
        chatId: 902,
        chatType: "private",
        date: 2100,
        newStatus: "kicked",
      }),
      now: 4500,
    });
    assert.equal(sameSecondUnseq.applied, false);
    assert.equal(sameSecondUnseq.stale, true);
    assert.equal(sameSecondUnseq.membership?.status, "member");
  });

  it("keeps the newer status under concurrent out-of-order writes", async () => {
    const newerUpdate = {
      update_id: 200,
      my_chat_member: makeMyChatMember({
        chatId: 7777,
        chatType: "private",
        date: 5000,
        oldStatus: "member",
        newStatus: "kicked",
      }),
    };
    const olderUpdate = {
      update_id: 199,
      my_chat_member: makeMyChatMember({
        chatId: 7777,
        chatType: "private",
        date: 4999,
        oldStatus: "left",
        newStatus: "member",
      }),
    };

    const [r1, r2] = await Promise.all([
      lifecycle.recordMyChatMember({ db, update: newerUpdate, now: 10 }),
      lifecycle.recordMyChatMember({ db, update: olderUpdate, now: 11 }),
    ]);

    assert.equal(r1.applied, true);
    assert.equal(r2.applied, false);
    assert.equal(r2.stale, true);

    const stored = await lifecycle.getChatMembership({ db, chatId: 7777 });
    assert.equal(stored?.status, "blocked");
    assert.equal(stored?.lastUpdateId, 200);
  });

  it("handles restricted group members and channel post permissions accurately", async () => {
    // Restricted in group but still present and cannot send messages
    const restrictedMuted = await lifecycle.recordMyChatMember({
      db,
      updateId: 1,
      myChatMember: makeMyChatMember({
        chatId: -2001,
        chatType: "supergroup",
        date: 1000,
        oldStatus: "member",
        newStatus: "restricted",
        newExtra: { is_member: true, can_send_messages: false },
      }),
    });
    assert.equal(restrictedMuted.membership?.isMember, true);
    assert.equal(restrictedMuted.membership?.canSendMessages, false);
    assert.equal((await lifecycle.isChatReachable({ db, chatId: -2001 })).reachable, false);

    // Restricted in group and left the chat
    const restrictedLeft = await lifecycle.recordMyChatMember({
      db,
      updateId: 2,
      myChatMember: makeMyChatMember({
        chatId: -2001,
        chatType: "supergroup",
        date: 1001,
        oldStatus: "restricted",
        newStatus: "restricted",
        newExtra: { is_member: false, can_send_messages: false },
      }),
    });
    assert.equal(restrictedLeft.membership?.isMember, false);
    assert.equal((await lifecycle.isChatReachable({ db, chatId: -2001 })).reachable, false);

    // Channel admin without can_post_messages cannot post
    const chanAdmin = await lifecycle.recordMyChatMember({
      db,
      updateId: 3,
      myChatMember: makeMyChatMember({
        chatId: -1003001,
        chatType: "channel",
        date: 1002,
        oldStatus: "left",
        newStatus: "administrator",
        newExtra: { can_post_messages: false },
      }),
    });
    assert.equal(chanAdmin.membership?.isMember, true);
    assert.equal(chanAdmin.membership?.canSendMessages, false);
    assert.equal((await lifecycle.isChatReachable({ db, chatId: -1003001 })).reachable, false);

    // Channel admin granted can_post_messages
    const chanAdminPost = await lifecycle.recordMyChatMember({
      db,
      updateId: 4,
      myChatMember: makeMyChatMember({
        chatId: -1003001,
        chatType: "channel",
        date: 1003,
        oldStatus: "administrator",
        newStatus: "administrator",
        newExtra: { can_post_messages: true },
      }),
    });
    assert.equal(chanAdminPost.membership?.canSendMessages, true);
    assert.equal((await lifecycle.isChatReachable({ db, chatId: -1003001 })).reachable, true);
  });

  it("supports bounded listing, filtering, unknown chats, and invalid input guards", async () => {
    const unknown = await lifecycle.isChatReachable({ db, chatId: 999999 });
    assert.deepEqual(unknown, {
      known: false,
      reachable: true,
      blocked: false,
      status: null,
      membership: null,
    });

    await lifecycle.recordMyChatMember({
      db,
      updateId: 1,
      myChatMember: makeMyChatMember({ chatId: 10, chatType: "private", date: 100, newStatus: "kicked" }),
    });
    await lifecycle.recordMyChatMember({
      db,
      updateId: 2,
      myChatMember: makeMyChatMember({ chatId: 20, chatType: "private", date: 100, newStatus: "member" }),
    });
    await lifecycle.recordMyChatMember({
      db,
      updateId: 3,
      myChatMember: makeMyChatMember({ chatId: 30, chatType: "private", date: 100, newStatus: "kicked" }),
    });

    const page1 = await lifecycle.listChatMemberships({ db, blockedOnly: true, limit: 1 });
    assert.equal(page1.items.length, 1);
    assert.equal(page1.items[0].chatId, 10);
    assert.equal(page1.hasMore, true);
    assert.equal(page1.nextCursor, 10);

    const page2 = await lifecycle.listChatMemberships({
      db,
      blockedOnly: true,
      afterChatId: page1.nextCursor,
      limit: 5,
    });
    assert.equal(page2.items.length, 1);
    assert.equal(page2.items[0].chatId, 30);
    assert.equal(page2.hasMore, false);
    assert.equal(page2.nextCursor, null);

    // Invalid payloads return structured non-applied results
    const missing = await lifecycle.recordMyChatMember({ db, update: { update_id: 99, message: {} } });
    assert.equal(missing.applied, false);
    assert.equal(missing.reason, "missing_my_chat_member");

    const badDate = await lifecycle.recordMyChatMember({
      db,
      myChatMember: makeMyChatMember({ date: -1 }),
    });
    assert.equal(badDate.applied, false);
    assert.equal(badDate.reason, "invalid_date");

    const badUpdateId = await lifecycle.recordMyChatMember({
      db,
      updateId: -5,
      myChatMember: makeMyChatMember(),
    });
    assert.equal(badUpdateId.applied, false);
    assert.equal(badUpdateId.reason, "invalid_update_id");

    await assert.rejects(() => lifecycle.getChatMembership({ db, chatId: 0 }), /chatId/);
    await assert.rejects(() => lifecycle.recordMyChatMember({ db: null, myChatMember: makeMyChatMember() }), /db/);
  });
});
