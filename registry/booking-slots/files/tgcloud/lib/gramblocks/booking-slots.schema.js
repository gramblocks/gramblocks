import { table, integer, text, index } from 'sdk/db';

/**
 * UTC-anchored booking slots with explicit capacity and open/closed lifecycle.
 */
export const gbBookingSlots = table(
  'gb_booking_slots',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    slotKey: text('slot_key').notNull().unique(),
    resourceKey: text('resource_key').notNull(),
    startsAtMs: integer('starts_at_ms').notNull(),
    endsAtMs: integer('ends_at_ms').notNull(),
    capacity: integer('capacity').notNull(),
    status: text('status').notNull().default('open'),
    createdBy: text('created_by').notNull(),
    createdAtMs: integer('created_at_ms').notNull(),
  },
  (t) => ({idx_gb_booking_slots_resource_start: index('idx_gb_booking_slots_resource_start').on(t.resourceKey, t.startsAtMs)})
);

/**
 * Slot reservations scoped by owner; active_key is NULL when released so owners can re-book.
 */
export const gbBookingReservations = table(
  'gb_booking_reservations',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    slotKey: text('slot_key').notNull(),
    ownerId: text('owner_id').notNull(),
    activeKey: text('active_key').unique(),
    status: text('status').notNull().default('active'),
    note: text('note'),
    createdAtMs: integer('created_at_ms').notNull(),
    releasedAtMs: integer('released_at_ms'),
  },
  (t) => ({
    idx_gb_booking_res_slot_status: index('idx_gb_booking_res_slot_status').on(t.slotKey, t.status),
    idx_gb_booking_res_owner_status: index('idx_gb_booking_res_owner_status').on(t.ownerId, t.status),
  })
);
