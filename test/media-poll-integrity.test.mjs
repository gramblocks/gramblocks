/**
 * Offline SQLite evidence for album admission, caption parsing, getFile errors,
 * and poll order. The db yields between calls, so a pre-read limit and a later
 * INSERT can observe different snapshots. Admission and vote/close checks are
 * single statements, so the second writer sees the first writer's row.
 */
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";

import { createSdkStyleDb } from "./helpers/data-sqlite.mjs";
import {
  buildInputMediaAlbum,
  collectMediaGroupItem,
  flushMediaGroup,
} from "../registry/media-group-collector/files/tgcloud/lib/gramblocks/media-group-collector.js";
import {
  buildReuseSendPayload,
  resolveTelegramFile,
  TELEGRAM_GETFILE_MAX_BYTES,
} from "../registry/media-intake/files/tgcloud/lib/gramblocks/media-intake.js";
import {
  applyPollAnswerUpdate,
  applyPollStateUpdate,
  getPollTally,
  registerPoll,
} from "../registry/poll-vote-tracker/files/tgcloud/lib/gramblocks/poll-vote-tracker.js";

const MEDIA_DDL = `
CREATE TABLE gb_media_group_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id INTEGER NOT NULL,
  thread_key INTEGER NOT NULL,
  media_group_id TEXT NOT NULL,
  message_id INTEGER NOT NULL,
  user_id INTEGER,
  media_kind TEXT NOT NULL,
  file_id TEXT NOT NULL,
  file_unique_id TEXT,
  caption TEXT,
  caption_entities_json TEXT,
  meta_json TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_gb_mg_unique_msg ON gb_media_group_items (chat_id, thread_key, media_group_id, message_id);
`;

const POLL_DDL = `
CREATE TABLE gb_polls (
  poll_id TEXT PRIMARY KEY NOT NULL,
  chat_id INTEGER,
  message_id INTEGER,
  question TEXT NOT NULL,
  options_json TEXT NOT NULL,
  option_count INTEGER NOT NULL,
  allows_multiple_answers INTEGER NOT NULL,
  is_anonymous INTEGER NOT NULL,
  is_closed INTEGER NOT NULL,
  closed_update_id INTEGER,
  last_update_id INTEGER NOT NULL,
  total_voter_count INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE gb_poll_votes (
  poll_id TEXT NOT NULL,
  voter_key TEXT NOT NULL,
  voter_type TEXT NOT NULL,
  voter_id INTEGER NOT NULL,
  option_ids_json TEXT NOT NULL,
  last_update_id INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (poll_id, voter_key)
);
`;

function albumMessage(messageId, mediaGroupId) {
  return {
    message_id: messageId,
    chat: { id: -1001 },
    media_group_id: mediaGroupId,
    photo: [{ file_id: `file_${messageId}`, file_unique_id: `u_${messageId}`, width: 10, height: 10 }],
  };
}

/**
 * Hold matching db.run calls until release(), after `holdCount` of them are waiting.
 * Reads still hit SQLite immediately, which is what lets a stale pre-read race.
 * @param {ReturnType<typeof createSdkStyleDb>} real
 * @param {(sql: string) => boolean} match
 * @param {number} holdCount
 */
function holdRuns(real, match, holdCount) {
  let arrived = 0;
  /** @type {() => void} */
  let openGate = () => {};
  /** @type {() => void} */
  let markReady = () => {};
  const opened = new Promise((resolve) => {
    openGate = resolve;
  });
  const ready = new Promise((resolve) => {
    markReady = resolve;
  });
  return {
    db: {
      async get(query, params) {
        return real.get(query, params);
      },
      async all(query, params) {
        return real.all(query, params);
      },
      async run(query, params) {
        if (match(query)) {
          arrived += 1;
          if (arrived >= holdCount) markReady();
          await opened;
        }
        return real.run(query, params);
      },
    },
    ready,
    release: openGate,
  };
}

