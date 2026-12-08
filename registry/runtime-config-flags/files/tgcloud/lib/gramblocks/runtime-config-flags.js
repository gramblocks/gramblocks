import { assertAdminAccess } from './admin-acl.js'

function flagKey(chatId, name) {
  if (!Number.isSafeInteger(chatId) || typeof name !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(name)) {
    throw new TypeError('Invalid chat flag')
  }
  return { ':chat': chatId, ':name': name }
}

/** Set a boolean flag and optional allowlist using a verified chat administrator. */
export async function setChatFlag({ db, apiInjected, chatId, actorId, name, enabled, users = null }) {
  const key = flagKey(chatId, name)
  if (typeof enabled !== 'boolean' || (users !== null && (!Array.isArray(users) || users.length > 500 ||
      users.some(id => !Number.isSafeInteger(id) || id <= 0)))) throw new TypeError('Invalid flag audience')
  await assertAdminAccess({ apiInjected, chatId, userId: actorId })
  await db.run('INSERT INTO gb_runtime_flags (chat_id, name, enabled, users_json) VALUES (:chat, :name, :enabled, :users) ' +
    'ON CONFLICT(chat_id, name) DO UPDATE SET enabled = excluded.enabled, users_json = excluded.users_json',
  { ...key, ':enabled': Number(enabled), ':users': users === null ? null : JSON.stringify([...new Set(users)]) })
}

/** Return false for missing flags, disabled flags or an audience mismatch. */
export async function isChatFlagEnabled({ db, chatId, name, userId }) {
  const row = await db.get('SELECT enabled, users_json FROM gb_runtime_flags WHERE chat_id = :chat AND name = :name', flagKey(chatId, name))
  if (row?.enabled !== 1) return false
  if (row.users_json === null) return true
  return JSON.parse(row.users_json).includes(userId)
}
