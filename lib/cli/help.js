import { INTERRUPTION_NOTE } from "./status.js";

/**
 * @param {string} version
 */
export function helpText(version) {
  return `gramblocks ${version}

Composable source blocks for Telegram Serverless projects.

Usage:
  gramblocks list [--category <name>] [--json]
  gramblocks view <id> [--json]
  gramblocks add <id>... [--cwd <path>] [--dry-run] [--json]
  gramblocks update <id>... [--cwd <path>] [--dry-run] [--json]
  gramblocks status [--cwd <path>] [--json]
  gramblocks --help
  gramblocks --version

Options:
  --category <name>   Filter list by category (bot, mini-app, payments, data, community, operations)
  --cwd <path>        Project root (canonicalized). Must contain a real tgcloud/ directory.
  --dry-run           Plan add/update without writing files or lockfile
  --json              Machine-readable output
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
  - Handlers and central schema are never edited automatically.
  - .gramblocks-lock.json stores installed versions and last upstream digests.
  - Updates preserve local modifications, report drift/missing/collisions, and never remove obsolete files.
  - There is no --force.

${INTERRUPTION_NOTE}
`;
}
