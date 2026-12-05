/**
 * Callback-independent native Telegram poll vote tracking.
 *
 * Telegram delivers non-anonymous poll votes as Update.poll_answer (carrying
 * poll_id, user or voter_chat, and the voter's full current option_ids array,
 * which is [] when retracted) and Update.poll for poll state/closure changes.
 * Updates may arrive out of order or be replayed. Sequenced writes are
 * monotonic on update_id. An update with no update_id does not overwrite a row
 * whose last_update_id is already >= 1. A vote whose update_id is strictly
 * less than the poll's closed_update_id is still applied after the close
 * update has been stored. Tallies are SQL aggregates; the returned vote list
 * is a separate bounded page and does not define the counts.
 *
 * @see https://core.telegram.org/bots/api#pollanswer
 * @see https://core.telegram.org/bots/api#poll
 */

/**
 * @typedef {object} SdkDb
 * @property {(query: string, params?: Record<string, unknown>) => Promise<{ rowsAffected: number, lastInsertRowid: number, rows: object[] }>} run
 * @property {(query: string, params?: Record<string, unknown>) => Promise<object | null>} get
 * @property {(query: string, params?: Record<string, unknown>) => Promise<object[]>} all
 */

/**
 * Resolve voter identity from a Telegram PollAnswer (user or voter_chat).
 * @param {object} pollAnswer
 * @returns {{ voterKey: string, voterType: 'user' | 'chat', voterId: number } | null}
 */
export function resolvePollVoter(pollAnswer) {
  if (!pollAnswer || typeof pollAnswer !== "object") return null;
  if (pollAnswer.user && Number.isInteger(pollAnswer.user.id)) {
    const id = pollAnswer.user.id;
    return { voterKey: `u:${id}`, voterType: "user", voterId: id };
  }
  if (pollAnswer.voter_chat && Number.isInteger(pollAnswer.voter_chat.id)) {
    const id = pollAnswer.voter_chat.id;
    return { voterKey: `c:${id}`, voterType: "chat", voterId: id };
  }
  return null;
}

/**
 * Register a poll from a Bot API Poll object (e.g. from sendPoll().poll).
 *
 * Closure is monotonic: a later registerPoll call cannot reopen a closed poll
 * and cannot clear closed_update_id or last_update_id. A poll inserted already
 * closed has closed_update_id NULL, so no later vote can prove it preceded the
 * close.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {object} options.poll
 * @param {number | null} [options.chatId=null]
 * @param {number | null} [options.messageId=null]
 * @param {number} [options.now]
 */
export async function registerPoll(options) {
  const { db, poll, chatId = null, messageId = null, now = Date.now() } = options || {};
  assertDb(db);
  if (!poll || typeof poll !== "object" || typeof poll.id !== "string" || !poll.id) {
    throw new Error("poll with non-empty id is required");
  }
  if (!Array.isArray(poll.options) || poll.options.length < 2 || poll.options.length > 10) {
    throw new Error("poll.options must contain 2..10 options");
  }

  const normalizedOptions = poll.options.map((opt) => ({
    text: String(opt?.text ?? ""),
    voterCount: Number.isFinite(opt?.voter_count) ? Number(opt.voter_count) : 0,
  }));

  await db.run(
    `INSERT INTO gb_polls (
       poll_id, chat_id, message_id, question, options_json, option_count,
       allows_multiple_answers, is_anonymous, is_closed, closed_update_id, last_update_id,
       total_voter_count, created_at, updated_at
     ) VALUES (
       :poll_id, :chat_id, :message_id, :question, :options_json, :option_count,
       :multi, :anon, :closed, NULL, 0, :total, :now, :now
     )
     ON CONFLICT(poll_id) DO UPDATE SET
       chat_id = COALESCE(excluded.chat_id, gb_polls.chat_id),
       message_id = COALESCE(excluded.message_id, gb_polls.message_id),
       question = excluded.question,
       options_json = excluded.options_json,
       option_count = excluded.option_count,
       allows_multiple_answers = excluded.allows_multiple_answers,
       is_anonymous = excluded.is_anonymous,
       is_closed = MAX(gb_polls.is_closed, excluded.is_closed),
       total_voter_count = excluded.total_voter_count,
       updated_at = excluded.updated_at`,
    {
      ":poll_id": poll.id,
      ":chat_id": Number.isInteger(chatId) ? chatId : null,
      ":message_id": Number.isInteger(messageId) ? messageId : null,
      ":question": String(poll.question ?? ""),
      ":options_json": JSON.stringify(normalizedOptions),
      ":option_count": normalizedOptions.length,
      ":multi": poll.allows_multiple_answers ? 1 : 0,
      ":anon": poll.is_anonymous ? 1 : 0,
      ":closed": poll.is_closed ? 1 : 0,
      ":total": Number.isFinite(poll.total_voter_count) ? Number(poll.total_voter_count) : 0,
      ":now": now,
    },
  );

  return {
    pollId: poll.id,
    optionCount: normalizedOptions.length,
    isAnonymous: Boolean(poll.is_anonymous),
    allowsMultipleAnswers: Boolean(poll.allows_multiple_answers),
  };
}

