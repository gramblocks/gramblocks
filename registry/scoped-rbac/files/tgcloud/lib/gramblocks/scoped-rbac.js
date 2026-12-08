function roleKey(scope, userId, role) {
  if (typeof scope !== 'string' || !scope || scope.length > 128 || !Number.isSafeInteger(userId) || userId <= 0 ||
      typeof role !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(role)) throw new TypeError('Invalid role assignment')
  return { ':scope': scope, ':user': userId, ':role': role }
}

/** Grant a role with an expiry, or revoke it with expiresAt: null. */
export async function setScopedRole({ db, scope, userId, role, expiresAt, authorize, now = Date.now() }) {
  const key = roleKey(scope, userId, role)
  if (expiresAt !== null && (!Number.isSafeInteger(expiresAt) || expiresAt <= now)) throw new TypeError('Expected a future role expiry')
  if (typeof authorize !== 'function' || await authorize({ scope, userId, role, expiresAt }) !== true) throw new Error('Role management denied')
  if (expiresAt === null) {
    await db.run('DELETE FROM gb_scoped_roles WHERE scope = :scope AND user_id = :user AND role = :role', key)
  } else {
    await db.run('INSERT INTO gb_scoped_roles (scope, user_id, role, expires_at) VALUES (:scope, :user, :role, :expires) ' +
      'ON CONFLICT(scope, user_id, role) DO UPDATE SET expires_at = excluded.expires_at', { ...key, ':expires': expiresAt })
  }
}

/** Check a role at an exact application scope and time. */
export async function hasScopedRole({ db, scope, userId, role, now = Date.now() }) {
  return Boolean(await db.get('SELECT 1 AS allowed FROM gb_scoped_roles WHERE scope = :scope AND user_id = :user AND role = :role AND expires_at > :now',
    { ...roleKey(scope, userId, role), ':now': now }))
}
