/**
 * Gate bot features on required channel membership (force-join).
 *
 * Uses getChatMember and treats left/kicked/absent as not joined. API failures
 * fail closed (user is not admitted). The bot must be able to call
 * getChatMember on the channel (typically as an administrator).
 */

import { isPresentMember } from "./admin-acl.js";

/**
 * @typedef {object} ChannelJoinResult
 * @property {boolean} ok All required channels satisfied
 * @property {Array<{ channelId: number|string, joined: boolean, status?: string, reason?: string, error_code?: number, description?: string }>} channels
 */

/**
 * @param {object} options
 * @param {(method: string, params: object) => Promise<unknown>} options.apiInjected
 * @param {number} options.userId
 * @param {Array<number|string>} options.channelIds Channel usernames (@name) or numeric ids
 * @returns {Promise<ChannelJoinResult>}
 */
export async function checkRequiredChannelJoins(options) {
  const { apiInjected, userId, channelIds } = options || {};
  if (typeof apiInjected !== "function") {
    return {
      ok: false,
      channels: [{ channelId: "?", joined: false, reason: "missing_api" }],
    };
  }
  if (!Number.isInteger(userId) || userId <= 0) {
    return {
      ok: false,
      channels: [{ channelId: "?", joined: false, reason: "missing_user_id" }],
    };
  }
  if (!Array.isArray(channelIds) || channelIds.length === 0) {
    return { ok: true, channels: [] };
  }

  /** @type {ChannelJoinResult['channels']} */
  const channels = [];

  for (const channelId of channelIds) {
    if (channelId == null || channelId === "") {
      channels.push({ channelId: channelId ?? "?", joined: false, reason: "invalid_channel_id" });
      continue;
    }
    try {
      const member = await apiInjected("getChatMember", {
        chat_id: channelId,
        user_id: userId,
      });
      if (!member || typeof member !== "object" || typeof member.status !== "string") {
        channels.push({
          channelId,
          joined: false,
          reason: "empty_member",
        });
        continue;
      }
      const joined = isPresentMember(member.status, member);
      channels.push({
        channelId,
        joined,
        status: member.status,
        reason: joined ? undefined : "not_joined",
      });
    } catch (error) {
      const err = /** @type {{ error_code?: number, description?: string, message?: string }} */ (
        error || {}
      );
      channels.push({
        channelId,
        joined: false,
        reason: "api_error",
        error_code: err.error_code,
        description: err.description || err.message || "getChatMember failed",
      });
    }
  }

  return {
    ok: channels.every((c) => c.joined),
    channels,
  };
}

/**
 * Build a soft prompt keyboard pointing at required public channels.
 * Only includes http(s) or t.me links derived from @username channel ids.
 *
 * @param {Array<number|string>} channelIds
 * @returns {{ text: string, reply_markup?: object }}
 */
export function joinPrompt(channelIds) {
  const buttons = [];
  for (const id of channelIds || []) {
    if (typeof id === "string" && /^@[A-Za-z0-9_]{4,}$/.test(id)) {
      const username = id.slice(1);
      buttons.push([
        {
          text: `Join ${id}`,
          url: `https://t.me/${username}`,
        },
      ]);
    }
  }
  return {
    text: "Join the required channel(s) to continue.",
    ...(buttons.length
      ? { reply_markup: { inline_keyboard: buttons } }
      : {}),
  };
}
