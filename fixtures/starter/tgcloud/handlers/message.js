import { api } from 'sdk'
import { replyKeyboard, removeReplyKeyboard } from '../lib/gramblocks/reply-keyboard.js'

/** A private-chat starter with two menu actions. The Telegram handler receives Message directly. */
export default async function message(update) {
  if (update?.chat?.type !== 'private' || !Number.isSafeInteger(update.chat.id)) return
  const text = update.text?.trim()
  const chat_id = update.chat.id
  if (/^\/start(?:\s|$)/.test(text ?? '')) {
    return api.sendMessage({ chat_id, text: 'What would you like to do?', reply_markup: replyKeyboard([['Help', 'About']]) })
  }
  if (text === 'Help') return api.sendMessage({ chat_id, text: 'Type /start to open the menu again.', reply_markup: removeReplyKeyboard() })
  if (text === 'About') return api.sendMessage({ chat_id, text: 'This bot uses the GramBlocks reply keyboard.' })
}
