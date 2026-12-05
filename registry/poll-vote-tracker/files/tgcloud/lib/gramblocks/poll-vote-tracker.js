/**
 * Callback-independent native Telegram poll vote tracking.
 *
 * Telegram delivers non-anonymous poll votes as Update.poll_answer (carrying
 * poll_id, user or voter_chat, and the voter's full current option_ids array,
 * which is [] when retracted) and Update.poll for poll state/closure changes.
 * Updates may arrive out of order or be replayed; this module enforces
 * monotonic update_id checks and idempotent last-vote persistence.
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
       allows_multiple_answers, is_anonymous, is_closed, last_update_id,
       total_voter_count, created_at, updated_at
     ) VALUES (
       :poll_id, :chat_id, :message_id, :question, :options_json, :option_count,
       :multi, :anon, :closed, 0, :total, :now, :now
     )
     ON CONFLICT(poll_id) DO UPDATE SET
       chat_id = COALESCE(excluded.chat_id, gb_polls.chat_id),
       message_id = COALESCE(excluded.message_id, gb_polls.message_id),
       question = excluded.question,
       options_json = excluded.options_json,
       option_count = excluded.option_count,
       allows_multiple_answers = excluded.allows_multiple_answers,
       is_anonymous = excluded.is_anonymous,
       is_closed = excluded.is_closed,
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
  if (Number(pollRow.is_closed) === 1) {
    return { applied: false, stale: false, reason: "poll_closed" };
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
  const prevRow = await db.get(
    `SELECT option_ids_json, last_update_id FROM gb_poll_votes
     WHERE poll_id = :poll_id AND voter_key = :voter_key`,
    { ":poll_id": pollAnswer.poll_id, ":voter_key": voter.voterKey },
  );

  if (updateId !== null) {
    const res = await db.run(
      `INSERT INTO gb_poll_votes (
         poll_id, voter_key, voter_type, voter_id, option_ids_json, last_update_id, updated_at
       ) VALUES (
         :poll_id, :voter_key, :voter_type, :voter_id, :option_ids_json, :update_id, :now
       )
       ON CONFLICT(poll_id, voter_key) DO UPDATE SET
         option_ids_json = excluded.option_ids_json,
         last_update_id = excluded.last_update_id,
         updated_at = excluded.updated_at
       WHERE gb_poll_votes.last_update_id < excluded.last_update_id
       RETURNING option_ids_json, last_update_id`,
      {
        ":poll_id": pollAnswer.poll_id,
        ":voter_key": voter.voterKey,
        ":voter_type": voter.voterType,
        ":voter_id": voter.voterId,
        ":option_ids_json": optionIdsJson,
        ":update_id": updateId,
        ":now": now,
      },
    );

    if (res.rowsAffected === 0) {
      const currentUpdateId = prevRow ? Number(prevRow.last_update_id) : null;
      return {
        applied: false,
        stale: true,
        duplicate: currentUpdateId === updateId,
        reason: "stale_update",
      };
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

  // Without updateId: idempotent overwrite only when selection changed.
  if (prevRow && String(prevRow.option_ids_json) === optionIdsJson) {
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

  await db.run(
    `INSERT INTO gb_poll_votes (
       poll_id, voter_key, voter_type, voter_id, option_ids_json, last_update_id, updated_at
     ) VALUES (
       :poll_id, :voter_key, :voter_type, :voter_id, :option_ids_json, 0, :now
     )
     ON CONFLICT(poll_id, voter_key) DO UPDATE SET
       option_ids_json = excluded.option_ids_json,
       updated_at = excluded.updated_at`,
    {
      ":poll_id": pollAnswer.poll_id,
      ":voter_key": voter.voterKey,
      ":voter_type": voter.voterType,
      ":voter_id": voter.voterId,
      ":option_ids_json": optionIdsJson,
      ":now": now,
    },
  );

  return {
    applied: true,
    stale: false,
    changed: true,
    retracted: validated.length === 0,
    pollId: pollAnswer.poll_id,
    voterKey: voter.voterKey,
    optionIds: validated,
  };
}

/**
 * Apply a Telegram Update.poll state change (e.g. poll closure or server counts).
 * Ignores stale updateId values when present.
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

  const updateSql =
    updateId !== null
      ? `UPDATE gb_polls
         SET is_closed = :closed,
             total_voter_count = :total,
             options_json = COALESCE(:options_json, options_json),
             last_update_id = :update_id,
             updated_at = :now
         WHERE poll_id = :poll_id AND last_update_id < :update_id`
      : `UPDATE gb_polls
         SET is_closed = :closed,
             total_voter_count = :total,
             options_json = COALESCE(:options_json, options_json),
             updated_at = :now
         WHERE poll_id = :poll_id`;

  const res = await db.run(updateSql, {
    ":closed": poll.is_closed ? 1 : 0,
    ":total": Number.isFinite(poll.total_voter_count) ? Number(poll.total_voter_count) : 0,
    ":options_json": normalizedOptions ? JSON.stringify(normalizedOptions) : null,
    ":now": now,
    ":poll_id": poll.id,
    ...(updateId !== null ? { ":update_id": updateId } : {}),
  });

  if (res.rowsAffected === 0) {
    return { applied: false, stale: true, reason: "stale_update" };
  }
  return { applied: true, stale: false, isClosed: Boolean(poll.is_closed), pollId: poll.id };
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
 * Compute consistent tallies directly from stored last-vote rows.
 *
 * @param {object} options
 * @param {SdkDb} options.db
 * @param {string} options.pollId
 */
export async function getPollTally(options) {
  const { db, pollId } = options || {};
  assertDb(db);
  if (typeof db.all !== "function") throw new Error("db.all is required");
  if (typeof pollId !== "string" || !pollId) throw new Error("pollId is required");

  const poll = await db.get(
    `SELECT poll_id, chat_id, message_id, question, options_json, option_count,
            allows_multiple_answers, is_anonymous, is_closed, total_voter_count
     FROM gb_polls WHERE poll_id = :poll_id`,
    { ":poll_id": pollId },
  );
  if (!poll) return null;

  const voteRows = await db.all(
    `SELECT voter_key, voter_type, voter_id, option_ids_json, last_update_id, updated_at
     FROM gb_poll_votes WHERE poll_id = :poll_id ORDER BY voter_key ASC`,
    { ":poll_id": pollId },
  );

  const optionsMeta = JSON.parse(String(poll.options_json));
  const counts = new Array(Number(poll.option_count)).fill(0);
  let activeVoters = 0;
  let retractedVoters = 0;
  const votes = [];

  for (const r of voteRows) {
    const optionIds = JSON.parse(String(r.option_ids_json));
    if (optionIds.length > 0) {
      activeVoters += 1;
      for (const idx of optionIds) {
        if (idx >= 0 && idx < counts.length) counts[idx] += 1;
      }
    } else {
      retractedVoters += 1;
    }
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

/** @param {SdkDb} db */
function assertDb(db) {
  if (!db || typeof db.run !== "function" || typeof db.get !== "function") {
    throw new Error("db with run/get is required");
  }
}
