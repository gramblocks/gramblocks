import { assertAdminAccess } from './admin-acl.js'

const settled =
  "EXISTS (SELECT 1 FROM gb_stars_ledger g WHERE g.telegram_payment_charge_id = :charge AND g.event_type = 'settlement' " +
  "AND g.grant_state = 'applied' AND g.currency = 'XTR' AND g.order_id IS NOT NULL) " +
  "AND NOT EXISTS (SELECT 1 FROM gb_stars_ledger r WHERE r.telegram_payment_charge_id = :charge AND r.event_type = 'refund')"

function key(chargeId, staffChatId) {
  if (typeof chargeId !== 'string' || !chargeId || chargeId.length > 256 || !Number.isSafeInteger(staffChatId)) {
    throw new TypeError('Invalid fulfillment charge or staff chat')
  }
  return { ':charge': chargeId, ':chat': staffChatId }
}

/** Create one staff fulfillment record for a settled charge. */
export async function openFulfillment({ db, chargeId, staffChatId, now = Date.now() }) {
  const params = key(chargeId, staffChatId)
  const record = await db.run(
    "INSERT INTO gb_order_fulfillment (charge_id, chat_id, status, updated_at) SELECT :charge, :chat, 'pending', :now WHERE " +
    settled + ' ON CONFLICT(charge_id) DO NOTHING RETURNING *',
    { ...params, ':now': now },
  )
  return record.rows[0] ?? null
}

/** Advance only the expected status and recheck the settled charge in the same SQLite write. */
export async function advanceFulfillment({ db, apiInjected, actorId, chargeId, staffChatId, expected, next, now = Date.now() }) {
  if (!((expected === 'pending' && next === 'packing') || (expected === 'packing' && next === 'delivered'))) {
    throw new TypeError('Invalid fulfillment transition')
  }
  const params = key(chargeId, staffChatId)
  await assertAdminAccess({ apiInjected, chatId: staffChatId, userId: actorId })
  const changed = await db.run(
    'UPDATE gb_order_fulfillment SET status = :next, updated_at = :now WHERE charge_id = :charge AND chat_id = :chat AND status = :expected AND ' +
    settled + ' RETURNING *',
    { ...params, ':expected': expected, ':next': next, ':now': now },
  )
  return changed.rows[0] ?? null
}