/**
 * Register a poll directly from the Message returned by sendPoll.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {object} options.message
 * @param {number} [options.now]
 */
export async function registerPollFromMessage(options) {
  const { db, message, now } = options || {};
  if (!message?.poll) {
    throw new Error("message.poll is required");
  }
  return registerPoll({
    db,
    poll: message.poll,
    chatId: message.chat?.id ?? null,
    messageId: message.message_id ?? null,
    now,
  });
}

/**
 * Apply a Telegram PollAnswer update idempotently while ignoring stale updates.
 *
 * Ordering:
 * - `updateId === null` is unsequenced. It inserts a vote with last_update_id 0,
 *   or replaces a vote that is still 0. It does not overwrite last_update_id >= 1
 *   (`unsequenced_update`). update_id 0 is stored as 0 and is not a known order.
 * - A sequenced update applies only when it is strictly newer than last_update_id.
 *   An equal id is `stale_update` with `duplicate: true`. A lower id is `stale_update`.
 * - If the poll is closed, the vote still applies when updateId is strictly less
 *   than closed_update_id (a legitimate vote that arrived after the close update).
 *   A closed poll whose closed_update_id is NULL rejects every vote (`poll_closed`),
 *   because nothing proves the vote came first. A vote with updateId greater than
 *   or equal to closed_update_id is `poll_closed`.
 * - The closed check and the monotonic write are one INSERT…SELECT statement.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {object} options.pollAnswer
 * @param {number | null} [options.updateId=null] Telegram Update.update_id for stale detection
 * @param {number} [options.now]
 */
