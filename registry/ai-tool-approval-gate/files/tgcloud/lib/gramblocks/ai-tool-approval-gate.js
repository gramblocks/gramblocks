import { assertAdminAccess } from './admin-acl.js'
import { encodeCallbackData } from './callback-router.js'

/** Persist a proposal with an explicit expiry. The caller shows its input to staff. */
export async function proposeToolCall({ db, chatId, tool, input, expiresAt, now = Date.now() }) {
  if (!Number.isSafeInteger(chatId) || typeof tool !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(tool) ||
      !Number.isSafeInteger(expiresAt) || expiresAt <= now) throw new TypeError('Invalid tool proposal')
  const json = JSON.stringify(input)
  if (!json || new TextEncoder().encode(json).length > 8192) throw new RangeError('Tool input is too large or not JSON')
  const result = await db.run(
    "INSERT INTO gb_tool_proposals (id, chat_id, tool, input_json, expires_at, status) VALUES (lower(hex(randomblob(16))), :chat, :tool, :input, :expires, 'pending') RETURNING id",
    { ':chat': chatId, ':tool': tool, ':input': json, ':expires': expiresAt },
  )
  return result.rows[0].id
}

/** Build the approval action for the corresponding displayed proposal. */
export function toolApprovalButton(id) {
  return { text: 'Approve tool call', callback_data: encodeCallbackData('toolok', id) }
}

/** Run only an exact stored proposal for an authorized actor in its assigned chat. */
export function registerToolApprovalRoute(router, { db, apiInjected, tools, now = Date.now }) {
  router.register({
    name: 'toolok',
    async resolveBinding({ payload }) {
      const proposal = await db.get('SELECT chat_id FROM gb_tool_proposals WHERE id = :id', { ':id': payload })
      return proposal ? { chatId: proposal.chat_id } : null
    },
    async handler(ctx) {
      await assertAdminAccess({ apiInjected, chatId: ctx.chatId, userId: ctx.userId })
      const params = { ':id': ctx.payload, ':chat': ctx.chatId }
      const proposal = await db.get('SELECT tool, input_json FROM gb_tool_proposals WHERE id = :id AND chat_id = :chat', params)
      if (!proposal || !Object.hasOwn(tools, proposal.tool) || typeof tools[proposal.tool] !== 'function') {
        await ctx.answer('Tool unavailable', true)
        return { executed: false }
      }
      const claim = await db.run(
        "UPDATE gb_tool_proposals SET status = 'claimed', approved_by = :actor WHERE id = :id AND chat_id = :chat AND status = 'pending' AND expires_at > :now RETURNING id",
        { ...params, ':actor': ctx.userId, ':now': now() },
      )
      if (!claim.rowsAffected) {
        await ctx.answer('Proposal already handled or expired')
        return { executed: false }
      }
      await ctx.answer('Approved').catch(() => {})
      await tools[proposal.tool](JSON.parse(proposal.input_json), { id: ctx.payload, actorId: ctx.userId, chatId: ctx.chatId })
      await db.run("UPDATE gb_tool_proposals SET status = 'done' WHERE id = :id AND chat_id = :chat AND status = 'claimed'", params)
      return { executed: true }
    },
  })
}
