# Phase 1 integration

Phase 1 added twelve blocks to the founding 44-block registry. That brought the catalogue to 56 blocks.

| Area | Blocks |
| --- | --- |
| Bot | `chat-membership-lifecycle`, `command-catalog`, `conversation-form`, `start-deep-link` |
| Community | `join-captcha`, `join-request-queue`, `warn-ladder` |
| Data | `kv-ttl-store` |
| Mini App | `mini-app-launch-context` |
| Operations | `delivery-suppression`, `outbox-dlq`, `update-dedup-guard` |

The original integration is recorded in commit `c11f934`. Subsequent stabilization switched affected SQLite fixtures to the shipped schema declarations and added regression coverage for join challenges, expired-key cleanup, and Telegram update ID rollover. [Current verification](verification.md)

The first two Phase 2 waves subsequently added 40 blocks. [Phase 2 integration](phase-2-launch-status.md)
