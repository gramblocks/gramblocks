# Live Telegram verification

Use a new disposable bot with an empty database. The baseline and additive fixture exercises the real CLI and SQLite runtime. Its Mini App exercises Telegram-verified identity. The Stars workflow has a separate setup and evidence trail.

## Access and manual actions

Open the BotFather Mini App with **Open**, select your disposable bot, and look for **Serverless**. If it shows **Get access to Serverless**, request access and wait for Telegram to grant it. Once you can enable Serverless, open **CLI Access → Access token**. Telegram's setup guide starts at the enablement step. A developer walkthrough documents the access request shown to accounts awaiting access. [Telegram Serverless setup](https://core.telegram.org/bots/serverless/#getting-started) · [Reported BotFather access flow](https://hackernoon.com/telegram-can-host-your-bot-should-you-give-up-your-vps#how-to-try-it)

Live runtime verification depends on a Serverless-enabled bot with CLI Access. If the menu is absent or the request is pending, continue with local verification until access is available.

| Test stage | Maintainer access and actions |
| --- | --- |
| Module smoke | Create a disposable bot in @BotFather, enable Serverless, and provide the bot username and the **CLI Access** token from the bot's Serverless menu. Enter the token through the private secret prompt or set `TGCLOUD_TOKEN` locally. |
| Deployment and migration | Authorize `push` and additive migrations on that bot. `push` mirrors the local module space and removes previously deployed modules that are absent. |
| Mini App authentication | Set the bot's Mini App URL in @BotFather to the HTTPS address printed by `push`. Open the app from inside Telegram with one allowlisted test account and one separate account outside the list. Supply the numeric ID of the allowlisted account. The CLI token covers deployment and DB checks. |
| Community workflows | Use a disposable forum supergroup and a member account. Grant the bot the specific forum or moderation permissions for the scenario. Use a separate disposable channel with `can_invite_users` for paid channel links. |
| Stars | Use a payer, a separate operator for refunds and support, and disposable products. First confirm Serverless availability on Telegram's dedicated test environment. If testing on regular Telegram, obtain explicit approval for a Stars budget and refund plan before sending any payable link. |

