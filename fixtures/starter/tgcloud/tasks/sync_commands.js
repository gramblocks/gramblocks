import { api } from 'sdk'

// Invoke explicitly once when the command list changes.
export default function syncCommands() {
  return api.setMyCommands({
    scope: { type: 'all_private_chats' },
    commands: [
      { command: 'start', description: 'Open the welcome menu' },
      { command: 'help', description: 'Show help topics' },
    ],
  })
}