export async function applyPollAnswerUpdate(options) {
  const { db, pollAnswer, updateId = null, now = Date.now() } = options || {};
  assertDb(db);

  if (!pollAnswer || typeof pollAnswer !== "object" || typeof pollAnswer.poll_id !== "string" || !pollAnswer.poll_id) {
    return { applied: false, stale: false, reason: "missing_poll_id" };
  }
  if (updateId !== null && (!Number.isInteger(updateId) || updateId < 0)) {
    return { applied: false, stale: false, reason: "invalid_update_id" };
  }

  const voter = resolvePollVoter(pollAnswer);
  if (!voter) {
    return { applied: false, stale: false, reason: "missing_voter" };
  }

  const pollRow = await db.get(
    `SELECT poll_id, option_count, allows_multiple_answers, is_anonymous, is_closed
     FROM gb_polls WHERE poll_id = :poll_id`,
    { ":poll_id": pollAnswer.poll_id },
  );
  if (!pollRow) {
    return { applied: false, stale: false, reason: "unknown_poll" };
  }
  if (Number(pollRow.is_anonymous) === 1) {
    return { applied: false, stale: false, reason: "anonymous_poll" };
  }

  if (!Array.isArray(pollAnswer.option_ids)) {
    return { applied: false, stale: false, reason: "invalid_option_ids" };
  }

  const optionCount = Number(pollRow.option_count);
  const allowsMulti = Number(pollRow.allows_multiple_answers) === 1;
  /** @type {number[]} */
  const validated = [];
  for (const rawId of pollAnswer.option_ids) {
    if (!Number.isInteger(rawId) || rawId < 0 || rawId >= optionCount) {
      return { applied: false, stale: false, reason: "option_out_of_range" };
    }
    if (!validated.includes(rawId)) {
      validated.push(rawId);
    }
  }
  validated.sort((a, b) => a - b);

  if (!allowsMulti && validated.length > 1) {
    return { applied: false, stale: false, reason: "multiple_answers_not_allowed" };
  }

  const optionIdsJson = JSON.stringify(validated);
  const hasUpdate = updateId !== null ? 1 : 0;
  const prevRow = await db.get(
    `SELECT option_ids_json, last_update_id FROM gb_poll_votes
     WHERE poll_id = :poll_id AND voter_key = :voter_key`,
    { ":poll_id": pollAnswer.poll_id, ":voter_key": voter.voterKey },
  );

  if (
    hasUpdate === 0 &&
    prevRow &&
    String(prevRow.option_ids_json) === optionIdsJson &&
    Number(prevRow.last_update_id) === 0
  ) {
    return {
      applied: true,
      stale: false,
      changed: false,
      retracted: validated.length === 0,
      pollId: pollAnswer.poll_id,
      voterKey: voter.voterKey,
      optionIds: validated,
    };
  }

  const res = await db.run(
    `INSERT INTO gb_poll_votes (
       poll_id, voter_key, voter_type, voter_id, option_ids_json, last_update_id, updated_at
     )
     SELECT
       :poll_id, :voter_key, :voter_type, :voter_id, :option_ids_json,
       CASE WHEN :has_update = 1 THEN :update_id ELSE 0 END,
       :now
     WHERE EXISTS (
       SELECT 1 FROM gb_polls
       WHERE poll_id = :poll_id
         AND is_anonymous = 0
         AND (
           is_closed = 0
           OR (
             :has_update = 1
             AND closed_update_id IS NOT NULL
             AND :update_id < closed_update_id
           )
         )
     )
     ON CONFLICT(poll_id, voter_key) DO UPDATE SET
       voter_type = excluded.voter_type,
       voter_id = excluded.voter_id,
       option_ids_json = excluded.option_ids_json,
       last_update_id = excluded.last_update_id,
       updated_at = excluded.updated_at
     WHERE (
       :has_update = 1
       AND gb_poll_votes.last_update_id < excluded.last_update_id
     ) OR (
       :has_update = 0
       AND gb_poll_votes.last_update_id = 0
     )
     RETURNING option_ids_json, last_update_id`,
    {
      ":poll_id": pollAnswer.poll_id,
      ":voter_key": voter.voterKey,
      ":voter_type": voter.voterType,
      ":voter_id": voter.voterId,
      ":option_ids_json": optionIdsJson,
      ":update_id": updateId ?? 0,
      ":has_update": hasUpdate,
      ":now": now,
    },
  );

  if (res.rowsAffected === 0 || !Array.isArray(res.rows) || res.rows.length === 0) {
    return explainRejectedVote(db, pollAnswer.poll_id, voter.voterKey, updateId);
  }

  return {
    applied: true,
    stale: false,
    changed: !prevRow || String(prevRow.option_ids_json) !== optionIdsJson,
    retracted: validated.length === 0,
    pollId: pollAnswer.poll_id,
    voterKey: voter.voterKey,
    optionIds: validated,
  };
}

/**
 * Apply a Telegram Update.poll state change (e.g. poll closure or server counts).
 *
 * Ordering:
 * - A sequenced update applies only when updateId is strictly greater than
 *   last_update_id. An equal or lower id is `stale_update`.
 * - An update with updateId null applies only while last_update_id is still 0.
 *   Once a sequenced update has been stored (last_update_id >= 1), an
 *   unsequenced update is `unsequenced_update` and changes nothing.
 * - Closure is monotonic. is_closed stays 1 after the first applied close.
 *   closed_update_id is set to that closing update's id when the update was
 *   sequenced and closed_update_id was NULL. Later updates do not move it and
 *   cannot reopen the poll. A close without updateId leaves closed_update_id
 *   NULL. isClosed in the result is the stored flag, which can stay true when
 *   the incoming poll says it is open.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {object} options.poll
 * @param {number | null} [options.updateId=null]
 * @param {number} [options.now]
 */
