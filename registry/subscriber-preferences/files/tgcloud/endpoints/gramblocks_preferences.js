import { EndpointError } from 'sdk';
import {
  PreferencesError,
  getUserPreferences,
  setPreference,
  withdrawAll,
} from '../lib/gramblocks/subscriber-preferences.js';

/**
 * Mini App endpoint allowing an authenticated Telegram user to view or update only their own topic opt-ins.
 * @param {object} input
 * @param {'list'|'set'|'withdraw_all'} input.action
 * @param {string} [input.topic]
 * @param {boolean} [input.optedIn]
 * @param {{ initData?: { user?: { id?: number|string } } }} ctx
 */
export default async function (input, ctx) {
  const userId = ctx?.initData?.user?.id;
  if (userId === undefined || userId === null) {
    throw new EndpointError('Authenticated Telegram user is required', { code: 'UNAUTHORIZED' });
  }

  try {
    if (input?.action === 'list') {
      return { preferences: await getUserPreferences({ userId }) };
    }
    if (input?.action === 'set') {
      return {
        preference: await setPreference({
          userId,
          topic: input.topic,
          optedIn: input.optedIn,
          consentSource: 'mini_app',
        }),
      };
    }
    if (input?.action === 'withdraw_all') {
      return await withdrawAll({ userId });
    }
    throw new EndpointError('Unsupported preferences action', { code: 'INVALID_ACTION' });
  } catch (err) {
    if (err instanceof EndpointError) {
      throw err;
    }
    if (err instanceof PreferencesError) {
      throw new EndpointError(err.message, { code: err.code });
    }
    throw err;
  }
}
