# Block contract

A block lives at `registry/<id>/block.json` with installable files under `registry/<id>/files/`. Paths under `files/` mirror their destinations in the target project. Keep local tests and contributor notes outside `files/`.

```json
{
  "id": "example-block",
  "name": "Example block",
  "description": "One sentence stating the behavior the developer gets.",
  "category": "bot",
  "version": "0.1.0",
  "dependencies": [],
  "integration": ["A concrete instruction for wiring this block into a project."],
  "sources": ["https://core.telegram.org/bots/api"],
  "verification": ["local"]
}
```

Category is one of `bot`, `mini-app`, `payments`, `data`, `community`, or `operations`. Use lower-case kebab case for IDs and numeric `major.minor.patch` for versions. Dependencies are block IDs in the same snapshot, ordered where needed. `verification` contains `local`, `emulation`, or `live` only where supported by reproducible tests. `local` covers input, behavior, or integration tests on Node. `emulation` covers tests against a substitute for the SDK or a database. `live` requires a reproducible check on the actual platform, with test scope recorded. At least one original, tested source file and one integration instruction are required per block.

## Install boundary

- Deployable modules go in `tgcloud/lib/gramblocks/` as `.js` ESM. When a standalone RPC endpoint makes sense, its file may be `tgcloud/endpoints/gramblocks_<name>.js`, with lower-case letters, digits and underscores after the prefix. Browser modules go in `gramblocks-web/` as `.js` ESM. They are source for the user's frontend to import or copy into its build.
- Use relative imports with explicit extensions within `tgcloud`. The only runtime package imports on Telegram are `sdk` and its documented submodules. Use JSDoc for public inputs and outputs. Keep blocks importable without doing I/O at module load, except for schema declarations.
- Export opt-in functions. The installer must preserve existing update handlers, project config, app source, and central schema. Document hand-wiring with import paths and actual call signatures. Schema fragments export named table definitions from the block library. The developer adds a named re-export to `tgcloud/schema.js` and reviews the official migration.
- Each owned destination appears in exactly one block. Shared code has one owning block and is declared as a dependency. Keep database table names specific to the block with a `gb_` prefix. Use parameter binding, constraints, and conditional or single-statement writes for concurrent state. Avoid depending on unspecified multi-statement transaction behavior.
- Never add a network call, Bot API action, or destructive migration at installation time. Use Telegram's documented SDK inputs. Browser values never grant server-side authority.
- Put table declarations in a file ending in `-schema.js`, `.schema.js`, or `_schema.js` and declare each as `export const gbName = table('gb_name', …)`. Discovery derives the table import from this declaration. The composition test checks those imports against the actual evaluated exports.
- Ship an endpoint file when the block can supply a complete endpoint. Document an app-owned wrapper when an endpoint needs application inputs such as a payment catalogue.

## Snapshot contract

`npm run build:registry` writes deterministic `dist/registry.json` with `{ "schemaVersion": 1, "blocks": [...] }`. Each block contains the manifest fields and `files: [{ "path": "…", "content": "…", "sha256": "…" }]`. Paths are relative POSIX paths and the digest covers UTF-8 bytes. Sort block IDs and file paths lexically for stable output. The CLI bundles this snapshot and the site uses it during its static build. The snapshot excludes tests and private records. Consumers can use IDs as stable reference keys.

## Verification

Put `node:test` suites in `test/` with `.test.mjs` suffix. Some integration tests require project files to be assembled from the registry, so run `npm test` at the root. A source path under a block is not a runtime dependency on that registry directory after installation. Tests must distinguish local SQLite, fake Bot API, and live calls. Add adverse tests for mismatched identity, replay, concurrent writes, and failed external calls wherever applicable.
