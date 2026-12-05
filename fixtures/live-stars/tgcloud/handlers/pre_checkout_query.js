import { api } from 'sdk';
import { catalog } from '../lib/live_stars.js';
import { isAllowlistedTestUser } from '../lib/gramblocks/live_allowlist.js';
import { handlePreCheckoutQuery } from '../lib/gramblocks/stars_checkout.js';

export default async function preCheckout(query) {
  if (!isAllowlistedTestUser(query?.from?.id)) {
    return api.answerPreCheckoutQuery({
      pre_checkout_query_id: query.id,
      ok: false,
      error_message: 'This disposable Stars test is invite-only.',
    });
  }
  return handlePreCheckoutQuery(query, { catalog });
}