describe("media-group admission", () => {
  /** @type {ReturnType<typeof createSdkStyleDb>} */
  let db;

  beforeEach(() => {
    db = createSdkStyleDb();
    db.exec(MEDIA_DDL);
  });

  it("admits only one of two collectors that both observed a free album slot", async () => {
    await collectMediaGroupItem({
      db,
      message: albumMessage(1, "album"),
      maxItemsPerGroup: 2,
      now: 1,
    });
    const held = holdRuns(db, (sql) => sql.includes("INSERT INTO gb_media_group_items"), 2);
    const first = collectMediaGroupItem({
      db: held.db,
      message: albumMessage(2, "album"),
      maxItemsPerGroup: 2,
      now: 2,
    });
    const second = collectMediaGroupItem({
      db: held.db,
      message: albumMessage(3, "album"),
      maxItemsPerGroup: 2,
      now: 3,
    });
    await held.ready;
    held.release();
    const results = await Promise.all([first, second]);
    assert.equal(results.filter((result) => result.collected).length, 1);
    assert.equal(results.find((result) => !result.collected)?.reason, "group_item_limit");
    const count = await db.get(
      `SELECT COUNT(*) AS c FROM gb_media_group_items WHERE media_group_id = :id`,
      { ":id": "album" },
    );
    assert.equal(Number(count?.c), 2);
  });

  it("admits only one new group when two collectors race the pending-group limit", async () => {
    const held = holdRuns(db, (sql) => sql.includes("INSERT INTO gb_media_group_items"), 2);
    const first = collectMediaGroupItem({
      db: held.db,
      message: albumMessage(1, "group-a"),
      maxPendingGroupsPerChat: 1,
      now: 1,
    });
    const second = collectMediaGroupItem({
      db: held.db,
      message: albumMessage(2, "group-b"),
      maxPendingGroupsPerChat: 1,
      now: 2,
    });
    await held.ready;
    held.release();
    const results = await Promise.all([first, second]);
    assert.equal(results.filter((result) => result.collected).length, 1);
    assert.equal(results.find((result) => !result.collected)?.reason, "chat_pending_group_limit");
    const groups = await db.get(
      `SELECT COUNT(DISTINCT media_group_id) AS c FROM gb_media_group_items WHERE status = 'collecting'`,
    );
    assert.equal(Number(groups?.c), 1);
  });

  it("rejects an insert that was already in flight when the group flushed", async () => {
    await collectMediaGroupItem({ db, message: albumMessage(1, "album"), now: 1 });
    const held = holdRuns(db, (sql) => sql.includes("INSERT INTO gb_media_group_items"), 1);
    const late = collectMediaGroupItem({
      db: held.db,
      message: albumMessage(2, "album"),
      now: 50,
    });
    await held.ready;
    const flushed = await flushMediaGroup({
      db,
      chatId: -1001,
      mediaGroupId: "album",
      now: 40,
    });
    assert.equal(flushed.flushed, true);
    held.release();
    const result = await late;
    assert.equal(result.collected, false);
    assert.equal(result.reason, "already_flushed");
    const collecting = await db.get(
      `SELECT COUNT(*) AS c FROM gb_media_group_items
       WHERE media_group_id = :id AND status = 'collecting'`,
      { ":id": "album" },
    );
    assert.equal(Number(collecting?.c), 0);
  });

  it("keeps user captions unparsed and requires an explicit trusted caption for parse_mode", async () => {
    const collected = await collectMediaGroupItem({
      db,
      message: {
        ...albumMessage(1, "album"),
        caption: "<b>user</b>",
        caption_entities: [{ type: "bold", offset: 0, length: 3 }, { type: "bold", offset: 40, length: 2 }],
      },
      now: 1,
    });
    assert.equal(collected.collected, true);
    const flushed = await flushMediaGroup({ db, chatId: -1001, mediaGroupId: "album", now: 2 });
    const plain = buildInputMediaAlbum(flushed.items, { parseMode: "HTML" });
    assert.equal(plain.ok, true);
    assert.equal(plain.media[0].caption, "<b>user</b>");
    assert.equal(plain.media[0].parse_mode, undefined);
    assert.deepEqual(plain.media[0].caption_entities, [{ type: "bold", offset: 0, length: 3 }]);

    const trusted = buildInputMediaAlbum(flushed.items, {
      trustedCaption: "<b>staff</b>",
      parseMode: "HTML",
    });
    assert.equal(trusted.ok, true);
    assert.equal(trusted.media[0].caption, "<b>staff</b>");
    assert.equal(trusted.media[0].parse_mode, "HTML");
    assert.equal(trusted.media[0].caption_entities, undefined);
  });
});

