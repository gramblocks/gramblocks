import { db } from 'sdk';
import { sql } from 'sdk/db';

const UTC_ISO_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|\+00:00|-00:00)$/;
const KEY_RE = /^[a-zA-Z0-9:_-]{2,80}$/;

/**
 * Structured error thrown by booking-slots operations.
 */
export class BookingError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.name = 'BookingError';
    this.code = code;
  }
}

/**
 * Parse a UTC epoch millisecond integer or explicit UTC ISO-8601 timestamp string.
 * Rejects naive local timestamps and non-UTC offsets.
 * @param {number|string} value
 * @param {string} fieldName
 * @returns {number}
 */
export function parseUtcTimestampMs(value, fieldName = 'timestamp') {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new BookingError('INVALID_TIMESTAMP', `${fieldName} must be a non-negative integer UTC epoch ms`);
    }
    return value;
  }
  if (typeof value !== 'string') {
    throw new BookingError('INVALID_TIMESTAMP', `${fieldName} must be a UTC ISO string or epoch ms`);
  }
  const match = UTC_ISO_RE.exec(value);
  if (!match) {
    throw new BookingError(
      'INVALID_TIMESTAMP',
      `${fieldName} must be an explicit UTC ISO-8601 string ending in Z or +00:00`
    );
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const ms = match[7] ? Number(match[7].padEnd(3, '0')) : 0;

  const utcMs = Date.UTC(year, month - 1, day, hour, minute, second, ms);
  const check = new Date(utcMs);
  if (
    !Number.isFinite(utcMs) ||
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day ||
    check.getUTCHours() !== hour ||
    check.getUTCMinutes() !== minute ||
    check.getUTCSeconds() !== second ||
    check.getUTCMilliseconds() !== ms
  ) {
    throw new BookingError('INVALID_TIMESTAMP', `${fieldName} is not a valid calendar UTC timestamp`);
  }
  return utcMs;
}

/**
 * @param {unknown} value
 * @param {string} fieldName
 * @returns {string}
 */
function requireKey(value, fieldName) {
  if (typeof value !== 'string' || !KEY_RE.test(value)) {
    throw new BookingError('INVALID_INPUT', `${fieldName} must match ${KEY_RE}`);
  }
  return value;
}

/**
 * @param {string|number} value
 * @param {string} fieldName
 * @returns {string}
 */
function requireActorId(value, fieldName) {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new BookingError('INVALID_INPUT', `${fieldName} must be a positive integer or non-empty string`);
    }
    return String(value);
  }
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 64) {
    throw new BookingError('INVALID_INPUT', `${fieldName} must be a non-empty string up to 64 chars`);
  }
  return value.trim();
}

/**
 * @param {Record<string, unknown>} row
 */
function mapSlot(row) {
  return {
    id: Number(row.id),
    slotKey: String(row.slot_key),
    resourceKey: String(row.resource_key),
    startsAtMs: Number(row.starts_at_ms),
    startsAtUtc: new Date(Number(row.starts_at_ms)).toISOString(),
    endsAtMs: Number(row.ends_at_ms),
    endsAtUtc: new Date(Number(row.ends_at_ms)).toISOString(),
    capacity: Number(row.capacity),
    reservedCount: row.reserved_count !== undefined ? Number(row.reserved_count) : undefined,
    remainingCapacity:
      row.reserved_count !== undefined ? Math.max(0, Number(row.capacity) - Number(row.reserved_count)) : undefined,
    status: String(row.status),
    createdBy: String(row.created_by),
    createdAtMs: Number(row.created_at_ms),
  };
}

/**
 * @param {Record<string, unknown>} row
 */
function mapReservation(row) {
  return {
    id: Number(row.id),
    slotKey: String(row.slot_key),
    ownerId: String(row.owner_id),
    status: String(row.status),
    note: row.note === null || row.note === undefined ? null : String(row.note),
    createdAtMs: Number(row.created_at_ms),
    createdAtUtc: new Date(Number(row.created_at_ms)).toISOString(),
    releasedAtMs: row.released_at_ms === null || row.released_at_ms === undefined ? null : Number(row.released_at_ms),
  };
}

