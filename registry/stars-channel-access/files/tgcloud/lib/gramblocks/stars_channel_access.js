import { api as sdkApi, db as sdkDb } from 'sdk';
import { and, desc, eq } from 'sdk/db';
import {
  STARS_SUBSCRIPTION_PERIOD_SECONDS,
  StarsOrderError,
  assertTelegramUserId,
  defaultNowSeconds,
} from './stars_orders.js';
import { gbStarsChannelLinks } from './stars_channel_access_schema.js';

export { gbStarsChannelLinks };

export const MIN_CHANNEL_SUBSCRIPTION_STARS = 1;
export const MAX_CHANNEL_SUBSCRIPTION_STARS = 10000;
export const MAX_INVITE_LINK_NAME_LENGTH = 32;

/**
 * Normalize and validate a channel ID (`@username` or numeric `-100...` chat ID).
 * @param {number | string} chatId
 * @returns {string}
 */
function normalizeChannelId(chatId) {
  if (typeof chatId === 'number' && Number.isSafeInteger(chatId) && chatId < 0) {
    return String(chatId);
  }
  if (typeof chatId === 'string' && chatId.length > 0) {
    return chatId;
  }
  throw new StarsOrderError('INVALID_CHANNEL_ID', 'chatId must be a negative channel ID or @username');
}

/**
 * Create a paid Stars subscription invite link for a Telegram channel using
 * `api.createChatSubscriptionInviteLink`.
 * Enforces Bot API constraints: `subscriptionPeriod === 2592000` (30 days),
 * `subscriptionPrice` in `1..10000` Stars, and optional `name` <= 32 characters.
 *
 * @param {Object} params
 * @param {number | string} params.chatId
 * @param {number} params.subscriptionPrice - Integer Stars price in `1..10000`.
 * @param {number} [params.subscriptionPeriod=2592000]
 * @param {string} [params.name]
 * @param {number} [params.createdByUserId]
 * @param {() => number} [params.now]
 * @param {typeof sdkDb} [params.db]
 * @param {typeof sdkApi} [params.api]
 * @returns {Promise<Record<string, unknown>>}
 */
export async function createChannelSubscriptionLink({
  chatId,
  subscriptionPrice,
  subscriptionPeriod = STARS_SUBSCRIPTION_PERIOD_SECONDS,
  name,
  createdByUserId,
  now = defaultNowSeconds,
  db = sdkDb,
  api = sdkApi,
}) {
  const normalizedChatId = normalizeChannelId(chatId);

  if (subscriptionPeriod !== STARS_SUBSCRIPTION_PERIOD_SECONDS) {
    throw new StarsOrderError(
      'INVALID_SUBSCRIPTION_PERIOD',
      `Telegram Bot API requires subscriptionPeriod === ${STARS_SUBSCRIPTION_PERIOD_SECONDS} (30 days)`,
    );
  }
  if (
    !Number.isSafeInteger(subscriptionPrice) ||
    subscriptionPrice < MIN_CHANNEL_SUBSCRIPTION_STARS ||
    subscriptionPrice > MAX_CHANNEL_SUBSCRIPTION_STARS
  ) {
    throw new StarsOrderError(
      'INVALID_SUBSCRIPTION_PRICE',
      `subscriptionPrice must be an integer between ${MIN_CHANNEL_SUBSCRIPTION_STARS} and ${MAX_CHANNEL_SUBSCRIPTION_STARS} Stars`,
    );
  }
  if (name !== undefined && name !== null) {
    if (typeof name !== 'string' || name.length > MAX_INVITE_LINK_NAME_LENGTH) {
      throw new StarsOrderError(
        'INVALID_LINK_NAME',
        `Invite link name must be <= ${MAX_INVITE_LINK_NAME_LENGTH} characters`,
      );
    }
  }
  if (createdByUserId !== undefined && createdByUserId !== null) {
    assertTelegramUserId(createdByUserId);
  }

  const linkObj = await api.createChatSubscriptionInviteLink({
    chat_id: chatId,
    subscription_period: subscriptionPeriod,
    subscription_price: subscriptionPrice,
    ...(name ? { name } : {}),
  });

  if (!linkObj?.invite_link) {
    throw new StarsOrderError('INVALID_INVITE_LINK_RESPONSE', 'Bot API did not return invite_link');
  }

  const nowSec = now();
  const inserted = await db
    .insert(gbStarsChannelLinks)
    .values({
      inviteLink: linkObj.invite_link,
      chatId: normalizedChatId,
      name: linkObj.name ?? name ?? null,
      subscriptionPeriod,
      subscriptionPrice,
      isRevoked: linkObj.is_revoked ? 1 : 0,
      createdByUserId: createdByUserId ?? null,
      createdAt: nowSec,
      updatedAt: nowSec,
    })
    .onConflictDoNothing()
    .returning()
    .run();

  return (
    inserted[0] ?? {
      inviteLink: linkObj.invite_link,
      chatId: normalizedChatId,
      name: linkObj.name ?? name ?? null,
      subscriptionPeriod,
      subscriptionPrice,
      isRevoked: linkObj.is_revoked ? 1 : 0,
      createdByUserId: createdByUserId ?? null,
      createdAt: nowSec,
      updatedAt: nowSec,
    }
  );
}

