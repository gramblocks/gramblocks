import { api } from 'sdk'
import { isCommandForBot } from '../lib/gramblocks/callback-router.js'
import { replyKeyboard, removeReplyKeyboard } from '../lib/gramblocks/reply-keyboard.js'
import { helpMenu } from '../lib/help-menu.js'

export default async function handleMessage(message) {
  const { chat, entities, text } = message
  if (chat?.type !== 'private' || typeof text !== 'string') return
  const chat_id = chat.id
  const command = entities?.find(entity => entity.type === 'bot_command' && entity.offset === 0)
  const token = command ? text.slice(0, command.length) : ''
  const name = token.split('@', 1)[0]
  if (token.includes('@') && ['/start', '/help'].includes(name)) {
    if (!isCommandForBot(token, (await api.getMe()).username)) return
  }
  if (name === '/start') {
    return api.sendMessage({ chat_id, text: 'What would you like to do?', reply_markup: replyKeyboard([['Help', 'About']]) })
  }
  if (name === '/help' || text === 'Help') return api.sendMessage({ chat_id, text: 'Choose a help topic.', ...helpMenu() })
  if (text === 'About') {
    return api.sendMessage({ chat_id, text: 'This bot uses GramBlocks. Type /start to reopen the menu.',
      reply_markup: removeReplyKeyboard() })
  }
}