/**
 * Create a UTC booking slot idempotently.
 * @param {object} input
 * @param {string} input.slotKey
 * @param {string} input.resourceKey
 * @param {number|string} input.startsAtUtc
 * @param {number|string} input.endsAtUtc
 * @param {number} input.capacity
 * @param {string|number} input.createdBy
 * @param {number|string} [input.nowUtc]
 * @returns {Promise<{ created: boolean, slot: ReturnType<typeof mapSlot> }>}
 */
export async function createSlot({ slotKey, resourceKey, startsAtUtc, endsAtUtc, capacity, createdBy, nowUtc }) {
  const validSlotKey = requireKey(slotKey, 'slotKey');
  const validResourceKey = requireKey(resourceKey, 'resourceKey');
  const startsAtMs = parseUtcTimestampMs(startsAtUtc, 'startsAtUtc');
  const endsAtMs = parseUtcTimestampMs(endsAtUtc, 'endsAtUtc');
  if (endsAtMs <= startsAtMs) {
    throw new BookingError('INVALID_WINDOW', 'endsAtUtc must be strictly after startsAtUtc');
  }
  if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > 10000) {
    throw new BookingError('INVALID_CAPACITY', 'capacity must be an integer between 1 and 10000');
  }
  const creator = requireActorId(createdBy, 'createdBy');
  const nowMs = nowUtc !== undefined ? parseUtcTimestampMs(nowUtc, 'nowUtc') : Date.now();

  const insertResult = await db.run(sql`
    INSERT INTO gb_booking_slots (
      slot_key, resource_key, starts_at_ms, ends_at_ms, capacity, status, created_by, created_at_ms
    )
    VALUES (${validSlotKey}, ${validResourceKey}, ${startsAtMs}, ${endsAtMs}, ${capacity}, 'open', ${creator}, ${nowMs})
    ON CONFLICT(slot_key) DO NOTHING
    RETURNING *
  `);

  if (insertResult.rows.length === 1) {
    return { created: true, slot: mapSlot(insertResult.rows[0]) };
  }

  const existing = await db.get(sql`SELECT * FROM gb_booking_slots WHERE slot_key = ${validSlotKey}`);
  if (!existing) {
    throw new BookingError('STORAGE_ERROR', 'Failed to create or load booking slot');
  }
  if (
    existing.resource_key !== validResourceKey ||
    Number(existing.starts_at_ms) !== startsAtMs ||
    Number(existing.ends_at_ms) !== endsAtMs ||
    Number(existing.capacity) !== capacity
  ) {
    throw new BookingError('SLOT_CONFLICT', 'slotKey already exists with different slot parameters');
  }
  return { created: false, slot: mapSlot(existing) };
}

/**
 * List open future UTC slots for a resource with live remaining capacity.
 * @param {object} input
 * @param {string} input.resourceKey
 * @param {number|string} [input.fromUtc]
 * @param {number} [input.limit=20]
 * @returns {Promise<Array<ReturnType<typeof mapSlot>>>}
 */
export async function listOpenSlots({ resourceKey, fromUtc, limit = 20 }) {
  const validResourceKey = requireKey(resourceKey, 'resourceKey');
  const fromMs = fromUtc !== undefined ? parseUtcTimestampMs(fromUtc, 'fromUtc') : Date.now();
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new BookingError('INVALID_LIMIT', 'limit must be an integer between 1 and 100');
  }

  const rows = await db.all(sql`
    SELECT
      s.*,
      (
        SELECT COUNT(*)
        FROM gb_booking_reservations r
        WHERE r.slot_key = s.slot_key AND r.status = 'active'
      ) AS reserved_count
    FROM gb_booking_slots s
    WHERE s.resource_key = ${validResourceKey}
      AND s.status = 'open'
      AND s.starts_at_ms > ${fromMs}
    ORDER BY s.starts_at_ms ASC, s.id ASC
    LIMIT ${limit}
  `);

  return rows.map(mapSlot);
}

