# Catalogue expansion

The install contract stays `schemaVersion: 1`. Categories stay `bot`, `mini-app`, `payments`, `data`, `community`, and `operations`. `block.json` does not gain keys in this pass. [catalogue-candidates.json](catalogue-candidates.json) is the inventory. Counts below are taken from that file.

The catalogue contains **104** installable blocks. Phase 1 added twelve. Phase 2 has added 48, including eight added for the installable recipes. The original inventory and its research counts remain available in [catalogue-candidates.json](catalogue-candidates.json). `registry/` reflects what ships, and [verification.md](verification.md) records the evidence. The remaining 74 Phase 2 candidates and 55 Phase 3 candidates are backlog. [Assigned Phase 2 work](phase-2-launch-status.md)

| | Count |
| --- | ---: |
| Founding catalogue | 44 |
| Phase 1 integrated | 12 |
| Phase 2 integrated | 48 |
| Installable total | 104 |
| Phase 2 backlog | 74 |
| Phase 3 (host, provider, or verify-first) | 55 |

The shipped catalogue has 28 community, 19 Mini App, 19 bot, 16 operations, 12 payments, and 10 data blocks. In the founding candidate inventory, 112 entries are workflows, 65 are primitives, and 12 are adapters.

A job count counts a record once per job, so the sum is larger than 189. The largest candidate jobs are messaging 36, payments 29, client-shell 23, access 16, and reliability 13. Three jobs are proposed for the future catalogue index only: `education` (5), `collaboration` (6), and `automation` (9). They are not CLI categories.

`planned` means the behavior can be written and tested with SQLite and a fake Bot API. `verify-first` means this repository has not shown the method or update on `sdk/api`, or the block moves Stars or gifts. `native` runs in the isolate. `host-triggered` stores rows and waits for an external `tgcloud run`. `provider` needs an operator HTTPS service. `deps` are the earliest blocks that must already be installed. `peers` are related and are not an install dependency.

## Claims checked against the current blocks and the Bot API

### Stars use one price line

