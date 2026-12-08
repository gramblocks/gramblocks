import { encodeCallbackData } from './callback-router.js'

/** Open a session with a replay-safe token and an absolute millisecond expiry. */
export async function openCheckin({ db, sessionId, chatId, expiresAt, now = Date.now() }) {
  if (!sessionId || typeof sessionId !== 'string' || sessionId.length > 128 || !Number.isSafeInteger(chatId) ||
      !Number.isSafeInteger(expiresAt) || expiresAt <= now) throw new TypeError('Invalid check-in session')
  await db.run(
    "INSERT INTO gb_cohort_sessions (id, chat_id, token, expires_at) VALUES (:id, :chat, lower(hex(randomblob(16))), :expires) ON CONFLICT(id) DO NOTHING",
    { ':id': sessionId, ':chat': chatId, ':expires': expiresAt },
  )
  const session = await db.get('SELECT * FROM gb_cohort_sessions WHERE id = :id', { ':id': sessionId })
  if (session.chat_id !== chatId || session.expires_at !== expiresAt) throw new Error('Check-in session parameters changed')
  return session
}

/** Build the attendance button for a session message. */
export function checkinButton(token, text = 'Check in') {
  return { text, callback_data: encodeCallbackData('cin', token) }
}

/** Record only callbacks from the session's chat and before its stored expiry. */
export function registerCheckinRoute(router, { db, now = Date.now }) {
  router.register({
    name: 'cin',
    async resolveBinding({ payload }) {
      const session = await db.get('SELECT chat_id FROM gb_cohort_sessions WHERE token = :token', { ':token': payload })
      return session ? { chatId: session.chat_id } : null
    },
    async handler(ctx) {
      const result = await db.run(
        'INSERT INTO gb_cohort_attendance (session_id, user_id, checked_at) ' +
        'SELECT id, :user, :now FROM gb_cohort_sessions WHERE token = :token AND chat_id = :chat AND expires_at > :now ' +
        'ON CONFLICT(session_id, user_id) DO NOTHING RETURNING session_id',
        { ':user': ctx.userId, ':now': now(), ':token': ctx.payload, ':chat': ctx.chatId },
      )
      const recorded = result.rowsAffected > 0
      await ctx.answer(recorded ? 'Attendance recorded' : 'Already recorded or check-in closed')
      return { recorded }
    },
  })
}
