# Repository guidance

Resolve GitHub identity with `gh repo view --json nameWithOwner`. Work on
feature branches with conventional commits, preserve unrelated edits, never
force-push or add attribution footers, and open issues only on explicit request.

Use the canonical skills in `skills/` and the source CLI (`bun src/index.ts`;
invoke directly for an empty merge subject). Policy lives in `agent-tool.json`.
Prepend `~/.local/share/mise/installs/bun/<version>/bin` from `.mise.toml` to
`PATH` instead of running `mise trust`. See [development](docs/development.md),
[workflows](docs/workflows.md), [reference](docs/reference.md), and
[dependency upgrades](docs/dependency-upgrades.md).

Validate with: `bun run typecheck`, `bun src/index.ts graph check`,
`bun test --parallel=2`, `bun scripts/testing/smoke-package.ts`,
`bun run build`, and `bun scripts/testing/smoke.ts dist/agent-tool`.
`bun run build` regenerates `src/skills/bundled.ts` from `skills/`; commit it
with skill edits. Preserve review snapshots, read-only permissions, pinned-base
checks, and exact-head merges. Reply to review threads with
`bun src/index.ts pr threads reply <comment-id> --body-file <file>`, resolve
only fully addressed threads (`pr threads resolve <thread-id>`), and after a
version-bumping merge verify the `Publish npm package` workflow and npm listing
for `@a2f0/agent-tool`.

## Output capture

Run noisy installs, builds, tests, and hook-running Git commands via
`bun run agent:run --label <name> -- <command> [args...]` and inspect logs with
`bun run agent:logs <log-path>` (exit 0 does not guarantee no warnings). Run
`versions prepare`, `review`, `repo base-health`, audits, and interactive tools
directly. Never narrow suites or silence warnings.

## Disk space

Never stop or ask because disk space is low. Before heavy builds/tests or on
`No space left on device`, run `bun src/index.ts space --ensure 20 --apply`
(regenerable caches/builds only; no approval needed) and continue; if still
short, follow `skills/space-cleanup/`.

## State machines

Use one `status`-tagged union, typed events, and one exported pure transition
for multi-phase logic (`bun src/index.ts state-machines`,
`skills/explicit-state-machines/`, and
[development guidance](docs/development.md#state-machines)).
