import { assertAdminAccess } from './admin-acl.js'

/** Delete a bounded, inclusive ID range with a cursor for a failed batch. */
export async function purgeMessageRange({ apiInjected, actorId, chatId, firstId, lastId }) {
  if (![chatId, firstId, lastId].every(Number.isSafeInteger) || firstId < 1 || lastId < firstId || lastId - firstId >= 500) {
    throw new RangeError('Expected an inclusive range of 1–500 message IDs')
  }
  await assertAdminAccess({ apiInjected, chatId, userId: actorId, required: ['can_delete_messages'] })
  let submitted = 0
  while (submitted <= lastId - firstId) {
    const nextId = firstId + submitted
    const ids = Array.from({ length: Math.min(100, lastId - nextId + 1) }, (_, index) => nextId + index)
    try {
      const result = await apiInjected('deleteMessages', { chat_id: chatId, message_ids: ids })
      if (result !== true) return { submitted, nextId }
    } catch (error) {
      return { submitted, nextId, error }
    }
    submitted += ids.length
  }
  return { submitted, nextId: null }
}
