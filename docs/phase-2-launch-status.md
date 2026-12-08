# Phase 2 assigned work

All 40 jobs from the first two Phase 2 waves brought the registry to 96 blocks. Each entry has a focused test that installs it through the CLI. A follow-up added eight blocks for installable recipes. [Current catalogue](catalogue-expansion.md)

| Area | Integrated blocks |
| --- | --- |
| Operations | `ephemeral-message-gc`, `ai-tool-approval-gate`, `bot-metrics-rollup`, `job-barrier-dag`, `job-coalesce-queue` |
| Bot | `bot-profile-copy`, `copy-policy`, `button-style`, `force-reply-prompt`, `location-share` |
| Community | `cohort-attendance-checkin`, `chat-boost-perks`, `invite-link-tracker`, `channel-discussion-guard`, `anti-raid-window`, `group-flood-guard`, `dice-outcome`, `purge-range`, `mod-hygiene`, `member-restriction`, `pin-notice` |
| Data | `fsm-transition-engine`, `ai-conversation-memory`, `hmac-signed-token`, `pii-log-sanitizer` |
| Payments | `inventory-sku-reservations`, `order-fulfillment-tracker`, `license-key-pool`, `paid-media-offer` |
| Mini App | `mini-app-launch-guard`, `mini-app-dialog-prompts`, `mini-app-motion-sensors`, `mini-app-haptics`, `mini-app-action-bars`, `mini-app-browser-mock`, `mini-app-file-clipboard`, `mini-app-qr-scanner`, `mini-app-cloud-storage`, `mini-app-biometric-gate`, `mini-app-back-nav` |

The new blocks keep the existing registry format and installation paths. Stateful flows use SQLite or the existing session and outbox blocks. The HMAC block requires an injected Web Crypto provider. Native client behavior and Telegram payments still need live verification. [Verification record](verification.md)