export async function applyPollStateUpdate(options) {
  const { db, poll, updateId = null, now = Date.now() } = options || {};
  assertDb(db);
  if (!poll || typeof poll.id !== "string" || !poll.id) {
    return { applied: false, stale: false, reason: "missing_poll_id" };
  }
  if (updateId !== null && (!Number.isInteger(updateId) || updateId < 0)) {
    return { applied: false, stale: false, reason: "invalid_update_id" };
  }

  const existing = await db.get(
    `SELECT poll_id, last_update_id FROM gb_polls WHERE poll_id = :poll_id`,
    { ":poll_id": poll.id },
  );
  if (!existing) {
    return { applied: false, stale: false, reason: "unknown_poll" };
  }

  const normalizedOptions = Array.isArray(poll.options)
    ? poll.options.map((opt) => ({
        text: String(opt?.text ?? ""),
        voterCount: Number.isFinite(opt?.voter_count) ? Number(opt.voter_count) : 0,
      }))
    : null;

  const hasUpdate = updateId !== null ? 1 : 0;
  const res = await db.run(
    `UPDATE gb_polls
     SET is_closed = CASE WHEN gb_polls.is_closed = 1 OR :closed = 1 THEN 1 ELSE 0 END,
         closed_update_id = CASE
           WHEN :closed = 1 AND :has_update = 1 AND gb_polls.closed_update_id IS NULL THEN :update_id
           ELSE gb_polls.closed_update_id
         END,
         total_voter_count = :total,
         options_json = COALESCE(:options_json, options_json),
         last_update_id = CASE WHEN :has_update = 1 THEN :update_id ELSE gb_polls.last_update_id END,
         updated_at = :now
     WHERE poll_id = :poll_id
       AND (
         (:has_update = 1 AND gb_polls.last_update_id < :update_id)
         OR (:has_update = 0 AND gb_polls.last_update_id = 0)
       )
     RETURNING is_closed, closed_update_id`,
    {
      ":closed": poll.is_closed ? 1 : 0,
      ":has_update": hasUpdate,
      ":update_id": updateId ?? 0,
      ":total": Number.isFinite(poll.total_voter_count) ? Number(poll.total_voter_count) : 0,
      ":options_json": normalizedOptions ? JSON.stringify(normalizedOptions) : null,
      ":now": now,
      ":poll_id": poll.id,
    },
  );

  if (res.rowsAffected === 0 || !Array.isArray(res.rows) || res.rows.length === 0) {
    if (updateId === null) {
      return { applied: false, stale: false, reason: "unsequenced_update" };
    }
    return { applied: false, stale: true, reason: "stale_update" };
  }
  const row = res.rows[0];
  return {
    applied: true,
    stale: false,
    isClosed: Number(row.is_closed) === 1,
    closedUpdateId: row.closed_update_id == null ? null : Number(row.closed_update_id),
    pollId: poll.id,
  };
}

/**
 * Convenience dispatcher for Telegram Update objects containing poll_answer or poll.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {object} options.update
 * @param {number} [options.now]
 */
export async function handlePollUpdate(options) {
  const { db, update, now } = options || {};
  if (!update || typeof update !== "object") {
    return { handled: false, reason: "missing_update" };
  }
  const updateId = Number.isInteger(update.update_id) ? update.update_id : null;
  if (update.poll_answer) {
    const res = await applyPollAnswerUpdate({
      db,
      pollAnswer: update.poll_answer,
      updateId,
      now,
    });
    return { handled: true, kind: "poll_answer", ...res };
  }
  if (update.poll) {
    const res = await applyPollStateUpdate({
      db,
      poll: update.poll,
      updateId,
      now,
    });
    return { handled: true, kind: "poll", ...res };
  }
  return { handled: false, reason: "not_a_poll_update" };
}

/**
 * Compute consistent tallies from stored last-vote rows.
 *
 * `activeVoters`, `retractedVoters`, and each option's `trackedVotes` are SQL
 * aggregates over every vote row. Option indexes are counted only when they
 * fall in `0 .. option_count-1`. `votes` is a separate page ordered by
 * voter_key and capped by `maxVotes` (default 100, maximum 1000; 0 returns no
 * vote rows). The page does not change the aggregates.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {string} options.pollId
 * @param {number} [options.maxVotes=100]
 */
