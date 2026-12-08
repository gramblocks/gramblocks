import { assertAdminAccess } from './admin-acl.js'

function noteKey(chatId, name) {
  if (!Number.isSafeInteger(chatId) || typeof name !== 'string' || !/^[a-z][a-z0-9_-]{0,47}$/i.test(name)) {
    throw new TypeError('Invalid chat or note name')
  }
  return { ':chat': chatId, ':name': name.toLowerCase() }
}

/** Write named text for one chat after checking the operator. */
export async function saveNote({ db, apiInjected, chatId, actorId, name, text }) {
  const key = noteKey(chatId, name)
  if (typeof text !== 'string' || !text.trim() || [...text].length > 4096) throw new TypeError('Invalid note text')
  await assertAdminAccess({ apiInjected, chatId, userId: actorId })
  await db.run('INSERT INTO gb_saved_notes (chat_id, name, body) VALUES (:chat, :name, :body) ' +
    'ON CONFLICT(chat_id, name) DO UPDATE SET body = excluded.body', { ...key, ':body': text })
}

/** Read a note scoped to its chat. */
export async function getNote({ db, chatId, name }) {
  const row = await db.get('SELECT body FROM gb_saved_notes WHERE chat_id = :chat AND name = :name', noteKey(chatId, name))
  return row?.body ?? null
}

/** Delete one chat-scoped note as a verified admin. */
export async function deleteNote({ db, apiInjected, chatId, actorId, name }) {
  const key = noteKey(chatId, name)
  await assertAdminAccess({ apiInjected, chatId, userId: actorId })
  return (await db.run('DELETE FROM gb_saved_notes WHERE chat_id = :chat AND name = :name', key)).rowsAffected > 0
}
