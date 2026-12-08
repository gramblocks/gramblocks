import { createSession, loadSession, saveSession } from './optimistic-session.js'

function actorSession(db, machine, userId) {
  if (!/^[a-z][a-z0-9_-]{0,63}$/.test(machine?.id ?? '') || !Number.isSafeInteger(machine.ttlMs) || machine.ttlMs < 1) {
    throw new TypeError('Invalid state machine')
  }
  return { db, scope: 'fsm:' + machine.id, userId }
}

/** Return the live session, or null at and after its deadline. */
export async function readFsm({ db, machine, userId, now = Date.now() }) {
  const session = await loadSession(actorSession(db, machine, userId))
  return session?.state.expiresAt > now ? session : null
}

/** Start a new or expired session while preserving its version history. */
export async function startFsm({ db, machine, userId, data = null, now = Date.now() }) {
  const key = actorSession(db, machine, userId)
  const current = await loadSession(key)
  if (current?.state.expiresAt > now) return { outcome: 'exists', ...current }
  const expiresAt = now + machine.ttlMs
  if (!Number.isSafeInteger(expiresAt) || typeof machine.initial !== 'string' || !machine.initial) throw new TypeError('Invalid FSM start')
  const state = { name: machine.initial, data, expiresAt }
  return current
    ? saveSession({ ...key, expectedVersion: current.version, state, now })
    : createSession({ ...key, state, now })
}

/** Apply a declared transition with a compare-and-swap against the read version. */
export async function transitionFsm({ db, machine, userId, event, payload, expectedVersion, now = Date.now() }) {
  const current = await readFsm({ db, machine, userId, now })
  if (!current) return { outcome: 'expired_or_missing' }
  if (expectedVersion != null && current.version !== expectedVersion) return { outcome: 'conflict', version: current.version }
  const transitions = Object.hasOwn(machine.transitions, current.state.name) ? machine.transitions[current.state.name] : {}
  const edge = Object.hasOwn(transitions, event) ? transitions[event] : null
  if (!edge || typeof edge.to !== 'string' || (edge.guard && edge.guard(current.state.data, payload) !== true)) {
    return { outcome: 'denied' }
  }
  const data = edge.reduce ? edge.reduce(current.state.data, payload) : current.state.data
  return saveSession({
    ...actorSession(db, machine, userId), expectedVersion: current.version, now,
    state: { ...current.state, name: edge.to, data },
  })
}