describe("media-intake file boundary", () => {
  it("reads BotApiError.code and still calls only getFile", async () => {
    const calls = [];
    class BotApiError extends Error {
      constructor(description, code) {
        super(description);
        this.name = "BotApiError";
        this.code = code;
        this.description = description;
        this.method = "getFile";
      }
    }
    const failed = await resolveTelegramFile({
      fileId: "doc_1",
      apiInjected: async (method, params) => {
        calls.push({ method, params });
        throw new BotApiError("Bad Request: file is too big", 400);
      },
    });
    assert.deepEqual(calls, [{ method: "getFile", params: { file_id: "doc_1" } }]);
    assert.equal(failed.ok, false);
    assert.equal(failed.code, 400);
    assert.equal(failed.error_code, 400);
    assert.equal(failed.method, "getFile");

    const legacy = await resolveTelegramFile({
      fileId: "doc_1",
      apiInjected: async () => {
        throw Object.assign(new Error("legacy"), { error_code: 429, description: "Too Many Requests" });
      },
    });
    assert.equal(legacy.code, 429);
    assert.equal(legacy.error_code, 429);

    for (const filePath of ["../etc/passwd", "https://evil.example/a", "/abs/file.jpg", "voice//file.ogg"]) {
      const rejected = await resolveTelegramFile({
        fileId: "doc_1",
        apiInjected: async (method) => {
          assert.equal(method, "getFile");
          return { file_id: "doc_1", file_path: filePath, file_size: 10 };
        },
      });
      assert.equal(rejected.ok, false, filePath);
      assert.equal(rejected.reason, "invalid_file_path");
    }

    const tooBig = await resolveTelegramFile({
      fileId: "doc_1",
      apiInjected: async () => ({
        file_id: "doc_1",
        file_path: "voice/file_12.ogg",
        file_size: TELEGRAM_GETFILE_MAX_BYTES + 1,
      }),
    });
    assert.equal(tooBig.reason, "file_too_large");

    const ok = await resolveTelegramFile({
      fileId: "doc_1",
      apiInjected: async () => ({
        file_id: "doc_1",
        file_path: "voice/file_12.ogg",
        file_size: 12,
      }),
    });
    assert.equal(ok.ok, true);
    assert.equal(ok.filePath, "voice/file_12.ogg");
  });

  it("parses a reuse caption only when trustedCaption is true", () => {
    const asset = { kind: "voice", fileId: "voice_1" };
    const untrusted = buildReuseSendPayload(asset, {
      chatId: 1,
      caption: "<b>user</b>",
      parseMode: "HTML",
      captionEntities: [{ type: "bold", offset: 0, length: 3 }],
    });
    assert.equal(untrusted.params.parse_mode, undefined);
    assert.deepEqual(untrusted.params.caption_entities, [{ type: "bold", offset: 0, length: 3 }]);

    const trusted = buildReuseSendPayload(asset, {
      chatId: 1,
      caption: "<b>staff</b>",
      parseMode: "HTML",
      trustedCaption: true,
      captionEntities: [{ type: "bold", offset: 0, length: 3 }],
    });
    assert.equal(trusted.params.parse_mode, "HTML");
    assert.equal(trusted.params.caption_entities, undefined);
  });
});