export async function getPollTally(options) {
  const { db, pollId, maxVotes = 100 } = options || {};
  assertDb(db);
  if (typeof db.all !== "function") throw new Error("db.all is required");
  if (typeof pollId !== "string" || !pollId) throw new Error("pollId is required");
  if (!Number.isInteger(maxVotes) || maxVotes < 0 || maxVotes > 1000) {
    throw new Error("maxVotes must be an integer in 0..1000");
  }

  const poll = await db.get(
    `SELECT poll_id, chat_id, message_id, question, options_json, option_count,
            allows_multiple_answers, is_anonymous, is_closed, total_voter_count
     FROM gb_polls WHERE poll_id = :poll_id`,
    { ":poll_id": pollId },
  );
  if (!poll) return null;

  const optionCount = Number(poll.option_count);
  const summary = await db.get(
    `SELECT
       SUM(CASE WHEN json_array_length(option_ids_json) > 0 THEN 1 ELSE 0 END) AS active_voters,
       SUM(CASE WHEN json_array_length(option_ids_json) = 0 THEN 1 ELSE 0 END) AS retracted_voters
     FROM gb_poll_votes
     WHERE poll_id = :poll_id`,
    { ":poll_id": pollId },
  );
  const countRows = await db.all(
    `SELECT CAST(je.value AS INTEGER) AS option_index, COUNT(*) AS votes
     FROM gb_poll_votes AS v, json_each(v.option_ids_json) AS je
     WHERE v.poll_id = :poll_id
       AND CAST(je.value AS INTEGER) >= 0
       AND CAST(je.value AS INTEGER) < :option_count
     GROUP BY CAST(je.value AS INTEGER)`,
    { ":poll_id": pollId, ":option_count": optionCount },
  );
  const voteRows =
    maxVotes === 0
      ? []
      : await db.all(
          `SELECT voter_key, voter_type, voter_id, option_ids_json, last_update_id, updated_at
           FROM gb_poll_votes
           WHERE poll_id = :poll_id
           ORDER BY voter_key ASC
           LIMIT :limit`,
          { ":poll_id": pollId, ":limit": maxVotes },
        );

  const optionsMeta = JSON.parse(String(poll.options_json));
  const counts = new Array(optionCount).fill(0);
  for (const row of countRows) {
    const index = Number(row.option_index);
    if (index >= 0 && index < counts.length) counts[index] = Number(row.votes);
  }
  const activeVoters = Number(summary?.active_voters ?? 0);
  const retractedVoters = Number(summary?.retracted_voters ?? 0);
  const votes = [];

  for (const r of voteRows) {
    const optionIds = JSON.parse(String(r.option_ids_json));
    votes.push({
      voterKey: String(r.voter_key),
      voterType: String(r.voter_type),
      voterId: Number(r.voter_id),
      optionIds,
      lastUpdateId: Number(r.last_update_id),
      updatedAt: Number(r.updated_at),
    });
  }

  return {
    pollId: String(poll.poll_id),
    chatId: poll.chat_id == null ? null : Number(poll.chat_id),
    messageId: poll.message_id == null ? null : Number(poll.message_id),
    question: String(poll.question),
    isClosed: Number(poll.is_closed) === 1,
    allowsMultipleAnswers: Number(poll.allows_multiple_answers) === 1,
    activeVoters,
    retractedVoters,
    options: optionsMeta.map((opt, idx) => ({
      index: idx,
      text: opt.text,
      trackedVotes: counts[idx],
      reportedVoterCount: opt.voterCount,
    })),
    votes,
  };
}

/**
 * @param {SdkDb} db
 * @param {string} pollId
 * @param {string} voterKey
 * @param {number | null} updateId
 */
async function explainRejectedVote(db, pollId, voterKey, updateId) {
  const poll = await db.get(
    `SELECT is_anonymous, is_closed, closed_update_id FROM gb_polls WHERE poll_id = :poll_id`,
    { ":poll_id": pollId },
  );
  if (!poll) return { applied: false, stale: false, reason: "unknown_poll" };
  if (Number(poll.is_anonymous) === 1) {
    return { applied: false, stale: false, reason: "anonymous_poll" };
  }
  const closedAt = poll.closed_update_id == null ? null : Number(poll.closed_update_id);
  const priorToClose = updateId !== null && closedAt !== null && updateId < closedAt;
  if (Number(poll.is_closed) === 1 && !priorToClose) {
    return { applied: false, stale: false, reason: "poll_closed" };
  }
  if (updateId === null) {
    return { applied: false, stale: false, reason: "unsequenced_update" };
  }
  const vote = await db.get(
    `SELECT last_update_id FROM gb_poll_votes WHERE poll_id = :poll_id AND voter_key = :voter_key`,
    { ":poll_id": pollId, ":voter_key": voterKey },
  );
  if (!vote) return { applied: false, stale: false, reason: "not_admitted" };
  return {
    applied: false,
    stale: true,
    duplicate: Number(vote.last_update_id) === updateId,
    reason: "stale_update",
  };
}

/** @param {SdkDb} db */
function assertDb(db) {
  if (!db || typeof db.run !== "function" || typeof db.get !== "function") {
    throw new Error("db with run/get is required");
  }
}