/**
 * Atomically reserve a single seat in an open future UTC slot.
 * Enforces capacity and one active reservation per owner in a single conditional SQL statement.
 * @param {object} input
 * @param {string} input.slotKey
 * @param {string|number} input.ownerId
 * @param {string|null} [input.note=null]
 * @param {number|string} [input.nowUtc]
 * @returns {Promise<{ reserved: boolean, duplicate: boolean, reservation: ReturnType<typeof mapReservation> }>}
 */
export async function reserveSlot({ slotKey, ownerId, note = null, nowUtc }) {
  const validSlotKey = requireKey(slotKey, 'slotKey');
  const owner = requireActorId(ownerId, 'ownerId');
  const nowMs = nowUtc !== undefined ? parseUtcTimestampMs(nowUtc, 'nowUtc') : Date.now();
  let cleanNote = null;
  if (note !== null && note !== undefined) {
    if (typeof note !== 'string') {
      throw new BookingError('INVALID_INPUT', 'note must be a string');
    }
    const trimmed = note.trim();
    if (trimmed.length > 200) {
      throw new BookingError('INVALID_INPUT', 'note must be 200 characters or fewer');
    }
    cleanNote = trimmed.length > 0 ? trimmed : null;
  }

  const activeKey = `${validSlotKey}::${owner}`;
  const insertResult = await db.run(sql`
    INSERT INTO gb_booking_reservations (
      slot_key, owner_id, active_key, status, note, created_at_ms
    )
    SELECT
      s.slot_key, ${owner}, ${activeKey}, 'active', ${cleanNote}, ${nowMs}
    FROM gb_booking_slots s
    WHERE s.slot_key = ${validSlotKey}
      AND s.status = 'open'
      AND s.starts_at_ms > ${nowMs}
      AND (
        SELECT COUNT(*)
        FROM gb_booking_reservations r
        WHERE r.slot_key = s.slot_key AND r.status = 'active'
      ) < s.capacity
    ON CONFLICT(active_key) DO NOTHING
    RETURNING *
  `);

  if (insertResult.rows.length === 1) {
    return {
      reserved: true,
      duplicate: false,
      reservation: mapReservation(insertResult.rows[0]),
    };
  }

  const existingActive = await db.get(sql`
    SELECT * FROM gb_booking_reservations WHERE active_key = ${activeKey}
  `);
  if (existingActive) {
    return {
      reserved: false,
      duplicate: true,
      reservation: mapReservation(existingActive),
    };
  }

  const slot = await db.get(sql`
    SELECT
      s.*,
      (
        SELECT COUNT(*)
        FROM gb_booking_reservations r
        WHERE r.slot_key = s.slot_key AND r.status = 'active'
      ) AS reserved_count
    FROM gb_booking_slots s
    WHERE s.slot_key = ${validSlotKey}
  `);
  if (!slot) {
    throw new BookingError('SLOT_NOT_FOUND', `Slot ${validSlotKey} does not exist`);
  }
  if (slot.status !== 'open') {
    throw new BookingError('SLOT_CLOSED', `Slot ${validSlotKey} is closed`);
  }
  if (Number(slot.starts_at_ms) <= nowMs) {
    throw new BookingError('SLOT_EXPIRED', `Slot ${validSlotKey} has already started`);
  }
  throw new BookingError('SLOT_FULL', `Slot ${validSlotKey} has no remaining capacity`);
}

/**
 * Release an existing active reservation. Only the reservation owner may release it.
 * @param {object} input
 * @param {number} [input.reservationId]
 * @param {string} [input.slotKey]
 * @param {string|number} input.ownerId
 * @param {number|string} [input.nowUtc]
 * @returns {Promise<{ released: boolean, alreadyReleased: boolean, reservation: ReturnType<typeof mapReservation> }>}
 */
