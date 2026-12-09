import { buildMenuPage, decodeItemPayload } from './gramblocks/inline-menu.js'

const topics = [
  { id: 'commands', label: 'Commands', reply: '/start opens the menu. /help opens these help topics.' },
  { id: 'buttons', label: 'Buttons', reply: 'Use the reply keyboard for Help and About. This inline menu stays attached to its message.' },
]

export function helpMenu() {
  const { reply_markup } = buildMenuPage({ menuId: 'help', items: topics, selectRoute: 'starter_help' })
  return { reply_markup }
}

export function readHelpTopic(payload) {
  const item = decodeItemPayload(payload)
  if (item?.menuId === 'help' && item.page === 0) return topics.find(topic => topic.id === item.itemId)
}
