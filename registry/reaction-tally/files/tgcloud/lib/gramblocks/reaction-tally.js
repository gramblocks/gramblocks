function reactionKey(reaction) {
  if (reaction?.type === 'emoji' && typeof reaction.emoji === 'string' && reaction.emoji) return 'emoji:' + reaction.emoji
  if (reaction?.type === 'custom_emoji' && typeof reaction.custom_emoji_id === 'string') return 'custom:' + reaction.custom_emoji_id
  if (reaction?.type === 'paid') return 'paid'
  throw new TypeError('Unsupported reaction')
}

/** Replace the actor's reaction set or Telegram's anonymous aggregate, in event order. */
export async function recordReaction({ db, event, updateId, anonymous = false }) {
  const { id: chatId } = event?.chat ?? {}
  const messageId = event?.message_id
  if (![chatId, messageId, event?.date, updateId].every(Number.isSafeInteger) || messageId < 1 || updateId < 0) throw new TypeError('Invalid reaction event')
  const actor = anonymous ? 'aggregate' : event.user?.id ? 'user:' + event.user.id : event.actor_chat?.id ? 'chat:' + event.actor_chat.id : null
  const items = anonymous ? event.reactions : event.new_reaction
  if (!actor || !Array.isArray(items) || items.length > 100) throw new TypeError('Invalid reaction payload')
  const counts = Object.create(null)
  for (const item of items) {
    const name = reactionKey(anonymous ? item.type : item)
    const count = anonymous ? item.total_count : 1
    if (!Number.isSafeInteger(count) || count < 0) throw new TypeError('Invalid reaction count')
    counts[name] = count
  }
  const result = await db.run(
    'INSERT INTO gb_reaction_state (chat_id, message_id, actor, event_at, update_id, counts_json) VALUES (:chat, :message, :actor, :date, :update, :counts) ' +
    'ON CONFLICT(chat_id, message_id, actor) DO UPDATE SET event_at = excluded.event_at, update_id = excluded.update_id, counts_json = excluded.counts_json ' +
    'WHERE excluded.event_at > event_at OR (excluded.event_at = event_at AND excluded.update_id > update_id) RETURNING actor',
    { ':chat': chatId, ':message': messageId, ':actor': actor, ':date': event.date, ':update': updateId, ':counts': JSON.stringify(counts) },
  )
  return result.rowsAffected > 0
}

/** Read anonymous totals when available, otherwise sum the current actor sets. */
export async function readReactionTally({ db, chatId, messageId }) {
  const params = { ':chat': chatId, ':message': messageId }
  const aggregate = await db.get("SELECT counts_json FROM gb_reaction_state WHERE chat_id = :chat AND message_id = :message AND actor = 'aggregate'", params)
  if (aggregate) return JSON.parse(aggregate.counts_json)
  const totals = await db.all(
    'SELECT j.key AS reaction, SUM(j.value) AS count FROM gb_reaction_state r, json_each(r.counts_json) j ' +
    'WHERE r.chat_id = :chat AND r.message_id = :message GROUP BY j.key', params)
  return Object.fromEntries(totals.map(row => [row.reaction, row.count]))
}
