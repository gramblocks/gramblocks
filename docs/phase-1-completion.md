# Phase 1 integration

Phase 1 added twelve blocks to the founding 44-block registry. The current package and static site draw from the same 56-block snapshot.

| Area | Blocks |
| --- | --- |
| Bot | `chat-membership-lifecycle`, `command-catalog`, `conversation-form`, `start-deep-link` |
| Community | `join-captcha`, `join-request-queue`, `warn-ladder` |
| Data | `kv-ttl-store` |
| Mini App | `mini-app-launch-context` |
| Operations | `delivery-suppression`, `outbox-dlq`, `update-dedup-guard` |

The original integration is recorded in commit `c11f934`. Subsequent stabilization switched affected SQLite fixtures to the shipped schema declarations and added regression coverage for join challenges, expired-key cleanup, and Telegram update ID rollover. [Current verification](verification.md)

Phase 2 remains backlog. At takeover, 26 additional manifests were present in isolated worktrees. These are drafts outside the release snapshot. [Catalogue roadmap](catalogue-expansion.md)
