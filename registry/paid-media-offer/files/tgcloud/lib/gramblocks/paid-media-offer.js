/** Publish a named offer using previously uploaded Telegram photo or video file IDs. */
export async function sendPaidMediaOffer({ db, apiInjected, offerId, chatId, stars, media, caption = '' }) {
  if (typeof offerId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(offerId) || !Number.isSafeInteger(chatId) ||
      !Number.isSafeInteger(stars) || stars < 1 || stars > 25_000 ||
      !Array.isArray(media) || media.length < 1 || media.length > 10 ||
      typeof caption !== 'string' || [...caption].length > 1024) throw new TypeError('Invalid paid media offer')
  const items = media.map(item => {
    if (!['photo', 'video'].includes(item?.type) || typeof item.fileId !== 'string' || !/^[a-zA-Z0-9_-]{1,512}$/.test(item.fileId)) {
      throw new TypeError('Expected Telegram photo or video file ID')
    }
    return { type: item.type, media: item.fileId }
  })
  const payload = { chat_id: chatId, star_count: stars, media: items, caption, payload: offerId }
  const json = JSON.stringify(payload)
  const claim = await db.run(
    'INSERT INTO gb_paid_media_offers (id, request_json) VALUES (:id, :request) ON CONFLICT(id) DO NOTHING RETURNING id',
    { ':id': offerId, ':request': json },
  )
  if (!claim.rowsAffected) {
    const prior = await db.get('SELECT * FROM gb_paid_media_offers WHERE id = :id', { ':id': offerId })
    if (prior?.request_json !== json) throw new Error('Offer parameters changed')
    return prior.message_id ?? null
  }
  const sent = await apiInjected('sendPaidMedia', payload)
  if (!Number.isSafeInteger(sent?.message_id) || sent.message_id < 1) throw new Error('Telegram did not confirm the paid media offer')
  await db.run('UPDATE gb_paid_media_offers SET message_id = :message WHERE id = :id',
    { ':id': offerId, ':message': sent.message_id })
  return sent.message_id
}