describe("poll order and tallies", () => {
  /** @type {ReturnType<typeof createSdkStyleDb>} */
  let db;

  beforeEach(async () => {
    db = createSdkStyleDb();
    db.exec(POLL_DDL);
    await registerPoll({
      db,
      poll: {
        id: "poll-1",
        question: "Pick",
        options: [{ text: "A" }, { text: "B" }, { text: "C" }],
        is_anonymous: false,
        allows_multiple_answers: false,
      },
      now: 1,
    });
  });

  it("keeps a legitimate vote that arrives after the close update", async () => {
    const closed = await applyPollStateUpdate({
      db,
      poll: { id: "poll-1", is_closed: true, total_voter_count: 0, options: [{ text: "A" }, { text: "B" }, { text: "C" }] },
      updateId: 105,
      now: 2,
    });
    assert.equal(closed.applied, true);
    assert.equal(closed.closedUpdateId, 105);

    const prior = await applyPollAnswerUpdate({
      db,
      pollAnswer: { poll_id: "poll-1", user: { id: 10 }, option_ids: [0] },
      updateId: 100,
      now: 3,
    });
    assert.equal(prior.applied, true);
    assert.deepEqual(prior.optionIds, [0]);

    const after = await applyPollAnswerUpdate({
      db,
      pollAnswer: { poll_id: "poll-1", user: { id: 11 }, option_ids: [1] },
      updateId: 106,
      now: 4,
    });
    assert.equal(after.applied, false);
    assert.equal(after.reason, "poll_closed");

    const tally = await getPollTally({ db, pollId: "poll-1" });
    assert.equal(tally.activeVoters, 1);
    assert.deepEqual(
      tally.options.map((option) => option.trackedVotes),
      [1, 0, 0],
    );
  });

  it("still admits a prior vote when the close commits while that write is waiting", async () => {
    const held = holdRuns(db, (sql) => sql.includes("INSERT INTO gb_poll_votes"), 1);
    const vote = applyPollAnswerUpdate({
      db: held.db,
      pollAnswer: { poll_id: "poll-1", user: { id: 10 }, option_ids: [1] },
      updateId: 100,
      now: 5,
    });
    await held.ready;
    await applyPollStateUpdate({
      db,
      poll: { id: "poll-1", is_closed: true, total_voter_count: 0 },
      updateId: 105,
      now: 6,
    });
    held.release();
    const result = await vote;
    assert.equal(result.applied, true);
    const tally = await getPollTally({ db, pollId: "poll-1", maxVotes: 0 });
    assert.equal(tally.votes.length, 0);
    assert.equal(tally.activeVoters, 1);
    assert.equal(tally.options[1].trackedVotes, 1);
  });

  it("does not let an unsequenced update replace a known vote or reopen a closed poll", async () => {
    await applyPollAnswerUpdate({
      db,
      pollAnswer: { poll_id: "poll-1", user: { id: 10 }, option_ids: [0] },
      updateId: 100,
      now: 2,
    });
    const overwrite = await applyPollAnswerUpdate({
      db,
      pollAnswer: { poll_id: "poll-1", user: { id: 10 }, option_ids: [2] },
      updateId: null,
      now: 3,
    });
    assert.equal(overwrite.applied, false);
    assert.equal(overwrite.reason, "unsequenced_update");

    await applyPollStateUpdate({
      db,
      poll: { id: "poll-1", is_closed: true, total_voter_count: 1 },
      updateId: 105,
      now: 4,
    });
    const unsequencedOpen = await applyPollStateUpdate({
      db,
      poll: { id: "poll-1", is_closed: false, total_voter_count: 0 },
      updateId: null,
      now: 5,
    });
    assert.equal(unsequencedOpen.applied, false);
    assert.equal(unsequencedOpen.reason, "unsequenced_update");

    const laterOpen = await applyPollStateUpdate({
      db,
      poll: { id: "poll-1", is_closed: false, total_voter_count: 9 },
      updateId: 110,
      now: 6,
    });
    assert.equal(laterOpen.applied, true);
    assert.equal(laterOpen.isClosed, true);
    assert.equal(laterOpen.closedUpdateId, 105);

    const tally = await getPollTally({ db, pollId: "poll-1" });
    assert.equal(tally.isClosed, true);
    assert.deepEqual(tally.votes[0].optionIds, [0]);
  });

  it("aggregates every vote in SQL while returning a bounded vote page", async () => {
    for (let userId = 1; userId <= 3; userId += 1) {
      const applied = await applyPollAnswerUpdate({
        db,
        pollAnswer: { poll_id: "poll-1", user: { id: userId }, option_ids: [userId - 1] },
        updateId: 10 + userId,
        now: userId,
      });
      assert.equal(applied.applied, true);
    }
    const page = await getPollTally({ db, pollId: "poll-1", maxVotes: 1 });
    assert.equal(page.votes.length, 1);
    assert.equal(page.activeVoters, 3);
    assert.equal(page.retractedVoters, 0);
    assert.deepEqual(
      page.options.map((option) => option.trackedVotes),
      [1, 1, 1],
    );
  });
});
