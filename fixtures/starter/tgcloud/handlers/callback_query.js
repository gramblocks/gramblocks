import { api } from 'sdk'
import { createCallbackRouter } from '../lib/gramblocks/callback-router.js'
import { readHelpTopic } from '../lib/help-menu.js'

const router = createCallbackRouter({ apiInjected: (method, params) => api[method](params) })
router.register({
  name: 'starter_help',
  async handler({ query, payload, userId, chatId, ack, answer }) {
    const topic = readHelpTopic(payload)
    if (query.message?.chat?.type !== 'private' || chatId !== userId || !topic) {
      return answer('This help topic is unavailable.', true)
    }
    await ack()
    return api.sendMessage({ chat_id: chatId, text: topic.reply })
  },
})

export default async function handleCallback(query) {
  const result = await router.handle(query)
  if (!result.handled) {
    await api.answerCallbackQuery({ callback_query_id: query.id, text: 'This button is unavailable.' })
  }
  return result
}