/**
 * Rename an existing paid channel subscription invite link via `editChatSubscriptionInviteLink`.
 *
 * @param {Object} params
 * @param {number | string} params.chatId
 * @param {string} params.inviteLink
 * @param {string} params.name
 * @param {() => number} [params.now]
 * @param {typeof sdkDb} [params.db]
 * @param {typeof sdkApi} [params.api]
 * @returns {Promise<Record<string, unknown> | null>}
 */
export async function renameChannelSubscriptionLink({
  chatId,
  inviteLink,
  name,
  now = defaultNowSeconds,
  db = sdkDb,
  api = sdkApi,
}) {
  const normalizedChatId = normalizeChannelId(chatId);
  if (typeof inviteLink !== 'string' || inviteLink.length === 0) {
    throw new StarsOrderError('INVALID_INVITE_LINK', 'inviteLink is required');
  }
  if (typeof name !== 'string' || name.length > MAX_INVITE_LINK_NAME_LENGTH) {
    throw new StarsOrderError(
      'INVALID_LINK_NAME',
      `Invite link name must be a string <= ${MAX_INVITE_LINK_NAME_LENGTH} characters`,
    );
  }

  await api.editChatSubscriptionInviteLink({
    chat_id: chatId,
    invite_link: inviteLink,
    name,
  });

  const updated = await db
    .update(gbStarsChannelLinks)
    .set({ name, updatedAt: now() })
    .where(and(eq(gbStarsChannelLinks.inviteLink, inviteLink), eq(gbStarsChannelLinks.chatId, normalizedChatId)))
    .returning()
    .run();

  return updated[0] ?? null;
}

/**
 * Revoke a paid channel subscription invite link via `revokeChatInviteLink`.
 * Existing subscribers are not immediately kicked until their paid period expires,
 * while new joins via the link are blocked.
 *
 * @param {Object} params
 * @param {number | string} params.chatId
 * @param {string} params.inviteLink
 * @param {() => number} [params.now]
 * @param {typeof sdkDb} [params.db]
 * @param {typeof sdkApi} [params.api]
 * @returns {Promise<Record<string, unknown> | null>}
 */
export async function revokeChannelSubscriptionLink({
  chatId,
  inviteLink,
  now = defaultNowSeconds,
  db = sdkDb,
  api = sdkApi,
}) {
  const normalizedChatId = normalizeChannelId(chatId);
  if (typeof inviteLink !== 'string' || inviteLink.length === 0) {
    throw new StarsOrderError('INVALID_INVITE_LINK', 'inviteLink is required');
  }

  await api.revokeChatInviteLink({
    chat_id: chatId,
    invite_link: inviteLink,
  });

  const updated = await db
    .update(gbStarsChannelLinks)
    .set({ isRevoked: 1, updatedAt: now() })
    .where(and(eq(gbStarsChannelLinks.inviteLink, inviteLink), eq(gbStarsChannelLinks.chatId, normalizedChatId)))
    .returning()
    .run();

  return updated[0] ?? null;
}

/**
 * List stored subscription invite links for a channel.
 *
 * @param {Object} params
 * @param {number | string} params.chatId
 * @param {boolean} [params.includeRevoked=false]
 * @param {typeof sdkDb} [params.db]
 * @returns {Promise<Record<string, unknown>[]>}
 */
export async function listChannelSubscriptionLinks({
  chatId,
  includeRevoked = false,
  db = sdkDb,
}) {
  const normalizedChatId = normalizeChannelId(chatId);
  const cond = includeRevoked
    ? eq(gbStarsChannelLinks.chatId, normalizedChatId)
    : and(eq(gbStarsChannelLinks.chatId, normalizedChatId), eq(gbStarsChannelLinks.isRevoked, 0));

  return db
    .select()
    .from(gbStarsChannelLinks)
    .where(cond)
    .orderBy(desc(gbStarsChannelLinks.createdAt))
    .all();
}
