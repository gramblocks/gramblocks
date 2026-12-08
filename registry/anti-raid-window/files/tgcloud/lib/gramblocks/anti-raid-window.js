import { assertAdminAccess } from './admin-acl.js'
import { appendOperation } from './operation-journal.js'

/** Insert one Telegram join event and count distinct recent joiners in this chat. */
export async function recordRaidJoin({ db, chatId, userId, eventId, eventAt, windowMs, now = Date.now() }) {
  if (![chatId, userId, eventId, eventAt, windowMs, now].every(Number.isSafeInteger) || userId <= 0 ||
      eventId < 0 || eventAt < 0 || eventAt > now || windowMs < 1000 || windowMs > 86_400_000) throw new TypeError('Invalid join observation')
  const windowStart = now - windowMs
  if (eventAt >= windowStart) {
    await db.run(
      'INSERT INTO gb_raid_joins (chat_id, event_id, user_id, event_at) VALUES (:chat, :event, :user, :at) ON CONFLICT(chat_id, event_id, user_id) DO NOTHING',
      { ':chat': chatId, ':event': eventId, ':user': userId, ':at': eventAt },
    )
  }
  const params = { ':chat': chatId, ':since': windowStart }
  await db.run('DELETE FROM gb_raid_joins WHERE chat_id = :chat AND event_at < :since', params)
  return (await db.get('SELECT COUNT(DISTINCT user_id) AS count FROM gb_raid_joins WHERE chat_id = :chat AND event_at >= :since', params)).count
}

async function requireStaff(apiInjected, chatId, actorId) {
  if (!Number.isSafeInteger(chatId)) throw new TypeError('Invalid group')
  await assertAdminAccess({ apiInjected, chatId, userId: actorId, required: ['can_restrict_members'] })
}

async function readPermissions(apiInjected, chatId) {
  const { permissions } = await apiInjected('getChat', { chat_id: chatId }) ?? {}
  if (typeof permissions?.can_send_messages !== 'boolean') throw new Error('Telegram did not return default chat permissions')
  return permissions
}

/** Apply configured restrictions and remember the previous Telegram permissions. */
export async function setRaidLock({ db, apiInjected, chatId, actorId, permissions }) {
  if (!Object.values(permissions ?? {}).length ||
      Object.entries(permissions).some(([key, flag]) => !key.startsWith('can_') || flag !== false)) {
    throw new TypeError('Pass only permissions to disable')
  }
  await requireStaff(apiInjected, chatId, actorId)
  const previous = await readPermissions(apiInjected, chatId)
  const locked = { ...previous, ...permissions }
  const claim = await db.run(
    "INSERT INTO gb_raid_locks (chat_id, lock_id, status, previous_json, locked_json) VALUES (:chat, lower(hex(randomblob(16))), 'applying', :previous, :locked) ON CONFLICT(chat_id) DO NOTHING RETURNING lock_id",
    { ':chat': chatId, ':previous': JSON.stringify(previous), ':locked': JSON.stringify(locked) },
  )
  if (!claim.rowsAffected) return false
  if (await apiInjected('setChatPermissions', { chat_id: chatId, permissions: locked, use_independent_chat_permissions: true }) !== true) {
    throw new Error('Lockdown outcome unknown')
  }
  await db.run("UPDATE gb_raid_locks SET status = 'locked' WHERE chat_id = :chat AND lock_id = :lock AND status = 'applying'",
    { ':chat': chatId, ':lock': claim.rows[0].lock_id })
  await appendOperation({ db, actorId, action: 'raid.lock', payload: { chatId } })
  return true
}

/** Restore saved permissions if the current permissions still match this lockdown. */
export async function restoreRaidLock({ db, apiInjected, chatId, actorId }) {
  await requireStaff(apiInjected, chatId, actorId)
  const params = { ':chat': chatId }
  const lock = await db.get("SELECT * FROM gb_raid_locks WHERE chat_id = :chat AND status = 'locked'", params)
  if (!lock) return false
  const current = await readPermissions(apiInjected, chatId)
  const expected = JSON.parse(lock.locked_json)
  const names = new Set([...Object.keys(current), ...Object.keys(expected)])
  if ([...names].some(key => (current[key] === true) !== (expected[key] === true))) return false
  const claim = await db.run(
    "UPDATE gb_raid_locks SET status = 'restoring' WHERE chat_id = :chat AND lock_id = :lock AND status = 'locked' RETURNING chat_id",
    { ...params, ':lock': lock.lock_id },
  )
  if (!claim.rowsAffected) return false
  if (await apiInjected('setChatPermissions', {
    chat_id: chatId, permissions: JSON.parse(lock.previous_json), use_independent_chat_permissions: true,
  }) !== true) throw new Error('Restore outcome unknown')
  await db.run("DELETE FROM gb_raid_locks WHERE chat_id = :chat AND lock_id = :lock AND status = 'restoring'",
    { ...params, ':lock': lock.lock_id })
  await appendOperation({ db, actorId, action: 'raid.restore', payload: { chatId } })
  return true
}
