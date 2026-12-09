import { INTERRUPTION_NOTE } from "./status.js";

/**
 * @param {string} version
 */
export function helpText(version) {
  return `gramblocks ${version}

Composable source blocks for Telegram Serverless projects.

Usage:
  gramblocks recipes [<id>] [--json]
  gramblocks list [--category <name>] [--json]
  gramblocks view <id> [--json]
  gramblocks add <id|@recipe>... [--cwd <path>] [--dry-run] [--json]
  gramblocks update <id|@recipe>... [--cwd <path>] [--dry-run] [--json]
  gramblocks status [--cwd <path>] [--json]
  gramblocks --help
  gramblocks --version

Options:
  --category <name>   Filter list by category (bot, mini-app, payments, data, community, operations)
  --cwd <path>        Project root (canonicalized). Must contain a real tgcloud/ directory.
  --dry-run           Plan add/update without writing files or lockfile
  --json              Machine-readable output (including unexpected errors)
  --registry <path>   Use a local registry snapshot (trusted as-is; for tests/dev). Default: <package>/dist/registry.json

Install boundary:
  tgcloud/lib/gramblocks/**/*.js
  tgcloud/endpoints/gramblocks_<name>.js
  gramblocks-web/**/*.js

Safety:
  - Dependency plan is topological, deterministic, and included in --json output.
  - Preflight runs before any write. Project installs are serialized via .gramblocks-install.lock.
  - Symlinks are rejected on every destination path segment (project root may be realpath'd).
  - Identical existing files are left untouched. Custom files are never overwritten.
  - A customized file whose upstream digest changed blocks the plan (conflict) and keeps the installed version.
  - Custom edits where upstream is unchanged are left alone without bumping that file's tracked digest.
  - Exact-path ownership can move between blocks in one update when the old owner drops the path and the file is unmodified.
  - Case-only path renames are not auto-migrated (filesystem portability); resolve manually, then rerun.
  - update refuses missing roots and silent downgrades.
  - Handlers and central schema are never edited automatically.
  - .gramblocks-lock.json stores installed versions and last upstream digests (schemaVersion 1).
  - Updates preserve retired source. Move or remove it yourself, then rerun update to drop its lock entry.
  - status reports in-flight install locks and interrupted fresh additions.
  - There is no --force.

After a successful add/update: run gramblocks status, then wire each block using its integration notes from gramblocks view <id>.

${INTERRUPTION_NOTE}
`;
}
