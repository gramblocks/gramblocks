import { createSession, loadSession, saveSession } from './optimistic-session.js'

function memoryKey(db, memoryId, userId) {
  if (typeof memoryId !== 'string' || !memoryId || memoryId.length > 115 || !Number.isSafeInteger(userId) || userId < 0) {
    throw new TypeError('Invalid conversation key')
  }
  return { db, scope: 'memory:' + memoryId, userId }
}

/** Read the current window, summary and session version. */
export function readConversationMemory({ db, memoryId, userId }) {
  return loadSession(memoryKey(db, memoryId, userId))
}

/** Append a turn with a stable ID and a bounded window. Conflicting writers may retry. */
export async function appendConversationTurn({ db, memoryId, userId, id, role, content, windowSize = 16, now = Date.now() }) {
  if (typeof id !== 'string' || !id || id.length > 128 || !['user', 'assistant', 'system'].includes(role) ||
      typeof content !== 'string' || content.length > 4096 || !Number.isInteger(windowSize) ||
      windowSize < 1 || windowSize > 32) throw new TypeError('Invalid conversation turn')
  const key = memoryKey(db, memoryId, userId)
  const current = await loadSession(key)
  const memory = current?.state ?? { summary: null, turns: [] }
  if (memory.turns.some(turn => turn.id === id)) return { outcome: 'duplicate', version: current.version }
  const all = [...memory.turns, { id, role, content }]
  const state = { summary: memory.summary, turns: all.slice(-windowSize) }
  const result = current
    ? await saveSession({ ...key, expectedVersion: current.version, state, now })
    : await createSession({ ...key, state, now })
  return { ...result, evicted: ['saved', 'created'].includes(result.outcome) ? all.slice(0, -windowSize) : [] }
}

/** Write a summary only for the version whose context was summarized. */
export async function setConversationSummary({ db, memoryId, userId, summary, expectedVersion, now = Date.now() }) {
  if (summary !== null && (typeof summary !== 'string' || summary.length > 8192)) throw new TypeError('Invalid summary')
  const key = memoryKey(db, memoryId, userId)
  const current = await loadSession(key)
  if (!current || current.version !== expectedVersion) return { outcome: 'conflict', version: current?.version ?? 0 }
  return saveSession({ ...key, expectedVersion, state: { ...current.state, summary }, now })
}
