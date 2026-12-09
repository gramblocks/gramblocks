# Build a Telegram Serverless bot with GramBlocks

GramBlocks installs editable JavaScript and records the installed versions and file digests in `.gramblocks-lock.json`. Recipes group blocks by the job the bot needs to do.

## Start with the project

1. Look for `tgcloud/`, `tgcloud.jsonc`, existing handlers, and `tgcloud/schema.js`. In the GramBlocks repository, use `fixtures/starter/` for a small reference bot. For a new project, use the official `npm create @tgcloud/bot my-bot` scaffold.
2. Run `npx --no -- gramblocks recipes --json` from the consuming project with its local CLI installed. Choose the smallest matching recipe or use `list --category <category> --json` for individual blocks.
3. Inspect the plan with `npx --no -- gramblocks add @starter --dry-run --json`, substituting the chosen recipe. Review its file decisions and preserve application edits on conflicts. The plan lists the table exports available from the selected blocks and their dependencies.
4. Install with `npx --no -- gramblocks add @starter --json`. Use `view <block-id> --json` to read integration notes, schema requirements and file paths for each block you wire.
5. Wire the existing Telegram handlers, RPC endpoints or tasks deliberately. Re-export needed tables through the existing schema. Keep source and the lockfile in version control. Run `npx --no -- gramblocks status --json` and the project tests.

## Serverless conventions

- Handler input is the narrow Telegram event for that handler. A message handler receives a `Message`. Read the envelope from `ctx.update` when you need the update ID.
- Backend modules use Telegram's `sdk` and `sdk/db` imports and explicit local `.js` paths. Keep browser code in `gramblocks-web/`.
- Endpoint authorization comes from Telegram's verified context and server-owned state. Keyboard Mini App payloads and client-supplied roles, IDs, prices and invoice statuses are inputs.
- Payment handling starts with authoritative server-side order and settlement state. Preserve charge replay checks, grant entitlements after settlement, and handle refunds before fulfillment.
- Telegram schedules, deployment and schema migrations are explicit project operations. Local tests use SDK stubs or SQLite. Record live results only when tested against an authorized Telegram Serverless bot.

For changes to GramBlocks itself, read `docs/block-contract.md`, add a focused behavioral test for each new block, and run `npm test` plus `npm run check:release`. Build the site with `npm run build`.

[Official Telegram Serverless reference](https://core.telegram.org/bots/serverless/)
