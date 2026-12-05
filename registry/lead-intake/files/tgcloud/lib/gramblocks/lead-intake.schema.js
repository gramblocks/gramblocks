import { table, integer, text, index } from 'sdk/db';

/**
 * Privacy-scoped lead intake records; omits Telegram profile metadata and enforces idempotency per campaign.
 */
export const gbLeadSubmissions = table(
  'gb_lead_submissions',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    campaignKey: text('campaign_key').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    scopeKey: text('scope_key').notNull().unique(),
    actorId: text('actor_id').notNull(),
    topic: text('topic').notNull(),
    message: text('message').notNull(),
    contactChannel: text('contact_channel'),
    consentRecorded: integer('consent_recorded').notNull(),
    payloadFingerprint: text('payload_fingerprint').notNull(),
    status: text('status').notNull().default('received'),
    createdAtMs: integer('created_at_ms').notNull(),
  },
  (t) => ({
    idx_gb_leads_actor_created: index('idx_gb_leads_actor_created').on(t.actorId, t.createdAtMs),
    idx_gb_leads_campaign_created: index('idx_gb_leads_campaign_created').on(t.campaignKey, t.createdAtMs),
  })
);
