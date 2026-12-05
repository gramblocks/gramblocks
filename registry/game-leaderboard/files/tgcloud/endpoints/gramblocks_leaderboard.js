import { EndpointError } from 'sdk';
import { LeaderboardError, getLeaderboard } from '../lib/gramblocks/game-leaderboard.js';

/**
 * Read-only Mini App endpoint for fetching game leaderboard standings and the caller's rank.
 * Score writes are rejected here because browser values never grant server-side authority.
 * @param {object} input
 * @param {string} [input.action='standings']
 * @param {string} input.boardKey
 * @param {number} [input.limit]
 * @param {{ initData?: { user?: { id?: number|string } } }} ctx
 */
export default async function (input, ctx) {
  const userId = ctx?.initData?.user?.id;
  if (userId === undefined || userId === null) {
    throw new EndpointError('Authenticated Telegram user is required', { code: 'UNAUTHORIZED' });
  }

  if (input?.action !== undefined && input.action !== 'standings') {
    throw new EndpointError(
      'Direct client score submission is not permitted; scores must be ingested server-side',
      { code: 'AUTHORITY_REQUIRED' }
    );
  }

  try {
    return await getLeaderboard({
      boardKey: input?.boardKey,
      limit: input?.limit,
      viewerPlayerId: userId,
    });
  } catch (err) {
    if (err instanceof EndpointError) {
      throw err;
    }
    if (err instanceof LeaderboardError) {
      throw new EndpointError(err.message, { code: err.code });
    }
    throw err;
  }
}
