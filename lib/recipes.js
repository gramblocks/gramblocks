import { resolveBlocks } from './registry.js'
import { collectSchemaTableExports } from './schema.js'

const definitions = [
  ['starter', 'First bot', 'A private-chat welcome, reply keyboard and inline help menu.',
    ['inline-menu', 'reply-keyboard'],
    ['Use the reference bot in fixtures/starter on a fresh project, or wire its message and callback_query handlers into your existing code.', 'Run the optional sync_commands task explicitly to register the command menu. This example needs no database tables.']],
  ['community', 'Community group', 'Welcome members, moderate chat and answer recurring questions.',
    ['welcome-card', 'join-request-queue', 'warn-ladder', 'group-flood-guard', 'saved-notes', 'keyword-reply', 'reaction-tally'],
    ['Route membership and message updates to the relevant blocks.', 'Set group permissions before enabling deletion or restrictions.']],
  ['support', 'Support and triage', 'Collect requests and route them to staff.',
    ['lead-intake', 'support-desk', 'mod-report', 'scoped-rbac', 'pii-log-sanitizer'],
    ['Configure the staff forum and verify operator rights.', 'Set retention for intake fields before collecting personal data.']],
  ['stars-shop', 'Stars shop', 'Offer products, confirm payment and fulfill orders.',
    ['stars-catalog-orders', 'stars-checkout-bridge', 'stars-settlement-ledger', 'stars-entitlements', 'stars-refunds', 'inventory-sku-reservations', 'order-fulfillment-tracker'],
    ['Wire pre_checkout_query and successful_payment on the server.', 'Grant access from settlement state and reconcile refunds before delivery.']],
  ['membership', 'Paid membership', 'Manage subscriptions, paid channels and access.',
    ['stars-subscriptions', 'stars-channel-access', 'stars-refunds', 'required-channel-join', 'chat-membership-lifecycle'],
    ['Configure pricing and channel IDs on the server.', 'Verify join, renewal and refund behavior with disposable accounts before charging customers.']],
  ['mini-app', 'Mini App', 'Handle launch, navigation, preferences and RPC.',
    ['mini-app-launch-context', 'mini-app-authz', 'mini-app-rpc', 'mini-app-theme-viewport', 'mini-app-action-bars', 'mini-app-cloud-storage', 'web-app-send-data'],
    ['Use server-verified context for permissions.', 'Use keyboard sendData for small messages and RPC for authenticated server operations.']],
  ['creator', 'Publishing and media', 'Prepare posts, collect media and publish to a channel.',
    ['editorial-queue', 'operator-publish', 'media-group-collector', 'subscriber-preferences', 'paid-media-offer', 'pin-notice'],
    ['Configure staff approval and destination channels.', 'Keep drafts separate from paid publishing actions.']],
  ['operations', 'Reliable operations', 'Deduplicate updates, queue retries and inspect delivery.',
    ['update-dedup-guard', 'outbox-lease', 'outbox-dlq', 'delivery-suppression', 'runtime-config-flags', 'bot-metrics-rollup', 'user-data-retention'],
    ['Schedule worker drainage explicitly in Telegram or through an operator task.', 'Review retention policies and failed deliveries before enabling automatic cleanup.']],
]

/** Publish only recipes whose entire closure is present in this snapshot. */
export function listRecipes(blocks) {
  return definitions
    .filter(([, , , roots]) => roots.every(id => blocks.has(id)))
    .map(([id, name, description, roots, steps]) => {
      const closure = resolveBlocks(blocks, [...roots].sort())
      return {
        id, name, description, roots: [...roots], steps: [...steps],
        plan: closure.map(block => block.id),
        schemaExports: collectSchemaTableExports(closure.flatMap(block => block.files)),
      }
    })
}
