/**
 * Authorization helpers for Telegram Serverless endpoints.
 *
 * The platform verifies Mini App initData before invoking endpoints, so
 * ctx.initData.user is the authenticated caller. These helpers still fail
 * closed when the shape is missing (local `tgcloud run` without --ctx) and
 * keep ownership checks explicit.
 */

/**
 * @typedef {object} WebAppUserLike
 * @property {number} id
 * @property {string} [first_name]
 * @property {string} [last_name]
 * @property {string} [username]
 * @property {string} [language_code]
 * @property {true} [is_premium]
 */

/**
 * @param {unknown} id
 * @returns {id is number}
 */
export function isTelegramUserId(id) {
  return typeof id === "number" && Number.isInteger(id) && id > 0;
}

/**
 * Extract the authenticated Mini App user from endpoint ctx.
 *
 * @param {object} ctx
 * @returns {WebAppUserLike | null}
 */
export function readInitUser(ctx) {
  const user = ctx?.initData?.user;
  if (!user || typeof user !== "object") {
    return null;
  }
  if (!isTelegramUserId(user.id)) {
    return null;
  }
  return /** @type {WebAppUserLike} */ (user);
}

/**
 * Require ctx.initData.user or throw EndpointError (injected from sdk).
 *
 * @param {object} ctx
 * @param {new (message: string, parameters?: object) => Error} EndpointError
 * @returns {WebAppUserLike}
 */
export function requireInitUser(ctx, EndpointError) {
  if (typeof EndpointError !== "function") {
    throw new Error("requireInitUser requires EndpointError from sdk");
  }
  const user = readInitUser(ctx);
  if (!user) {
    throw new EndpointError("Authenticated Mini App user is required", {
      code: "MISSING_INIT_USER",
    });
  }
  return user;
}

/**
 * Assert a resource belongs to the authenticated actor.
 *
 * @param {object} options
 * @param {number} options.actorId Authenticated ctx.initData.user.id
 * @param {unknown} options.ownerId Stored owner id for the resource
 * @param {new (message: string, parameters?: object) => Error} options.EndpointError
 * @param {string} [options.message]
 * @returns {void}
 */
export function assertResourceOwner(options) {
  const { actorId, ownerId, EndpointError, message } = options || {};
  if (typeof EndpointError !== "function") {
    throw new Error("assertResourceOwner requires EndpointError from sdk");
  }
  if (!isTelegramUserId(actorId)) {
    throw new EndpointError("Invalid actor id", { code: "INVALID_ACTOR" });
  }
  if (!isTelegramUserId(ownerId)) {
    throw new EndpointError("Resource owner is missing", {
      code: "MISSING_OWNER",
    });
  }
  if (actorId !== ownerId) {
    throw new EndpointError(message || "Not the resource owner", {
      code: "FORBIDDEN_OWNER",
      actorId,
      ownerId,
    });
  }
}

/**
 * Prefer the authenticated actor id over any client-supplied claim.
 *
 * @param {object} ctx
 * @param {unknown} claimedUserId
 * @param {new (message: string, parameters?: object) => Error} EndpointError
 * @returns {number}
 */
export function resolveActorId(ctx, claimedUserId, EndpointError) {
  const user = requireInitUser(ctx, EndpointError);
  if (
    claimedUserId !== undefined &&
    claimedUserId !== null &&
    claimedUserId !== user.id
  ) {
    throw new EndpointError("Client userId does not match initData.user", {
      code: "USER_MISMATCH",
      claimedUserId,
      actorId: user.id,
    });
  }
  return user.id;
}