[sendInvoice](https://core.telegram.org/bots/api#sendinvoice) and [createInvoiceLink](https://core.telegram.org/bots/api#createinvoicelink) require `prices` to contain exactly one item when `currency` is `XTR`. `provider_token` is empty. `max_tip_amount` is not supported for Stars, so `suggested_tip_amounts` cannot be sent either. Shipping and contact fields are ignored for Stars. [stars-catalog-orders](../registry/stars-catalog-orders/files/tgcloud/lib/gramblocks/stars_orders.js) already sends one `LabeledPrice`.

`shopping-cart-checkout` collapses a server-priced cart to that one integer. It does not emit a price breakdown. `creator-tip-jar` is a set of discrete one-line SKUs. `promo-discount-codes` recomputes the integer on the server.

Subscription invoices stay on the rule already in this repo and in [createInvoiceLink](https://core.telegram.org/bots/api#createinvoicelink): `subscription_period` is `2592000`, and the price is an integer from 1 to 10000 Stars. `stars-subscription-tiers` ranks SKUs inside that rule. It does not add a custom billing interval.

Paid media is a different ceiling. [sendPaidMedia](https://core.telegram.org/bots/api#sendpaidmedia) takes `star_count` from 1 to 25000. The commerce note that rejected values above 10000 is stale and is not copied. A channel send credits the channel. `purchased_paid_media` is a separate update with no pre-checkout, which is why offer and purchase are two blocks.

`refundStarPayment` remains a full refund. The eight payment blocks have not handled `BotSubscriptionUpdated` (14 July 2026). That event is `subscription-period-event`, verify-first, and it does not change the 30-day period. Fiat `provider_token` invoices and shipping are rejected. Digital goods inside bots and Mini Apps stay on Stars ([Stars guide](https://core.telegram.org/bots/payments-stars), [developer terms](https://telegram.org/tos/bot-developers)).

Stars workflows have local and emulated coverage. The live runbook remains pending.

### Scheduled execution

Telegram Serverless added native background tasks and cron schedules on December 8, 2026. The existing [outbox lease](../registry/outbox-lease/block.json) still relies on an application-supplied trigger. Reassess the backlog's host-triggered candidates against native tasks and schedules before implementing them. [Telegram Serverless tasks and schedules](https://core.telegram.org/bots/serverless/#tasks)

`scheduled-drain` is the one authenticated drain. `cron-drain-bridge` and `cron-dispatch-contract` are aliases of it. The drain has a time budget and returns a cursor. It does not register a cron. `consent-broadcast`, `scheduled-publish`, `reminder-outbox`, `chunked-batch-runner`, and `feed-poller-cursor` enqueue work for that wake. Holds, captcha deadlines, energy regen, presence, and TTL caches expire on the next read or write.

### Shared chat context is not membership or login

[WebAppInitData](https://core.telegram.org/bots/webapps#webappinitdata) is empty when the Mini App opens from a keyboard button or from inline mode. `chat_instance` is an opaque id for the chat, and only for a direct-link launch. It is not a user id, not a chat id, and not a member list. `getChatMember` needs a chat id the direct-link payload does not carry. Attachment-menu `chat` is a separate, restricted launch and is not a catalogue block.

`mini-app-launch-context` parses that launch, including a missing user. `mini-app-authz` stays fail-closed when `ctx.initData.user` is missing. `collaborative-room` writes only for a verified user. A direct-link `chat_instance` may label the room. It does not admit anyone.

On this platform Telegram verifies initData before the endpoint. [mini-app-authz](../registry/mini-app-authz/files/tgcloud/lib/gramblocks/mini-app-authz.js) already says so. A second HMAC would need the bot token, which the isolate does not expose. `auth_date` has no official maximum age. Public write-ups disagree between about one hour and about one day, and this repo has no live invoice session long enough to test either. `initdata-replay-freshness` and `mini-app-step-up-auth` are rejected. `hmac-signed-token` signs values the bot creates. BiometricManager and CloudStorage stay device features.

Keyboard `sendData` is `web-app-send-data`. A contact counts only when `message.contact.user_id` is the sender. A client `sent` or `allowed` callback is not that check.

### SDK methods and live verification

`npm test` and the Stars duck cover the methods the current blocks call, including `getStarTransactions`. They do not cover Bot API 9.0–10.5 surfaces such as `sendChecklist`, `sendRichMessage`, `sendMessageDraft`, `setMySettings`, `answerGuestQuery`, business gift and star transfers, or widget queries. [docs/verification.md](verification.md) records live execution as still open. [docs/live-verification.md](live-verification.md) says `tgcloud run --ctx` is synthetic identity. Only a real `Serverless.call` checks Telegram's init-data verification.

A verify-first block waits for a fixture that names the method, then for the disposable-bot procedure. Emulation does not award `live`. Gift sends and business star transfers also wait for an explicit spend budget. `command-catalog` calls `setMyCommands` only. `bot-settings-snapshot` is the verify-first home for `setMySettings`.

`callback-router` already exposes `inline_message_id`. Add coverage for message-free callbacks and verify chat-bound routes deny access when a chat ID is unavailable. `poll-vote-tracker` still stores one latest non-anonymous vote until `poll-revision` is proven against Bot API 9.6. The non-origin Mini App lock of 20 July 2026 is `mini-app-origin-guard` and has not been live-checked.

Ed25519 for `ton_proof` is unproven in the isolate. `ton-proof-verifier` may use a pure-JS fallback or an operator RPC, and it is not a Stars bypass. `mini-app-ton-connect` stays a wallet session UI.

## Names reconciled

One-to-one renames live in each candidate's `aka` array (59 aliases). The splits below are the cases where one proposal became two or more blocks:

| Proposal | Canonical |
| --- | --- |
| `conversation-wizard` | `conversation-form` |
| `join-request-gate`, `join-request-gatekeeper` | `join-request-queue` |
| `consent-broadcast-campaign` | `consent-broadcast` |
| `bot-chat-lifecycle` | `chat-membership-lifecycle` |
| `bot-command-menus`, `command-scope-sync`, `menu-button-state` | `command-catalog` |
| `deep-link-router` | `start-deep-link` |
| `paid-media-ppv`, `paid-media-unlock` | `paid-media-offer`, `paid-media-purchase` |
| `mini-app-chrome`, `mini-app-chrome-lifecycle` | `mini-app-action-bars`, `mini-app-back-nav`, `mini-app-fullscreen-layout` |
| `shared-chat-context` | `mini-app-launch-context`, `collaborative-room` |
| `cron-drain-bridge`, `cron-dispatch-contract` | `scheduled-drain` |
| `chat-notes-filters` | `saved-notes`, `keyword-reply` |
| `stars-gifts-catalog`, `stars-gifts-rewards` | `gift-send-record`, `premium-gift-record`, plus balance and business inventory |
| `quiz-assessment-grader`, `quiz-author`, `quiz-attempt-limit` | `quiz-assessment` |
| `course-module-drip`, `cohort-unlock` | `lesson-progress` |

`subscriber-preferences` does not gain a broadcast alias. `referral-attribution` does not gain a commission alias. `inline-menu` does not answer inline queries. `persistent-rate-limit` does not mute a group. `required-channel-join` does not approve a join request. `mod-locks` does not welcome, captcha, or warn.

The seven rejected proposals are `physical-shipping-checkout`, `fiat-webhook-reconciler`, `initdata-replay-freshness` (also proposed as `mini-app-step-up-auth`), `moderation-action-log`, `message-kind-classifier`, `passport-pack`, and `attachment-menu-launch`.

## Phase 1

Twelve blocks landed on `main`. Their manifests record local and emulated evidence per block. The table retains the original acceptance criteria. [Phase 1 verification](phase-1-completion.md)

| Id | Earliest dependencies | Behavioral check |
| --- | --- | --- |
| `conversation-form` | `optimistic-session`, `callback-router` | A stale step callback is rejected. Two chats for one user stay isolated. Cancel and TTL clear the step. Bad input does not advance. |
| `command-catalog` | — | More than 100 commands, a short command name, or a bad description is rejected. A repeat sync does not call the API when the payload is unchanged. `setMySettings` is not called. |
| `start-deep-link` | `idempotency-lease` | A payload that fits in 64 bytes is parsed. A longer workflow stores an opaque token. Replay of a single-use token fails. Mini App `start_param` and first-touch referral stay on their own blocks. |
| `chat-membership-lifecycle` | — | An older `my_chat_member` does not overwrite a newer status. Private `kicked` is stored as blocked. |
| `delivery-suppression` | `chat-membership-lifecycle`, `bot-api-retry` | Blocked, deactivated, and chat-not-found become a row that a later outbox send skips. A 429 stays a retry. |
| `join-request-queue` | `admin-acl`, `callback-router`, `idempotency-lease` | Duplicate requests make one pending row. Two moderator decisions produce one winner. A non-admin is refused. An API failure stays `outcome_unknown`. |
| `join-captcha` | `admin-acl`, `callback-router` | Duplicate join updates make one challenge. Another user's button is refused. If `restrictChatMember` fails, the user is not treated as admitted. Expiry is decided on a later update. |
| `warn-ladder` | `admin-acl`, `operation-journal` | A non-admin cannot warn. A chat admin is not a target. Two warnings that cross the threshold punish once. |
| `kv-ttl-store` | — | An expired key disappears on the next read. Two scopes with the same key do not collide. |
| `outbox-dlq` | `outbox-lease` | A row that passes its retry cap is quarantined. Requeue is explicit. |
| `update-dedup-guard` | — | A repeated `update_id` does not trigger concurrent work. An interrupted claim can recover. Distinct out-of-order updates still reach their handlers. |
| `mini-app-launch-context` | `mini-app-start-param` | Empty initData leaves the user and launch source unknown and does not pass `mini-app-authz`. `chat_instance` labels a room without granting membership. |

`update-kind-router` is phase 2 and should land before any new update kind, so a missing handler file is a test failure instead of a dropped update.

## Starter assemblies

An assembly is a reading order. Installing it still uses each block's own `deps`.

| Assembly | Start with | Add while building the job |
| --- | --- | --- |
| First bot | Phase 1 `command-catalog`, `start-deep-link`, `conversation-form`, `chat-membership-lifecycle`, `delivery-suppression`, plus `callback-router`, `html-format`, `inline-menu`, `locale-catalog`, `optimistic-session`, `lead-intake` | `reply-keyboard`, `force-reply-prompt`, `web-app-send-data` |
| Group bot | Phase 1 `join-captcha`, `warn-ladder`, `join-request-queue`, plus `mod-locks`, `mod-blocklist`, `admin-acl` | `welcome-card`, `group-flood-guard`, `anti-raid-window`, `saved-notes`, `keyword-reply`, `mod-hygiene` |
| Stars shop | The current Stars blocks through `stars-refunds` | `inventory-sku-reservations`, `shopping-cart-checkout`, `promo-discount-codes`, `digital-asset-locker`, `license-key-pool` |
| Creator desk | `editorial-queue`, `operator-publish`, `media-intake`, `media-group-collector`, `subscriber-preferences` | `paid-media-offer`, `paid-media-purchase`. Broadcast waits on `delivery-suppression` and `scheduled-drain`. |
| Course | `poll-vote-tracker` for raw votes | `quiz-assessment`, `lesson-progress`, `homework-review-queue`, `completion-certificate-issuer`, `cohort-attendance-checkin` |
| Turn-based game | `game-leaderboard` | `game-session-nonce`, `turn-room`, `matchmaking-lobby`, `virtual-energy-bucket`, `dice-outcome`. A twitch socket is `realtime-relay-ticket` and names an external relay. |
| Shared Mini App | `mini-app-authz`, `mini-app-rpc`, phase 1 `mini-app-launch-context` | `collaborative-room`, `room-delta-feed`, `mini-app-adaptive-poller` |
| Support queue | `support-desk`, `admin-acl` | `support-triage`, `support-macros` |

Business read and value movement stay in phase 3 as verify-first. The read path is `business-connection`, `business-rights-gate`, and `business-inbox`. Transfers are separate blocks with the same charge idempotency bar as refunds.

AI stays on `outbound-json-client` and `usage-quota`: `ai-provider-adapter` and `ai-conversation-memory` are phase 2 and bounded to one isolate call. `draft-reply` waits until `sendMessageDraft` is in a fixture. Long audio uses `async-media-pipeline`.

## Later phases

Phase 2 covers: group tools beyond captcha and warns, Mini App chrome and storage, the Stars shop extensions, course and turn-based play, staff triage, and the data primitives (`fsm-transition-engine`, `scoped-rbac`, `hmac-signed-token`, `watermark-cursor`, and the queue helpers). Framework adapters are plain `.js` that import React, Vue, or Svelte as peers. The registry still accepts only `.js`.

Phase 3 planned work is the host and provider edge:

- Host-triggered: `consent-broadcast`, `scheduled-drain`, `scheduled-publish`, `reminder-outbox`, `chunked-batch-runner`, `feed-poller-cursor`.
- Provider: `file-delivery-bridge`, `async-media-pipeline`, `ai-voice-transcriber`, `crm-sheet-sync`, `cas-join-screen`, `realtime-relay-ticket`, `inbound-webhook-inbox`, `oauth-pkce-broker`.

The other 41 phase-3 records are verify-first. Implement one only after its method appears in a fixture. Gift and business transfer blocks also need a spend decision. The full id list, aliases, sources, and notes are in the JSON.

Every new `gb_` table has to be named in the caller's retention list. `user-data-retention` only deletes tables it is given.

## Catalogue discovery

The site substring search already misses `force join`, `precheckout`, `init data`, `broadcast`, and `gdpr`, and the token `ton` hits `stars-subscriptions` because `subscriptions` contains those letters. At 44 rows that is a miss. At 233 it hides the shelf. The install snapshot stays the file-bearing `registry.json`. Discovery becomes a second artifact, `catalogue-index.json`, with no file bodies.

Keep the six categories as the install shelf and the primary navigation shelf, Payments first. Add catalogue-only fields, stripped from the snapshot so schemaVersion stays 1:

- **Role:** `primitive` or `product`.
- **Job:** one to three values from the closed list in the JSON `facets.job` array. The three proposed jobs wait until a sidecar exists. They do not change `gramblocks list --category`.
- **Surface:** `server`, `endpoint`, `browser`, `schema`, taken from the file tree.
- **Aliases:** whole tokens after lowercasing. An alias has to name something the block does. `broadcast` matches nothing until `consent-broadcast` exists.
- **Peers:** related ids that must not be installed automatically. `dependencies` remain the install closure.
- **Signals:** `updates`, `authority` (`server` or `client-advisory`), `storage` (`none` or `sqlite`). Scope sentences state boundaries and are indexed so a negative phrase does not rank as a capability.

Within one facet, any selected value matches. Across facets, every selected facet matches. The query string can carry `q`, `category`, `job`, `surface`, `role`, and `tier`.

1. **Index only.** Sidecars for the current 44. `registry.json` bytes stay put. `list --category payments` still returns the same eight ids. `ton` hits only `mini-app-ton-connect`. `broadcast` hits nothing.
2. **Site reads the index.** Static HTML stays grouped and complete with JavaScript off. Filters run from the index. A shared URL restores the facets.
3. **Allow the new keys on the manifest and strip them from the snapshot.** Unknown keys still fail validation. schemaVersion stays 1.
4. **Scale fixture.** Two hundred synthetic index rows, not shipped blocks. Measure index size, homepage weight, and filter time before treating any budget as a result. The unverified targets from the site research were an index under 80KB raw and 25KB gzip, a homepage under 250KB with no source inlined, and a 200-row filter under 16ms on the machine already used for the CLI benchmark.
5. **Agent query.** `list --query` uses the site tokenizer and still omits file bodies.

Add a CLI category only after a shelf is past about 25 entries and the job facet is no longer enough. Existing category ids stay. The candidate shelves above are already past that size. The job facet is what keeps them on the current six categories.

## Evidence and checks

Sources for each candidate are HTTPS links on the record, mostly [Bot API](https://core.telegram.org/bots/api), [changelog](https://core.telegram.org/bots/api-changelog), [Mini Apps](https://core.telegram.org/bots/webapps), [Serverless](https://core.telegram.org/bots/serverless), and the Stars invoice pages cited above. The six research reports supplied the demand map. This pass re-checked the Stars price rules, the empty-initData launch rules, and the repo's live and fixture gaps. It did not call Telegram, spend Stars, or use service credentials.

Public write-ups that changed the launch and suppression decisions:

- [What a Telegram Mini App can actually see](https://dev.to/giftclub/what-a-telegram-mini-app-can-actually-see-and-how-to-verify-it-31nl) — `user` is optional, and keyboard and inline launches have empty init data.
- [A Mini App shop on an existing store](https://dev.to/chatnsell/how-we-built-a-telegram-mini-app-shop-on-top-of-an-existing-store-7i4) — blocked and chat-not-found become a stored flag that later jobs read.
- [A resilient Telegram bot](https://dev.to/titanhold/building-a-resilient-telegram-bot-in-python-idempotent-updates-sqlite-job-queue-retries-5ha) — 429 uses `retry_after`. A 403 block is terminal.
- [One inline button for a whole chat](https://dev.to/vibe_seeker/one-inline-button-for-everyone-parameters-authentication-and-callbacks-in-a-telegram-mini-app-9ef) — one shared `startapp` plus a personal token. The same post's one-hour initData window disagrees with the shop post's longer window. That disagreement is why no max-age block was added.

The inventory was checked after it was generated: 44 existing ids, 189 unique candidate ids matching the id pattern, 243 dependency references and every peer reference resolve to an existing block or a candidate, aliases do not collide with ids, the dependency graph has no cycle, and every phase-1 dependency is an existing block or another phase-1 block. Rejected and superseded ids are outside the candidate set.