The CLI Access token starts with `app<id>:`. Telegram Serverless provides the Bot API client through `sdk` and handles Bot API authentication. Use a separate Bot API token only for an explicitly scoped classic Bot API test. Keep Telegram credentials and raw Mini App init data out of Git, logs, and screenshots. [Telegram Serverless authentication](https://core.telegram.org/bots/serverless/#authentication) · [Telegram Bot API test environment](https://core.telegram.org/bots/features#dedicated-test-environment)

## Run the non-money checks

The following example uses a POSIX shell. Set `GRAMBLOCKS_LIVE_USER_ID` to the numeric ID of the allowlisted test account and supply `TGCLOUD_TOKEN` privately first. Keep the test directory outside the repository.

```sh
npm run test:live-smoke
fixture_dir="$(npm run --silent prepare:live -- --schema-mode additive --allowlist "$GRAMBLOCKS_LIVE_USER_ID")"
cd "$fixture_dir"
tgcloud() { npm exec --yes --package=@tgcloud/cli@0.3.0 -- tgcloud "$@"; }
probe_ctx="{ initData: { user: { id: $GRAMBLOCKS_LIVE_USER_ID } } }"
tgcloud status
tgcloud push
tgcloud migrate --dry-run
# Review the proposed tables and indexes before applying the additive plan.
tgcloud migrate --safe
tgcloud run endpoints/gramblocks_live_smoke '{}' --ctx "$probe_ctx"
tgcloud run endpoints/gramblocks_live_migration '{ action: "seed" }' --ctx "$probe_ctx"
```

Expect `sentinelPresent: true` and the `activeExportCount` from `live/migration-proof.json`. After that result, append the remaining named exports and repeat the deployment and migration review.

```sh
cat live/schema-additive-next.js >> tgcloud/schema.js
tgcloud push
tgcloud migrate --dry-run
# Apply after confirming the plan contains only the expected additive changes.
tgcloud migrate --safe
tgcloud run endpoints/gramblocks_live_migration '{ action: "check" }' --ctx "$probe_ctx"
tgcloud migrate --dry-run
```

The last probe reads the original marker and the full `totalExportCount` from the migrated database. The final dry run should propose zero changes. Compare the table and index names in the plans as well as the counts. Run the migration dry run against the deployed modular schema. [Telegram Serverless migrations and CLI](https://core.telegram.org/bots/serverless/#migrate)

Open the hosted Mini App through the test bot. As the allowlisted account, confirm the authorized call and the denied cross-owner call. As the second account, expect `ALLOWLIST_DENIED`. Check that Telegram returns `UNAUTHORIZED` when the platform receives a call with missing or invalid init data. CLI `--ctx` supplies synthetic identity for server-side logic checks. Only actual `Serverless.call` exercises Telegram's verification. The fixture leaves the catalogue endpoints in `live/unwired-endpoints/` until each workflow is configured. [Telegram Serverless endpoints](https://core.telegram.org/bots/serverless/#endpoints)

## Verify composed workflows

| Workflow | Expected live evidence |
| --- | --- |
| Bot routing and staff state | A real callback reaches its flat handler, an unauthorized actor is denied, and support and report state persist across invocations. Verify the group permission failure path before enabling deletes. |
| Mini App ownership and persistence | The authenticated owner can reserve or update a test row. A separate user is denied access. A redeploy and additive migration preserve the data. |
| One-time Stars checkout | A real invoice, successful and rejected pre-checkouts, one settlement, and access from the server only after settlement. A client invoice result supplies UI feedback. |
| Refund and audit | A scoped operator request or genuine refund event revokes access. A charge appears on the correct side of `getStarTransactions`. Local fault-injection covers replay and refund-before-settlement. |
| Recurring Stars | Record first charge, period, cancel and resume responses. Record actual renewal after Telegram delivers it. The supported period is 30 days. |
| Prepaid credits and channel access | A settled credit pack grants units, a refund reverses eligible units, and a disposable paid invite link is created, joined, and revoked within the authorized budget. |
| Device features | Open in current iOS and Android Telegram clients for theme, viewport, and supported storage methods. Verify unsupported client states separately. TON Connect coverage applies to the wallet session UI. |

Telegram documents free Stars testing in the separate test environment. Serverless CLI Access and hosting there still require confirmation. A classic Bot API test there establishes Bot API behavior. Use [the Stars integration guide](stars-checkout.md) before connecting payment handlers. [Telegram Stars testing](https://core.telegram.org/bots/payments-stars#testing-payments)

### Activate the staged Stars fixture

After non-money verification and separate approval for the payment environment, copy the staged test routes and browser files into the disposable app. The fixture offers three products at 1 Star each. The subscription renews after 30 days. Cancel auto-renewal when the test ends unless a renewal run was approved.

```sh
cp -R live/stars/tgcloud/. tgcloud/
cp -R live/stars/live-web/. live-web/
tgcloud push
```

Set the disposable Mini App URL in @BotFather to the printed app URL with `/stars.html` appended. Open it in Telegram and choose one invoice at a time. The buttons become available after the authenticated server check. Compare sheet status with the server's unlock, subscription and credit values.

For audit, refund, cancellation and recovery, use the staged operator endpoint through `tgcloud run`. Place it in the local endpoint directory for the duration of the operator session and remove it before any push. The operator rejects Telegram Mini App context. The payer ID must be in the fixture allowlist.

```sh
(
  operator=tgcloud/endpoints/gramblocks_live_stars_operator.js
  trap 'rm -f "$operator"' EXIT
  cp live/stars/cli/gramblocks_live_stars_operator.js "$operator"
  tgcloud run endpoints/gramblocks_live_stars_operator "{ action: 'orders', telegramUserId: $GRAMBLOCKS_LIVE_USER_ID }"
  tgcloud run endpoints/gramblocks_live_stars_operator "{ action: 'audit', telegramUserId: $GRAMBLOCKS_LIVE_USER_ID }"
)
```

Use the same command with `action: 'refund'` and the selected `chargeId`, or `action: 'recover'` after an unknown refund result. Use `cancel` and `resume` on the test subscription and `consume` with a unique `requestId` to check prepaid units. Use `settle` to replay pending delivery. Confirm the final access and credit state in the Mini App. A paid channel join still requires its own disposable channel and budget.

For each live check, record the commit, pinned CLI version, test environment, Telegram client version where applicable, modules exercised, expected outcome, and observed outcome. Keep logs and evidence limited to the test scope and redact user IDs, charge IDs, and credentials.
