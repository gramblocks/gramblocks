import { EndpointError } from 'sdk';
import {
  BookingError,
  listOpenSlots,
  reserveSlot,
  releaseReservation,
} from '../lib/gramblocks/booking-slots.js';

/**
 * Mini App endpoint for listing open UTC slots and managing the caller's own reservations.
 * Owner identity is taken strictly from verified ctx.initData.user.id.
 * @param {object} input
 * @param {'list'|'reserve'|'release'} input.action
 * @param {string} [input.resourceKey]
 * @param {string} [input.slotKey]
 * @param {number} [input.reservationId]
 * @param {string|null} [input.note]
 * @param {number} [input.limit]
 * @param {{ initData?: { user?: { id?: number|string } } }} ctx
 */
export default async function (input, ctx) {
  const userId = ctx?.initData?.user?.id;
  if (userId === undefined || userId === null) {
    throw new EndpointError('Authenticated Telegram user is required', { code: 'UNAUTHORIZED' });
  }

  try {
    if (input?.action === 'list') {
      return {
        slots: await listOpenSlots({
          resourceKey: input.resourceKey,
          limit: input.limit,
        }),
      };
    }
    if (input?.action === 'reserve') {
      return await reserveSlot({
        slotKey: input.slotKey,
        ownerId: userId,
        note: input.note ?? null,
      });
    }
    if (input?.action === 'release') {
      return await releaseReservation({
        reservationId: input.reservationId,
        slotKey: input.slotKey,
        ownerId: userId,
      });
    }
    throw new EndpointError('Unsupported booking action', { code: 'INVALID_ACTION' });
  } catch (err) {
    if (err instanceof EndpointError) {
      throw err;
    }
    if (err instanceof BookingError) {
      throw new EndpointError(err.message, { code: err.code });
    }
    throw err;
  }
}
