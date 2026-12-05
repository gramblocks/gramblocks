import { table, integer, text, index } from 'sdk/db';

/**
 * Opt-in subscriber contact preferences keyed by (topic, user_id), with minimal metadata.
 */
export const gbSubscriberPreferences = table(
  'gb_subscriber_preferences',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    userId: text('user_id').notNull(),
    topic: text('topic').notNull(),
    prefKey: text('pref_key').notNull().unique(),
    optedIn: integer('opted_in').notNull(),
    consentSource: text('consent_source').notNull(),
    updatedAtMs: integer('updated_at_ms').notNull(),
  },
  (t) => ({
    idx_gb_sub_prefs_topic_optin_id: index('idx_gb_sub_prefs_topic_optin_id').on(t.topic, t.optedIn, t.id),
    idx_gb_sub_prefs_user: index('idx_gb_sub_prefs_user').on(t.userId),
  })
);