export async function releaseReservation({ reservationId, slotKey, ownerId, nowUtc }) {
  const owner = requireActorId(ownerId, 'ownerId');
  const nowMs = nowUtc !== undefined ? parseUtcTimestampMs(nowUtc, 'nowUtc') : Date.now();
  const hasId = reservationId !== undefined && reservationId !== null;
  const hasSlotKey = slotKey !== undefined && slotKey !== null;

  if (!hasId && !hasSlotKey) {
    throw new BookingError('INVALID_INPUT', 'Either reservationId or slotKey is required');
  }
  if (hasId && (!Number.isSafeInteger(reservationId) || reservationId <= 0)) {
    throw new BookingError('INVALID_INPUT', 'reservationId must be a positive integer');
  }
  const validSlotKey = hasSlotKey ? requireKey(slotKey, 'slotKey') : null;

  let updateResult;
  if (hasId && validSlotKey) {
    updateResult = await db.run(sql`
      UPDATE gb_booking_reservations
      SET status = 'released', active_key = NULL, released_at_ms = ${nowMs}
      WHERE id = ${reservationId}
        AND owner_id = ${owner}
        AND slot_key = ${validSlotKey}
        AND status = 'active'
      RETURNING *
    `);
  } else if (hasId) {
    updateResult = await db.run(sql`
      UPDATE gb_booking_reservations
      SET status = 'released', active_key = NULL, released_at_ms = ${nowMs}
      WHERE id = ${reservationId}
        AND owner_id = ${owner}
        AND status = 'active'
      RETURNING *
    `);
  } else {
    updateResult = await db.run(sql`
      UPDATE gb_booking_reservations
      SET status = 'released', active_key = NULL, released_at_ms = ${nowMs}
      WHERE slot_key = ${validSlotKey}
        AND owner_id = ${owner}
        AND status = 'active'
      RETURNING *
    `);
  }

  if (updateResult.rows.length === 1) {
    return {
      released: true,
      alreadyReleased: false,
      reservation: mapReservation(updateResult.rows[0]),
    };
  }

  if (hasId) {
    const existing = await db.get(sql`SELECT * FROM gb_booking_reservations WHERE id = ${reservationId}`);
    if (!existing) {
      throw new BookingError('RESERVATION_NOT_FOUND', `Reservation ${reservationId} does not exist`);
    }
    if (existing.owner_id !== owner) {
      throw new BookingError('FORBIDDEN', 'Only the reservation owner can release this reservation');
    }
    if (validSlotKey && existing.slot_key !== validSlotKey) {
      throw new BookingError('RESERVATION_NOT_FOUND', 'Reservation does not match the provided slotKey');
    }
    return {
      released: false,
      alreadyReleased: true,
      reservation: mapReservation(existing),
    };
  }

  const existingBySlot = await db.get(sql`
    SELECT * FROM gb_booking_reservations
    WHERE slot_key = ${validSlotKey} AND owner_id = ${owner}
    ORDER BY id DESC
    LIMIT 1
  `);
  if (!existingBySlot) {
    throw new BookingError('RESERVATION_NOT_FOUND', `No reservation found for owner on slot ${validSlotKey}`);
  }
  return {
    released: false,
    alreadyReleased: true,
    reservation: mapReservation(existingBySlot),
  };
}

/**
 * Close a slot so no new reservations can be accepted. Only the slot creator may close it.
 * @param {object} input
 * @param {string} input.slotKey
 * @param {string|number} input.actorId
 * @returns {Promise<ReturnType<typeof mapSlot>>}
 */
export async function closeSlot({ slotKey, actorId }) {
  const validSlotKey = requireKey(slotKey, 'slotKey');
  const actor = requireActorId(actorId, 'actorId');

  const updateResult = await db.run(sql`
    UPDATE gb_booking_slots
    SET status = 'closed'
    WHERE slot_key = ${validSlotKey} AND created_by = ${actor}
    RETURNING *
  `);

  if (updateResult.rows.length === 1) {
    return mapSlot(updateResult.rows[0]);
  }

  const existing = await db.get(sql`SELECT * FROM gb_booking_slots WHERE slot_key = ${validSlotKey}`);
  if (!existing) {
    throw new BookingError('SLOT_NOT_FOUND', `Slot ${validSlotKey} does not exist`);
  }
  throw new BookingError('FORBIDDEN', 'Only the slot creator can close this slot');
}
