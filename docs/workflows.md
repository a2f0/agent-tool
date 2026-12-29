# Shared repository workflows

These commands provide the mechanics used by the portable shipping skills and
repository hooks. Their stdout is JSON; exit zero means the operation or check
succeeded. Mutation commands do not infer authorization. Use the repository's
pinned agent-tool and preserve its validation, review, and deployment policy.

Commands act on the repository Git finds from the working directory. Git
skips a `.git` it cannot open, such as an unreadable one or one missing `HEAD`,
and searches upward, so a checkout nested in another repository (a workspace's
`checkouts/<name>`) would resolve to the outer one. When a directory between
the resolved top level and the working directory has its own `.git`, commands
that read repository identity (`release verify` and every command that runs at
the checkout root) fail instead; rerun once the nested checkout is readable.

## Branches

```sh
agent-tool branch check "${GITHUB_HEAD_REF:-$GITHUB_REF_NAME}"
agent-tool branch check feat/search chore/cleanup
agent-tool branch check --pre-push < /tmp/push-refs
agent-tool branch create chore/maintenance --base main --remote origin
agent-tool branch status
agent-tool branch push <reviewed-head-oid> --remote origin
agent-tool branch prune [--apply]
agent-tool branch abandon fix/duplicate <pushed-head-oid> --body-file /tmp/reason.md [--apply]
```

`prune` and `abandon` remove branches on GitHub that no longer lead anywhere;
[orphaned branches](#orphaned-branches) describes them.

`check` accepts multiple names and always checks native Git ref validity. Naming
policy is opt-in: adding a `branch` section enables it unless `enforce: false` is
explicit. With no section only Git ref rules apply, preserving existing branch
conventions. Set `enforce: true` when enabling policy in a full `init` config.
With no names it checks the attached branch; detached HEAD is an error,
so CI supplies the actual PR or destination branch without a checkout mutation.
`--pre-push` reads Git's four-field hook stdin, validates every non-deleted
`refs/heads/` destination, and skips tag refs. Preserve stdin in the hook if other
guards also need it. Explicit names work for callers that already parse ref tuples. Policy in `agent-tool.json` is:

```json
{
  "schemaVersion": 1,
  "branch": {
    "types": ["feat", "fix", "chore", "cleanup"],
    "exempt": ["main", "staging"],
    "maxLength": 50
  }
}
```

`types: null` uses `subject.types`. When naming is enabled, defaults are `types: null`, exempt
`main`/`master`, and 72 characters. Set `maxLength: null` for no policy length
cap. List custom default branches explicitly in exemptions. Git restrictions
still apply to exempt names; `feat/foo..bar` and `.lock` segments never pass.
Topics accept lowercase letters, numbers, dots, underscores, dashes, and nested
slash segments.

`create` requires a clean checkout, checks local and remote name collisions,
fetches the selected remote base branch, verifies it did not move, and creates
with `--no-track`. Omit `--base` to use GitHub's discovered default branch.
`--remote` names a configured remote and defaults to `origin`. No automatic
stashing or branch replacement occurs. `push` requires a full expected HEAD,
a clean feature branch, and one explicit remote push destination. It runs normal
Git hooks and verifies local branch, local HEAD, and remote HEAD afterward. A
hook-created commit invalidates the result and requires review. Neither command
uses a force push. Both print their result as JSON on stdout. `create` captures
the output of Git and its hooks, so nothing reaches stderr on success; a
failure's error names Git's exit status or signal and the tail of its stderr.
`push` streams Git's and its hooks' output to stderr so the push gate can be
watched.

## Commit and binary checks

```sh
agent-tool commits check --range main..HEAD
agent-tool commits check --message-file .git/COMMIT_EDITMSG
agent-tool commits check --range "$local_oid" --exclude "$remote_oid" --exclude-remotes origin
agent-tool checks binaries --staged
agent-tool checks binaries --range main...HEAD
agent-tool checks binaries --all
agent-tool checks binaries --from-upstream
```

Commit checks enumerate the specified revision/range. Repeat `--exclude` to
exclude reachable revisions; `--exclude-remotes <name>` excludes that remote's
tracking refs. A malformed or unavailable revision fails instead of passing an
empty list. Policy is explicit:

```json
{
  "schemaVersion": 1,
  "commits": {
    "signatures": "present",
    "signatureHeaderFallback": false,
    "rejectCoauthors": true,
    "rejectClaudeAttribution": false,
    "subjects": false
  }
}
```

`signatures` defaults to `none`. `present` accepts Git statuses G/U/E/X/Y/R,
rejecting missing or provably bad signatures. `verified` accepts G/U, which
establish cryptographic validity even when the local trust level is unknown.
`signatureHeaderFallback: true` additionally accepts N only when the raw commit
contains a nonempty gpgsig or gpgsig-sha256 header; this preserves existing
presence-only policies on machines without signature verifier configuration.
It never accepts B. Machine-readable commit checks suppress signature display
regardless of `log.showSignature`; signature verification still runs.
`rejectCoauthors` defaults to true and reads Git trailers;
repositories permitting human coauthors can set it false and opt into
`rejectClaudeAttribution`, which rejects Claude/Anthropic attribution lines.
`subjects` opts into the shared subject validator for each commit, stripping the
GitHub PR-number suffix before length checks.
`--message-file` applies the same attribution and optional subject rules to a
commit-msg hook's file; signature policy applies only to existing commits in a
range. It never rewrites messages and does not print message contents.

Subject policy retains `conventional`, `maxLength`, and `types`, with optional
`lowercaseInitial`, `rejectTerminalPeriod`, and `ignoreGenerated` booleans (all
false by default). `ignoreGenerated` exempts Git's Merge/Revert, fixup!, squash!,
amend!, and Initial commit subjects only in `commits check`; human-authored PR
titles always use the full subject policy. These explicit checks do not execute
commitlint configuration; keep any additional project commitlint rules locally.

Binary checks use Git's binary numstat classification and NUL-delimited names,
including rename destinations and type changes (a symlink replaced by a binary
file). Deleted files are excluded. `--all` checks the entire index; `--staged`
checks its delta. The default `--from-upstream` finds upstream, then
`origin/$GITHUB_BASE_REF`, `origin/main`, `origin/master`, or local `main` or
`master`, and compares the merge base to HEAD. Pass `--range` in CI or hooks
when the exact base is already known.

`binaries.allow` is an array of repository-relative Bun globs, defaulting to
empty. Each entry names a folder before any wildcard (`assets/fonts/*/*.ttf`,
`docs/fidelity/**/*.png`) or names one file (`src/skyline.jpg`); `*.png`,
`**/*.png`, `**`, and a leading `!` are refused, and a config holding one
fails to load, so narrow such entries before upgrading. A change is judged by
the allowlist committed at the commit it starts from, never by its own copy:
HEAD's for `--staged` and `--all`; the range's base for `--range` (`A` in
`A..B`, their merge base in `A...B`); by default, where HEAD meets the default
branch (`origin/$GITHUB_BASE_REF`, `origin/HEAD`, then `main` or `master` on
`origin` or locally), not the upstream a branch may already have widened; and
in the push gate, where each pushed tip meets the destination's default
branch: the HEAD its listing advertises, else this clone's
`refs/remotes/<remote>/HEAD`, `main`, or `master`, never the pushed branch's
own old tip. Only `binaries.allow` is read there, so settings another
agent-tool version knows do not hide it. No such commit, no `agent-tool.json`
there, or an allowlist that does not parse allows nothing, while a change that
adds no binary can still repair it. The JSON output names that commit and its
list as `policy`, with a `hint` when a file is refused. The list is always the
repository root's `agent-tool.json` at that commit; `AGENT_TOOL_CONFIG` and
the working directory do not change it. A `--range` of `A...B` with more than
one merge base is refused rather than guessed; the default mode and the push
gate take the merge base Git chooses, which is already on the default branch.
`--staged` and `--all` trust HEAD's committed list, which a branch's own
earlier commits may have widened, so CI enforces the rule with the default
mode or `--range <base>...HEAD` against the PR base; the push gate only
refuses sooner. A first push to an empty destination, with no tracking ref of
it either, has no default branch to read, so it refuses every binary in the
pushed history.

The list is the repository owner's decision. An agent adds a path only when
the user names it, and a widening lands in its own change before the files it
allows; a refused binary is a reason to stop and ask, not to widen the list.

## Installed hooks

Keep tracked hooks in `scripts/git/hooks/`, with helpers in their purpose's
script directory. Declare every copied file:

```json
{
  "schemaVersion": 1,
  "hooks": {
    "files": [
      { "source": "scripts/git/hooks/pre-push", "target": "pre-push", "executable": true },
      { "source": "scripts/checks/check-message.ts", "target": "check-message.ts", "executable": false }
    ]
  }
}
```

```sh
agent-tool hooks install
agent-tool hooks install --apply
agent-tool hooks check
# After inspecting an existing installation from a previous installer:
agent-tool hooks install --apply --adopt
```

Installation previews unless `--apply` is given. It copies tracked regular files,
uses `.agent-tool-hooks.json` in the destination to track hashes and ownership,
and rejects locally edited managed files. Unmanaged targets require explicit
`--adopt`; replacements and stale managed removals are backed up in a unique
private directory in the hook directory. Symlinks are backed up as symlinks and
replaced without writing their targets. Only files owned by this installer are
pruned; setting `hooks.files` to an empty array prunes the remaining managed files. Old installers' manifests are not assumed to establish ownership; remove
their stale hooks only after inspecting them separately.

Repository/worktree `core.hooksPath` is honored. An inherited global path is
overridden locally with the common Git directory's hooks, without modifying the
shared global directory. Linked worktrees share the default installation;
relative custom paths require installation in each worktree. Source/destination
overlap and tracked destination files are rejected, and the effective Git hook
path is checked before success. Run documented dependency setup before hooks
installation. The installer does not rewrite hook bodies. A push gate's `hooks
check` guard refuses a stale installed copy, which replaces the `cmp -s "$0"`
self-comparison hand-written hooks carried.

## Push gates

A push gate is the repository's `pre-push` hook, declared rather than written:
the hook body is one canonical file, and what it runs is data in
`agent-tool.json`. Pushing runs trust guards and quick static analysis only;
CI runs the tests and builds and is the authority. A CI failure is fixed with a
follow-up commit on the same branch.

```json
{
  "schemaVersion": 1,
  "hooks": {
    "files": [{ "source": "scripts/git/hooks/pre-push", "target": "pre-push", "executable": true }]
  },
  "pushGate": {
    "steps": [
      { "label": "lint", "command": ["bun", "run", "lint"] },
      { "label": "typecheck", "command": ["bun", "run", "typecheck"] },
      { "label": "models", "command": ["bun", "run", "check:models"], "allowSlow": "no CI job runs the model checks yet" }
    ],
    "budgetSeconds": 60
  }
}
```

- `steps` take run-group's step shape: a unique `label` of 1–120 characters
  and a nonempty `command` argv, run without a shell from the repository root.
  `allowSlow` is an optional, nonempty reason that lets `push-gate check`
  accept a step that runs tests, builds, or installs dependencies, so each
  exception is visible in review. Absent `steps` means none.
- `budgetSeconds` is a positive integer, default 120.
- Without a `pushGate` section the repository declares no gate.

```sh
agent-tool push-gate hook > scripts/git/hooks/pre-push
agent-tool hooks install --apply
agent-tool push-gate check
```

`push-gate hook` prints the one canonical hook body. Commit it byte for byte as
`scripts/git/hooks/pre-push`, keep it in `hooks.files` so `hooks install
--apply` copies it, and regenerate it when an agent-tool release changes it
(`push-gate check` says so). The body finds the repository root, prefers the
Bun version pinned in `.mise.toml` or `mise.toml` under mise's installs
directory (`MISE_DATA_DIR`, `XDG_DATA_HOME/mise`, or `~/.local/share/mise`)
before falling back to `PATH` or `mise which bun` (GUI Git clients and agent
shells can start hooks without mise's shims), prepends a mise-resolved Bun's
bin directory onto `PATH` for declared steps, and otherwise explains what to
install and exits 1. It then runs
`exec "$bun" "$root/node_modules/@a2f0/agent-tool/src/index.ts" push-gate run --pre-push "$@"`,
passing Git's stdin through.

`push-gate run --pre-push <remote> <url>` reads Git's four-field stdin once,
refuses a terminal stdin, and unsets Git's local environment variables
(`git rev-parse --local-env-vars`, such as `GIT_DIR` and `GIT_INDEX_FILE`)
after resolving the repository root, so steps that build fixture repositories
do not act on this one. It then runs, in order:

1. The built-in guards, from the same implementations as the standalone
   commands: `hooks check`; `skills check` and `permissions check` when
   `.agent-tool-skills.json` or `.agent-tool-permissions.json` exists, for
   every harness their manifests record (for permissions, the recorded scope,
   where `all` covers every current harness, as
   [generated rules](permissions.md#generated-rules) describes);
   `branch check --pre-push`; and, for every pushed ref that is not a
   deletion, `commits check` and `checks binaries` over the commits that push
   adds. Every guard runs and reports;
   any failure refuses the push before a declared step starts. A manifest
   the guard cannot read fails that guard alone. Both manifests record the
   agent-tool release whose install wrote them, and the guards compare it
   with the release running the gate, so once a pin bump is installed they
   refuse the push until both installs rerun with `--apply` and the
   repository's existing `--harness` scopes, usually through its sync
   script, and record the new one, even when no managed file changed. Each
   manifest holds one version for every scope it covers, so an install of
   any one scope records it for all; the per-file checks still catch a scope
   whose files the new release changes. The
   skills guard checks the shared manifest once, however many harnesses it
   records, none included ([skill installation](reference.md#portable-skills)).
2. The declared `steps`, through the run-group runner with the label
   `push-gate`, so every push leaves a source-bound report with per-step
   durations in `agent-tool runs list`. A failing step refuses the push with
   that step's exit status, and inherits run-group's CI/nested full-log default
   on stderr (without an explicit `--on-fail` flag). A push that only deletes
   refs skips the steps.
3. A budget check: when the whole gate took longer than `budgetSeconds`, it
   warns on stderr with the three slowest steps and says to move them to CI.
   The warning never changes the exit status.

The commits a ref adds are those its new tip reaches that no commit the
destination already has reaches, as Git itself decides what to send. The gate
lists the destination's refs once per push with `git ls-remote <url>`, using
the URL Git is pushing to, and subtracts every advertised commit (branches,
tags, and host refs such as GitHub's pull refs) that this clone has, so
unsigned work committed on local `main` cannot ride along on a new branch.
Remote-tracking refs are never subtracted: they record a past fetch, possibly
of another repository after `git remote set-url`, or of the fetch URL when the
remote pushes elsewhere. A destination with nothing this clone has, such as a
new or unrelated repository, gets the whole branch scanned: refusing a commit
already published elsewhere is noise, while letting one through is the
failure that matters. When the listing fails, only the remote's old tip that
Git reported is subtracted, when this clone has it. Binaries are checked per
commit against its parent; a merge counts only paths that differ from every
parent, so a binary a merged base already carried is not charged to the push.
They are judged by the allowlist where the pushed tip meets the destination's
default branch, from the HEAD its listing advertises or this clone's tracking
ref of it, so neither the push nor an earlier push of the same branch can
allow its own binaries.

Steps check the working tree. CI is the authority, so the gate does not refuse
a push whose pushed commit is not the checked-out HEAD, or whose tree has
uncommitted or untracked changes; it warns that the steps checked something
other than what the push sends, and records it under `worktree`. The hooks,
skills, and permissions guards read the working tree too, with the agent-tool
installed there, so they cannot see a pin bump whose package is not yet
installed, or regenerated files left uncommitted. Only CI can catch those, so
each repository configures a merge-gating CI job that installs the pinned
release for the pushed commit and, for each manifest it manages, runs
`skills check` with the same `--harness` scope as its install, or
`permissions check`, which without `--harness` checks the scope the
permissions manifest records ([generated rules](permissions.md#generated-rules)).

Steps that need the push itself, such as a per-commit message linter or a
changed-path classifier, read `AGENT_TOOL_PUSH_GATE`, the path of a private
JSON file that exists while the steps run:

```json
{
  "schemaVersion": 1,
  "remote": { "name": "origin", "url": "git@github.com:owner/repo.git", "advertised": 412, "error": null },
  "headOid": "<checked-out HEAD>",
  "worktreeMatchesPush": true,
  "refs": [
    {
      "localRef": "refs/heads/feat/x",
      "localOid": "<pushed oid>",
      "remoteRef": "refs/heads/feat/x",
      "remoteOid": "<remote's old oid, or zeros for a new ref>",
      "deleted": false,
      "scan": "new-on-remote",
      "reason": "Excludes the 412 commit(s) the destination advertises that this clone has.",
      "revisions": ["<pushed oid>", "--not", "<boundary oid>"],
      "commits": ["<newest added commit>", "..."],
      "base": "<oid or null>",
      "range": "<base>..<pushed oid>"
    }
  ]
}
```

`remote.name` is null for a push to a URL, and `remote.url` replaces any
credentials the URL carries with `***`, as the printed report does.
`remote.advertised` counts the
advertised commits this clone has, and is null, with `remote.error` set, when
the listing failed. `scan` is `since-remote-tip` (the remote had the ref at a
commit this clone has), `unknown-remote-tip` (it had the ref at a commit this
clone lacks), `new-on-remote`, or `deleted`; `reason` says what was
subtracted. `revisions` are `git rev-list` arguments that select exactly the
added commits (the pushed tip, then `--not` and the subtracted commits that
bound them), and `commits` lists those commits newest first (empty for a
deletion, or for a push of commits the destination already has). `base` is the
remote's old tip when this clone has it, else the newest subtracted commit
when there is exactly one (a branch that merged the moving base gets that
base's tip), else null when nothing was subtracted; `range` is
`<base>..<localOid>`, or just `localOid` when `base` is null, so tools that
take a revision range or a diff base can use it directly. Deleted refs keep
`deleted: true` with no range.

The command prints one JSON report: `ok`, `remote`, `refs` (as above with
`commits` reduced to a count), `guards` (each with `name`, an optional `ref`,
`ok`, `durationMs`, and `details` or `error` when it failed; the skills and
permissions guards' `details` list the checked `harnesses` as an array, where
the permissions guard once reported one `harness` string), `steps` (null
when none ran, else the run-group `report` path, `status`, `durationMs`,
`error`, and each step's `label`, `status`, `durationMs`, and `log`),
`worktree`, `budget` (`seconds`, `elapsedMs`, `exceeded`, and the `slowest`
steps), `notes`, and `warnings`. Failures and warnings are also written to
stderr as `push-gate:` lines.

`push-gate check` is read-only, for CI and workspace audits. It fails when:

- `scripts/git/hooks/pre-push` is tracked but there is no `pushGate` section,
  or the section exists but the hook is not tracked;
- the tracked hook is not byte-identical to `push-gate hook`'s output;
- `hooks.files` does not install it as an executable `pre-push`;
- a step resolves to a test run, a build, or a dependency install and has no
  `allowSlow`, or names a run-group plan or turbo configuration that cannot be
  read.

A repository with neither a section nor a tracked hook passes with a note that
it has no gate. Steps are resolved through `bun run`, `npm run`, `pnpm run`,
and `yarn` package scripts (with their `pre` and `post` scripts and appended
arguments, from the nearest `package.json` at or above the directory; npm's
own options count anywhere before `--`), recursively, splitting shell strings at `&&`, `||`, `;`, `|`,
`&`, and newlines and following `cd` (which ends with its subshell); through `sh -c` and `bash -c`; through
`bunx`, `npx`, `bun x`, and `exec` (a version selector such as `vitest@4`
is ignored, and a `--call` string is split like a script), and `agent-tool
[--repo <dir>] run -- <command>`; and through
`agent-tool run-group <plan>` plans. Workspace filters (`--filter`, `-r`,
`--workspace`) resolve to every workspace package, from `package.json`
workspaces or `pnpm-workspace.yaml`, that declares the script.
Commands are also followed through what runs them, as the command it runs
would be classified directly: `NAME=value` assignments; the wrappers `env`
(whose `-C` moves the command and whose `-S` string is split into words),
`nice`, `time`, `timeout`, `nohup`, `exec`, `stdbuf`, `xargs`, and `command`
(but not `command -v`), with their options; the Python runners `uv run`, `uvx`
and `uv tool run`, `poetry run`, `pdm run`, `pipenv run`, `pipx run` (where a
requirement such as `pytest==8` or `tox[uv]` names its command, as for `uvx`),
`hatch run` (after its `+`/`-` matrix selectors and an `env:` prefix) and
`hatch env run`, `python -m <module>` (also `python3` and versioned names,
after interpreter options such as `-X dev`), and `coverage run -m <module>`;
and `mise exec` or `mise x` with the command after `--` or a `-c` string.
Their option values, whether separate (`uv --directory build`, `pdm run --venv
test`) or attached to a short option as getopt reads it (`env -Cbuild`, `env
-iu NAME`), are never read as the command. `uv --directory`, `poetry -C`, and
`mise -C` move the command; `pdm run` keeps its directory unless
`--working-dir` names one, relative to the project root (`-p`, else the
nearest `pyproject.toml`). Scripts that `pdm run`, `hatch run`, or `pipenv
run` look up by name in `pyproject.toml`, `hatch.toml`, or `Pipfile` are
leaves, and so are `mise run` tasks. `uv run` is also an install, because it
syncs the project's environment before running its command, even with
`--frozen` or `--locked`; `--no-sync`, `--no-project`, `--script`, or
`--gui-script` skips the sync, so `uv run --no-sync mypy` reports nothing. The
`UV_NO_SYNC` variable does not count, since whether a command sees it cannot
be told from the step; pass the flag. `hatch run` and `hatch env run` are
installs too, since they create and sync the environment. A runner that
installs before its command, such as `uv run pytest`, reports both the install
and what its command does. Cached tool environments (`uvx`, `pipx run`, `uv
run --with`) and the tools `mise exec` installs are not dependency installs,
like the packages `npx` fetches.
Test runs are `bun test`, `jest`, `vitest`, `mocha`, `ava`, `playwright
test`, `maestro`, `detox`, `node --test`, `pytest`, `py.test`, `python -m
pytest`, `python -m unittest`, `tox`, `nox`, `hatch test`, `rspec`, `go
test`, `cargo test`, `deno test`, `swift test`, `xcodebuild test`, Gradle
`test` tasks, and `turbo` or `turbo run` with a task named `test*`. Builds are
bundlers and framework builds (`vite build`, `bun build`,
`next build`, `astro build`, `webpack` other than `serve`, `info`, or
`configtest`, `rollup`, `tsup`, `esbuild` with `--bundle`, `--outfile`, or
`--outdir`, `electrobun build`, and `expo export` or `expo run:<platform>`);
`turbo` or `turbo run` with a task named `build*`; native builds (`cargo
build|run`, `swift build`, `go build`, `xcodebuild` without `-list`,
`-showBuildSettings`, or another listing option and with an action other
than `clean`, and Gradle `assemble*`, `build`, `bundle*`, or `install*`
tasks); image builds (`docker build`, `docker image|builder|compose
build`, `docker buildx build|bake`, and `docker-compose build`); and Python
package builds (`python -m build`, `pyproject-build`, `uv build`, `poetry
build`, `hatch build`, and `pdm build`). Static checks are not builds: `tsc`
(with `--noEmit` or `-b`), `cargo check|clippy|fmt`, `swift-format`,
`swiftlint`, `ktlint`, `detekt`, `knip`, dependency-cruiser, and other linters,
formatters, and type checkers, such as `ruff`, `black`, `isort`, `flake8`,
`pylint`, `mypy`, and `pyright`. A turbo task also counts as a test run or build when it
depends, through `dependsOn` in the root `turbo.json` (or `turbo.jsonc`, the
file `--root-turbo-json` names, or turbo 1's `pipeline`) or a workspace
package's own, on a task named `test*` or
`build*`, unless the command passes `--only`; the chain then ends with the
`dependsOn` entries that led there. The package scripts turbo runs are not
followed. A command that both builds and tests, such as `cargo test`, is
reported once, as a test run. Option values are never read as subcommands or
tasks, so `gradlew -x test lint` runs no tests and `cargo --config build.x
check` builds nothing. Installs are `bun install|add|update|remove`, `npm
install|ci|update`, `pnpm install|add|update`, `yarn` alone or `yarn
install|add|up`, `agent-tool bun install`, `pod` or `bundle install`, the
environment syncs of `uv run` and `hatch run`, and the Python installs `pip
install` (also `pip3` and `python -m pip`), `uv sync|add|remove`, `uv pip
install|sync`, `poetry install|sync|add|remove|update`, `pdm
install|sync|add|remove|update`, and `pipenv install|sync|update` (not
`pipenv upgrade`, which only relocks), unless they only preview or change
declarations and locks: `--dry-run`, `uv sync --check`, `uv add|remove` with
`--no-sync` or `--frozen`, `pdm add|remove|update --no-sync`, or poetry's
`--lock` (`pdm install --check` still installs). Executables and script files are leaves: their contents are
not inspected. The report is:

```json
{
  "ok": false,
  "hook": { "path": "scripts/git/hooks/pre-push", "tracked": true, "canonical": true, "installed": true },
  "pushGate": { "declared": true, "budgetSeconds": 60 },
  "steps": [
    {
      "label": "check", "command": ["bun", "run", "check"], "allowSlow": null, "ok": false,
      "findings": [{ "kind": "test", "runner": "vitest run", "chain": ["bun run check", "package.json scripts.check: bun run lint && bun run test", "package.json scripts.test: vitest run", "vitest run"] }],
      "errors": []
    }
  ],
  "errors": ["Step 'check' runs a test run (vitest run): bun run check -> ... -> vitest run. Move it to CI, or give the step an allowSlow reason."],
  "notes": []
}
```

`canonical` is null when no hook is tracked. Each finding's `kind` is `test`,
`build`, or `install`, `runner` is the command that does it, and `chain` is
how the step reached it. Findings of a step with `allowSlow` are still listed,
with that step's `ok` true.

## PR context, CI, and feedback

```sh
agent-tool repo context
agent-tool repo base-health
agent-tool pr context
agent-tool pr checks --wait --head <reviewed-head> --timeout 900 --interval 10
agent-tool pr cancel-runs --head <superseded-head>
agent-tool pr preflight <reviewed-head> <base-branch> <reviewed-base>
agent-tool pr threads list
agent-tool pr threads reply <comment-database-id> --body-file /tmp/reply.txt
agent-tool pr threads resolve <thread-node-id>
```

Context reports local HEAD, repository identity, PR identity, base branch, and
live base OID. Existing PRs resolve their own base repository, including fork
PRs. Without an open PR, repository context uses its discovered default branch.
`repo context --fetch` additionally fetches the base into a temporary ref and
returns its exact `fetchedBaseOid`; the temporary ref is removed afterward.
Integrate that commit and pin it for review. `liveBaseOid` is a separate current
observation, so a concurrently moving base remains visible.

Checks reuse merge policy and inspect every returned workflow/job/event entry.
Non-required checks pass on `SUCCESS`, `SKIPPED`, or `NEUTRAL`; configured
`merge.requiredChecks` require `SUCCESS` and fail immediately on `SKIPPED` or
`NEUTRAL`. No reported checks, missing required checks, and pending jobs keep
waiting; failed jobs fail immediately. Duplicate jobs from push/PR workflows
must all finish. A changed PR HEAD or state fails immediately. Timeout and
interval are seconds (interval 1–60, default 10); `--timeout 0` performs one
observation. Without `--timeout`, the wait is `merge.checksTimeoutSeconds` from
`agent-tool.json`, or 900 seconds when that is unset. Each `gh` or `git` call
during a wait may run for the time left before the deadline, but at least 15
and at most 120 seconds; a call that runs longer is stopped and fails the wait,
so a hung call ends it instead of keeping it running forever. Base fetches
(`fetchBase`) and `pr logs` downloads (`gh run view --log-failed`) also enforce
a 120-second per-call timeout outside waits, and `pr logs` retries transient
GitHub failures within the read retry budget. An observation
whose GitHub read still fails transiently after its retries (below) is
skipped, and the wait observes again at its next interval; only at the
deadline does that error end the wait, so the timeout stays the bound.

Every read-only `gh` call, in these commands and the rest of agent-tool, is
retried after a transient failure: a network error (`i/o timeout`,
`connection reset`, `broken pipe`, `EOF`, `unexpected end of JSON input`,
`TLS handshake timeout`, a client deadline), HTTP 502, 503, or 504, or GraphQL's
own query timeout. That includes
the GitHub Git references REST call `pr checks`, `pr context`, `pr cancel-runs`,
`pr preflight`, and `pr merge` use to read the live base branch tip without
opening an SSH connection. So is every
read over Git's own transport: the `git ls-remote` of a branch that
`pr open`, `repo context`, `repo cleanup`, `branch create`, `branch push`,
`branch prune`, and `branch abandon` use, and the base fetch
behind `repo context --fetch`, `repo cleanup`, `branch abandon`, `pr merge`,
reviews, and `branch create`. One classification serves every retried call, `gh` reads
and `repo cleanup`'s checked delete included, and it also counts as transient
an SSH connection failure that OpenSSH reports: a connect or banner exchange
that timed out (`ssh: connect to host <host> port <n>: Operation timed out`,
`Connection timed out` on Linux, or `connect: operation timed out` from `gh`),
a server that closed or reset the connection
(`kex_exchange_identification: ...`, `Connection closed by <ip> port <n>`,
`Connection reset by peer`), or a name lookup the resolver calls temporary.
It makes at most four attempts, pausing 1, 2, then 4 seconds, and inside a
wait never pauses past its deadline. Authentication, rate-limit, not-found,
and other 4xx failures are never retried, and neither is any output with
`Permission denied`, such as SSH's `Permission denied (publickey)`, or with
`Host key verification failed` or GitHub's `Repository not found`; a
permanent match wins over a transient one in the same output. Git ends every
SSH failure with `Could not read from remote repository`, so that line alone
decides nothing. When the budget runs out the command fails with GitHub's last
error and the number of attempts; rerun it once GitHub is reachable. Mutations
are never repeated blindly: `branch push` pushes once; `pr merge` sends its
mutation once and, when it fails, reads the PR's state again to say whether it
merged anyway (`MERGED` means do not merge again); `branch abandon` closes its
PR once and, when that fails, reads the PR again, counting it closed only when
GitHub reports it closed at the abandoned head; replies, thread resolution,
run cancellation, and `pr open` are sent once and can be rerun.
The REST deletion of a remote branch, by `repo cleanup`, `branch prune`, and
`branch abandon`, is the one mutation retried, only after rechecking it, as
described under [checkout cleanup](#checkout-cleanup). The [push gate](#push-gates)'s own `git ls-remote` retries at most once (two
attempts total) on transient failures using the same classification (plus a
spawn `ETIMEDOUT`), with a 1-second backoff inside one shared 60-second total
deadline (the first attempt is capped at 30 seconds, and the retry runs only
when at least 5 seconds remain after the backoff); if it still fails, the gate
falls back to the old tip Git reported.

The head is compared with the live tip of the PR's base branch through GitHub's
Git references and compare APIs, asking compare again only after the base moves,
and reported as `behind` and `base` (`branch`, `liveOid`, `behindBy`,
`behind`). The base branch is read from the post-check PR snapshot each time,
so a retargeted PR is compared with its new base. A moved base is reported, not
acted on: without `merge.requireStrictBaseFreshness` (or with `--allow-behind`),
`--wait` skips per-poll base lookups while checks are still pending and reads
the live base once checks settle (or when the wait times out), passing when
checks are green. Integrate the base only
when GitHub reports a conflict, when `versions check` fails against the live
base, or when the repository opts in with `merge.requireStrictBaseFreshness`.
Under that policy every observation checks the live base so waiting stops at
once with `behind: true`, `ok: false`, a `reason`, and exit
status 1, whatever the checks show; `--allow-behind` then keeps waiting and
passes on green checks, still reporting `behind`.

`pr cancel-runs --head <oid>` cancels the queued and in-progress GitHub Actions
runs of that commit on the PR's branch, reporting each as `cancelled`,
`finished` (it completed first), or `failed` (exit status 1). It cancels the
PR's current head only under `merge.requireStrictBaseFreshness` and only while
that head is behind its live base; otherwise the current head can still merge,
so it never loses its CI. Same-repository PRs only; a commit with 1,000 or
more runs is refused rather than partly cancelled.
The read-only preflight additionally checks clean local state, exact local/PR
HEAD and branch, OPEN/non-draft/MERGEABLE/CLEAN state (a conflict,
`CONFLICTING` or `DIRTY`, says to integrate the base; `UNKNOWN` is reread for
up to eight seconds while GitHub computes it; generic non-`CLEAN` states such
as `BLOCKED` or `UNSTABLE` are enforced after evaluating CI checks so failing
or pending checks report actionable diagnostics first), no queued/automatic
merge, that the reviewed head contains the reviewed base, passing checks, and
explicit package version policy. A base that moved since review is acceptable: the
reviewed head stays bound through `expectedHeadOid`, and when
`versions.packages` is configured the versions must still be current against
the live base, because two merges that take the same version merge cleanly but
the second cannot publish. Preflight is read-only and never fetches: when the
moved live base is not in the clone it says to fetch it (`repo context
--fetch`) and run again, while `pr merge` fetches it itself. Preflight rereads
the live base after its checks and refuses when another merge landed in the
meantime, so the versions are never judged against a base already replaced.
GitHub's merge mutation has no expected-base precondition, so seconds remain
between that read and the merge: two PRs that took the same version can both
merge inside them. That is an accepted risk of leaving the strict policy off,
and it is caught after the fact: `release plan` does not publish the
already-published version, and `release verify` for the second merge commit
fails, so that PR ships a follow-up version bump. A repository that cannot
accept the window sets `merge.requireStrictBaseFreshness`. With
`merge.requireStrictBaseFreshness` the live base must equal the reviewed base
and configured strict rulesets are checked, as before. Preflight returns the
checked head/base/PR identifiers with `liveBaseOid`, `baseMoved`, and
`strictBaseFreshness`. `pr merge` runs the same preflight itself before
sending the merge, against the base branch it fetches at that moment, so a
skipped, failed, or stale preflight never leads to a merge; under the strict
policy the head must contain that fetched base. Merge still uses the existing
atomic expected-HEAD mutation; no read-only check can make GitHub's base
comparison atomic, and without the strict policy none is needed. Neither preflight nor merge gates on unresolved review threads: declined findings stay unresolved by policy, so read them with
`pr threads list`.

Thread listing paginates both threads and comments. Replies use the original
review comment's REST `/replies` route after verifying its PR membership;
without `--body-file`, body text comes from stdin. Resolution verifies thread
membership and is idempotent. The command cannot judge whether a finding was
addressed; resolve only fully addressed findings under repository review policy.

## Default-branch health

```sh
agent-tool repo base-health
agent-tool repo base-health --branch release --limit 50
agent-tool repo base-health --wait --expect-tip <merge-oid>
agent-tool --repo checkouts/project repo base-health
```

With base freshness opt-in, two PRs that each passed CI can break the default
branch together, so shipping starts by reading its CI. `repo base-health` reads
GitHub only and runs nothing locally. `--branch` defaults to the repository's
default branch; `--limit` (1–100, default 30) is how many of the branch's most
recent push-triggered workflow runs it reads, and also caps the merges listed
in the breaking range and the merged and open PRs it reads. A report takes a
bounded number of GitHub calls: the tip, one page of runs, every page of the
tip's check runs and commit statuses when `merge.requiredChecks` is set (so a
failing required check, including an external CI status, is never missed), and, only when red, every page of the failing runs'
jobs, one comparison, and two PR listings.

It prints one JSON report and exits 0 whatever the status:

```json
{
  "repo": "owner/repo",
  "branch": "main",
  "status": "red",
  "tip": { "oid": "<live tip>", "hasRuns": true },
  "inProgress": false,
  "workflows": [
    { "name": "CI", "runId": 300, "url": "...", "headOid": "<tip>", "onTip": true, "status": "completed", "conclusion": "failure", "outcome": "failing" }
  ],
  "requiredChecks": [
    { "name": "verify", "workflow": "CI", "outcome": "failing", "conclusion": "failure", "url": "..." }
  ],
  "failingJobs": [
    { "workflow": "CI", "runId": 300, "runUrl": "...", "headOid": "<tip>", "job": "verify", "jobId": 31, "url": "...", "conclusion": "failure" }
  ],
  "lastGreen": { "oid": "<last commit where the failing workflows passed>", "workflows": ["CI"] },
  "breakingRange": {
    "from": "<lastGreen.oid>", "to": "<tip>", "truncated": false,
    "merges": [{ "oid": "<commit>", "subject": "feat: two (#8)", "pr": { "number": 8, "title": "feat: two", "url": "...", "headOid": "<PR head>" } }]
  },
  "openRepairs": [{ "number": 9, "title": "fix: repair verify", "url": "...", "references": ["300"] }],
  "limit": 30,
  "notes": []
}
```

`status` is closed: `red` when any workflow's latest run or any required check
on the tip failed (any conclusion other than success, skipped, or neutral,
including cancelled and timed out); otherwise `no-ci` when no push-triggered
workflow ran on the branch within the window, so the repository lacks CI on
pushes to it; otherwise `pending` while a run or required check is unfinished;
otherwise `green`. Each workflow is represented by its latest push run on the
branch, `onTip` saying whether that run is on the tip: a merge that path
filters skip neither hides nor clears a failure, and `tip.hasRuns` false says
the tip's runs have not started or were skipped. A required check absent from
the tip, such as a PR-only job, is `missing` and decides nothing. A required
check with a `workflow` counts that workflow's runs and every same-named run
that cannot be attributed to another listed push run (another event or app);
when several report the name, any failure fails it and any unfinished run
keeps it pending.

When red, `failingJobs` lists each failing job with its run and job links, and
a failing required check outside those runs by its own link. `lastGreen` is the
oldest of the failing workflows' last passing runs in the window, so
`breakingRange` covers every one of them: each commit from there to the tip,
oldest first and at most `--limit`, with the PR that merged it, matched by
merge commit or else by its `(#123)` or merge-commit subject. Without a
passing run in the window both are null and a note says to raise `--limit`.
`openRepairs` lists open PRs whose title or body cites a failing run or job id,
so a second session finds a repair already under way; a repair PR names the
failing run in its body for that reason.

Pass `--wait` to poll until base health settles: `no-ci`, `green` with
`tip.hasRuns: true`, or `red` when a failing workflow is `onTip`, a required
check on the tip failed, or the tip's own runs finished (`tip.hasRuns: true`
and `inProgress: false`). A failure carried over from an earlier commit while
the tip has not yet run or still has in-progress runs keeps waiting so a repair
merge onto a red base does not settle prematurely on the previous commit's
failure. With `--expect-tip <oid>`, polling waits until the branch tip equals
`<oid>` or advances to a descendant containing `<oid>` before accepting a
settled status, so a stale branch read right after a merge cannot settle on the
previous tip. `--timeout` (0–86400 seconds, default 600) and `--interval`
(1–60 seconds, default 15) bound the wait; all three options require `--wait`.
Like `pr checks --wait`, each GitHub read is bounded by the remaining wait
deadline and transient GitHub failures are skipped while time remains (if the
final poll fails transiently after an earlier snapshot, the last observed
snapshot is returned with `timedOut: true` and a note). `--wait` adds
`timedOut` (`false` when settled, `true` when the deadline expires with an
explanatory note in `notes`), still prints the complete JSON report on stdout,
and exits 0 on settled `green` or `no-ci` and 1 on `red` or `timedOut: true`.
Without `--wait`, the command keeps exiting 0 whatever the status.

## Checkout cleanup

```sh
agent-tool repo cleanup <PR-number> <shipped-head>
agent-tool repo cleanup <PR-number> <shipped-head> --apply
agent-tool repo cleanup <PR-number> <shipped-head> --apply --keep-branch
```

Cleanup previews by default and requires a confirmed MERGED same-repository PR
at the exact shipped HEAD. It refuses a PR whose head is the default branch or
a `branch.exempt` branch, since those are shared rather than feature branches;
that guard is why the `--apply` form runs without approval (class `share` in
[permissions](permissions.md)). It preserves dirty or unrelated branches, rejects
local/remote feature branches that moved, fetches the default branch, verifies
it contains the merge commit, only fast-forwards an existing local default, and
advances matching `refs/remotes/<remote>/<default>` tracking refs to the fetched
tip so the checkout does not appear ahead of its upstream until the next manual
fetch. `--keep-branch` updates the checkout while preserving both feature refs.
Otherwise it removes the matching local branch, even after a squash merge or
when the remote branch is already absent, deletes the matching remote ref
through GitHub REST (avoiding pre-push hooks), and prunes stale matching
`refs/remotes/<remote>/<feature>` tracking refs still pointing at the shipped
HEAD. Local pruning uses the confirmed
PR and exact shipped commit rather than Git's ancestry-based merged-branch test.
If the feature branch is checked out in another worktree, cleanup fails after
updating the default branch and preserves both feature refs. GitHub's DELETE ref
API has no atomic expected-OID argument: the ref is rechecked before deletion,
but a concurrent update between those calls remains a limitation. A DELETE that
fails transiently may still have landed, so before sending it again cleanup
rereads the PR (still `MERGED` at the shipped head and merge commit) and the
remote ref: an absent ref counts as deleted, a moved one stops cleanup, and an
unchanged one is deleted again, within the same retry budget as reads.

The result is JSON on stdout, and so is a failure once `--apply` starts
changing the checkout; a guard that refuses before any change reports on
stderr, so keep stderr out of pipes that parse the result. The switch,
fast-forward, and local branch deletion capture the output of Git and its
hooks, so nothing reaches stderr on success, and a caller whose stderr pipe
lost its reader, as with `2>&1 | jq` once `jq` rejects non-JSON text, cannot
kill Git between steps with SIGPIPE. A failed step's `error` names Git's exit
status or signal and the tail of its stderr. Cleanup
reports completed steps if a later step fails; `deleted-local-branch` records a
local deletion, while an already absent branch needs no deletion step. Verify the
local feature ref is absent before reporting pruning complete. Dependency/hook
setup, live deployment checks, and pruning ephemeral checkouts created for the
task remain workflow steps outside `repo cleanup`. The `ship-pr` and `reset`
skills document that pruning: previewing cleanup before removing an ephemeral
worktree that holds the shipped branch, and removing standalone named task
clones after verification while preserving standing and numbered clones. Fork
cleanup requires explicit manual remote handling and is refused by this command.

## Orphaned branches

```sh
agent-tool branch abandon <branch> <head> [--body-file file]
agent-tool branch abandon <branch> <head> [--body-file file] --apply
agent-tool branch prune
agent-tool branch prune --apply
```

Sessions working in parallel sometimes make the same change: one ships it, and
the other's branch, pushed or not and with or without a PR, leads nowhere.
`branch abandon` retires such a branch at the head its owner names. Before
changing anything, it refuses:

- the default and `branch.exempt` branches, and a protected branch;
- a long-lived branch: one PRs have merged into, or that more than one PR
  merged from;
- a branch with 100 or more PRs, more than it reads;
- a head that a PR merged (`repo cleanup` prunes that);
- a branch heading more than one open PR;
- the base of an open PR, since GitHub would close that PR, which may be
  another session's work;
- an open PR, GitHub branch, or checked-out branch at any other commit;
- a branch with nothing to abandon (no open PR, no GitHub branch, no local
  branch it may delete), which usually means a wrong head.

Both commands read protection the same way: a classic protection rule (also
visible without admin rights as a rule that forbids deletion), a ruleset
`deletion` rule, or a rule list too long to read whole.

An open PR needs `--body-file`, which becomes its closing comment, so whoever
finds the PR later learns what superseded it. With `--apply`, abandon:

1. switches to the updated default branch first (advancing matching
   `refs/remotes/<remote>/<default>` tracking refs), as cleanup does, when the
   checkout has the branch checked out (clean and at the head), so a switch
   that cannot happen (the default branch checked out in another worktree, or
   a diverged local default) stops it before anything on GitHub changes;
2. closes the open PR, after checking again that no PR targets the branch;
3. deletes the GitHub branch and prunes stale matching
   `refs/remotes/<remote>/<branch>` tracking refs at the abandoned head;
4. deletes a local branch at the head. A local branch at any other commit,
   whether ahead, behind, or diverged (`localBranch: "moved"`), or checked out
   in another worktree (`"elsewhere"`, naming the `worktree`), is kept.

The result is JSON naming the `completed` steps, as for cleanup. Its `--apply`
belongs to the `release` class in [permissions](permissions.md), since it can
delete commits no PR holds. Harnesses whose rules cannot match a flag apply
the stricter class to the whole command, so the previews of abandon and prune
ask for approval too.

`branch prune` finds what earlier work left behind. It reads every branch on
GitHub with the same-repository PRs opened from it, and lists under `prune` the
branches `--apply` deletes: those where a PR at the branch's tip `merged` or
was `closed`, none is open, and no PR ever merged into the branch. GitHub keeps
those commits on the PR, whose page can restore the branch. Under `keep` it
lists the rest with a reason:

- `default` and `exempt` branches;
- `protected`: protected as described above;
- `nonconforming`: a name the repository's branch naming policy rejects, such
  as `gh-pages` where policy asks for `<type>/<topic>`; with no policy every
  name passes;
- `open-pr`: the head of an open PR;
- `pr-base`: the base of an open PR, since deleting a base closes its PRs;
- `shared`: a long-lived branch that merged more than once or that PRs merged
  into, such as a `staging` branch missing from `branch.exempt`;
- `moved`: commits pushed after its last PR;
- `contained`: no PR and nothing the default branch lacks, as for a deploy
  branch updated only by direct pushes;
- `unmerged`: commits on no PR and not on the default branch, with `aheadBy`;
- `unread`: facts GitHub did not fully report, or a comparison it refused, such
  as of unrelated histories. Any other failed read ends the scan.

Only the owner of a `contained` or `unmerged` branch can judge it: once its
change is known to be superseded, abandon it. The scan reads each branch's PRs
with the branch list, then makes one call per branch whose PR ended (did PRs
merge into it?) and one per branch without a PR (how far ahead is it?), so a
repository with hundreds of stale branches takes a while and spends rate limit.

Each deletion rereads the branch first and reports one that moved (`moved`) or
disappeared (`absent`) without deleting it. Right before each deletion,
including a resend after a failure in transit, it refuses one that an open PR
now comes from or targets, since GitHub would close that PR. A failed deletion
is reported for that branch and makes the command exit 1. The report also gives
`deleteBranchOnMerge`, GitHub's setting that deletes a merged PR's branch on its
own. Prune changes no local branch, though it prunes stale matching
`refs/remotes/<remote>/<branch>` tracking refs at each deleted branch's tip. Its
`--apply` belongs to the `release`
class: unlike cleanup, which acts on the one PR its caller merged, it deletes
branches across the repository, whoever owns them.

## Process teardown

```sh
agent-tool proc start --label site -- bun run dev
agent-tool proc list
agent-tool proc stop <id>
agent-tool teardown
agent-tool teardown --apply
```

Work is not finished while it leaves processes running. `proc start` runs a
long-lived command (a dev server, a static server for measurements, a watcher)
in the current directory, in its own process group, with output in a private
`agent-tool-proc-*` log, and records it under the Git common directory
(`agent-tool/processes/`), so every worktree, session and harness of the clone
sees it. It prints a JSON receipt with the record `id`, `pid` and `log`; a
command that exits within its first 300 ms is reported with its exit status (or
`signal`, exiting 128 plus its number), and
one that cannot start returns 127 or 126 without a record. Processes a quickly
exiting command leaves in its group (`sh -c 'server &'`) stay recorded. Children see
`AGENT_TOOL_PROCESS=<id>`. `--keep` marks a process the user asked to keep
running past the work.

`proc list` reads each record against the live process table: `running` while
the leader runs, `orphaned` when only its children remain, `exited`, or
`replaced` when the leader's pid now names a different process (its start time
differs), which is never signalled. Members are the group plus live descendants
that left it; their listening TCP ports come from `lsof`, and zombies count as
exited. `proc start`, `proc stop` and `teardown --apply` remember the members
they see, by pid and start time, so a descendant that left the group is still
stopped after its parent exits. Once the leader has gone, its pid and group id
can be reused, so a member counts only when it was remembered or carries the
record's `AGENT_TOOL_PROCESS`, even if it detached after the initial snapshot;
macOS hides that variable for protected system binaries. `proc list` and
`teardown` without `--apply` write nothing. `proc stop` sends
SIGTERM to the group and to members outside it, SIGKILL after the grace period
(five seconds by default), and removes the record once nothing remains.

`teardown` reports, for the repository holding the working directory:

- `leftover`: recorded processes still running without `--keep`;
- `kept`: those started with `--keep`;
- `finished`: records whose processes have ended;
- `untracked`: other processes whose working directory is inside the
  repository, with their listening ports, excluding agent-tool's own ancestors
  (the harness and shell that ran it) and pipeline siblings that do not listen;
- `sessionShells`: the agent session's background shells that still run, each
  `{ pid, ageSeconds, shell, chars }`, oldest first (described below);
- `worktrees`: worktrees added to the repository, which may need removing;
- `unavailable`: inspections that could not run (`lsof` missing or failing);
- `skipped`: record files that could not be read;
- `notes`: why a list is empty without having been looked for, such as
  `sessionShells` when no agent harness runs teardown.

It exits 1 while a leftover runs, an untracked process listens on a port, or an
inspection is unavailable or a record unreadable, since a running process could
then go unseen. `proc start` refuses to start anything when `ps` cannot run.
`--apply` stops leftovers and removes finished records; it never signals
untracked processes or kept ones, and never removes worktrees, since they may be
someone else's. Stop those deliberately, then run `teardown` again. An unrecorded
descendant that outlives its parent, leaves the group, and clears or hides its
ownership tag cannot be recovered by ownership inspection. If it also changes
out of the repository, cwd inspection cannot report it either. From a matrix-style
workspace, run it per checkout with `--repo <checkout>`.

### Session shells

An agent harness (Antigravity CLI, Claude Code, Codex, OpenCode and others) runs each command it
is given, in the background or not, as a `-c` shell of its own process, and a
wait loop or watcher started in the background stays one of those shells for as
long as it runs, wherever its working directory is. `sessionShells` lists them:
teardown walks up from itself to the nearest process whose program is a known
harness (`agy`, `claude`, `codex`, `opencode`, and a few others, including an
interpreter running a script of that name) and reports that process's other
children that are shells given `-c`, including those it started through a
sandbox that stays their parent (`bwrap`, `codex-linux-sandbox`,
`sandbox-exec`). The shell that ran teardown, everything teardown starts, and
recorded processes, which are reported as records, are left out. Without a
harness above it, the list is empty and `notes` says so; inside a sandbox with
its own process namespace, teardown sees neither the harness nor its other
shells.

Each entry gives the shell's `pid`, its `ageSeconds`, its own name as `shell`
(`zsh`, `bash`, `rbash`, `bash5.2`), and in `chars` the length of its
arguments, never the arguments themselves: a script may carry secrets, and
teardown output is pasted into transcripts and PRs. Run
`ps -ww -o command= -p <pid>` to see one. A process counts as a shell given
`-c` only when its own name, the first word `ps` shows, is a known shell and a
`-c` option (`-c`, `-lc`, `--command`) comes before any script file, past
options that take a value (`-o pipefail`, `-eo pipefail`, fish's `-C`). A shell
renamed with `exec -a`, one whose path holds a space, or one a wrapper runs
(`timeout 60 bash -c`) is therefore not listed. The list can miss a shell, but
it never prints one's script.

`untracked` hides by identity, not by reading command lines: a listed session
shell, or a sandbox the harness owns, whose working directory is in the
repository shows as
`<name> <arguments hidden; ps -ww -o command= -p <pid> shows them>` and keeps
its pid, cwd and ports. A sandbox is hidden whether or not a shell still runs
inside it, since it keeps the script it was given after that shell replaces
itself with a program. Every other entry, including a shell this detection
misses, shows its full command line as `ps` does.

The list is informational. Teardown does not judge whether a shell can finish,
since a shell's script cannot be read reliably enough to prove that; it never
fails because of one, and `--apply` never stops, suspends or signals one, since
some may be another delegate's live work in the same harness. A session shell
whose working directory is in the repository is also listed in `untracked`,
where a listening one fails teardown like any other untracked listener. Check
each entry's age and, where needed, its full command, and stop the ones your
work started yourself.

To avoid leaving such shells behind:

- Wait on a process ID (`while kill -0 "$pid" 2>/dev/null; do sleep 5; done`)
  rather than on a search of command lines.
- When you must search, use a pattern that cannot match the waiting shell's
  own command line, such as `pgrep -f '[r]elease verify'`: a plain
  `until ! pgrep -f "release verify"` finds itself and never ends.
- Give every wait a bound, and check `sessionShells` before reporting work done.

## CI aggregate gates

The aggregate job must run with `if: always()`. Pass GitHub's `needs` JSON to:

```sh
agent-tool ci gate /tmp/needs.json --policy scripts/checks/ci-gate.json
```

Use `-` for stdin. Without policy every supplied job must succeed and an empty
set fails. A policy can require missing jobs, explicitly permit skipping, and
bind conditional jobs to a successful scope job's exact string output:

```json
{
  "required": ["changes", "lint", "test"],
  "allowSkipped": [],
  "conditional": [
    { "job": "native", "source": "changes", "output": "native" }
  ]
}
```

`true` requires success; `false` requires skipped. Missing/unknown outputs,
failed scope jobs, and incorrectly skipped required jobs fail. Repository path
classification and job selection stay in the repository.

## CI timings

`ci timings` reads GitHub Actions through `gh`, prints JSON, and changes
nothing. It finds the jobs that hold a workflow's wall clock, for the
`optimize-ci` skill:

```sh
agent-tool ci timings --workflow ci.yml --gate "CI gate" --event pull_request --limit 80
agent-tool ci timings --run <run-id> [--min-seconds 10]
agent-tool ci timings --job <job-id> [--top 25]
agent-tool ci timings --json --workflow ci.yml [--since 2026-09-22] [--limit 100] [--gate "CI gate"] [--turbo-cache] [--known store.json] [--jsonl]
```

- The summary reads the latest successful runs of `--workflow` (a file name
  such as `ci.yml` or a numeric id; `--limit`, default 50, at most 200;
  `--branch` and `--event` filter them) and leaves out re-run attempts, whose
  jobs mix timestamps, runs in which no job executed, and runs without the
  `--gate` job; a `--gate` that names no job in any run exits 1. Wall clock runs
  from a run's creation to the gate job's end, or to its last job's end without
  `--gate`. It reports wall clock and first-job start lag (median, p90, min,
  max), how often each lane finished last among the jobs that ended before the
  gate started (or before it ended, when most jobs ended after it started,
  which it takes to mean the gate polls them rather than `needs` them), and per
  job its duration, the share of runs in which it took at least
  `--threshold` minutes (default 2), and its start lag. A lane is a job name
  without shard counters such as `1/3`.
- `--run` lists one run's jobs, longest first, with their start offset and the
  steps that took at least `--min-seconds`.
- `--job` reads one job's log: each Turbo task's cache result (`hit`, `miss`,
  or `bypass`) and Bun test files ranked by summed case durations, keyed by
  task so the same path in two packages stays apart. Files a replayed task
  printed are marked `cached`, since their durations come from the run that
  filled the cache. Bun omits the duration of very fast cases; they count in
  `casesWithoutDuration`.

- `--json` exports one workflow's completed runs for reports (see below).

Every argument is checked before the first GitHub read; mixing one mode's
options with another's exits 1.

### CI timings export

`ci timings --json --workflow <file|id>` prints one stable JSON object
(`schemaVersion: 1`) describing every completed run of the workflow, whatever
its conclusion, as of its latest attempt (GitHub lists a re-run run once, so an
earlier attempt's conclusion and timings are not reported); `--branch` and `--event` filter as above, and no run
carries its branch name. `--since YYYY-MM-DD` reads every run created on or
after that UTC date (at most `--limit`, default and maximum 20000); GitHub
serves at most 1000 runs per filtered query, so the listing halves any
created-date window that holds more. Without `--since` it reads the latest
`--limit` runs (default 100, at most 1000). Every listing is bounded by
creation time (up to the second it starts) and keeps only completed runs, so
runs that start or finish while it pages cannot shift a page. Reads are
serial: one listing read per 100 runs (plus a few per crowded window), then one
jobs read per run, so 4,500 runs of `a2f0/tearleads` `ci.yml` over 90 days cost
about 4,600 reads and most of an hour, near GitHub's 5,000 an hour. Pass
`--known <file>` (an empty file, a JSON array of `{id, attempt}` objects, an
object with a `runs` array such as an earlier export or caller run store, or
`--jsonl` output—tolerating a truncated final line after a complete record from
an interrupted stream; write a resumed stream to a new file or remove any
partial trailing line rather than appending directly to an interrupted file;
optional `repo`, `workflow`, and `gate` fields must match
when present) to skip the
per-run jobs and log reads for finished attempts the caller already holds, so
incremental refreshes scale with new runs rather than window size. Runs in
`--known` with a null or empty `conclusion`, a non-`completed` `status`, or
(with `--turbo-cache`) an omitted `turbo` field (or an export marked
`turboCache: false`) are still fetched; an explicit `turbo: null` counts as
already checked so expired logs are not retried on every refresh. Pass `--jsonl`
with `--json` to stream one
`{"type":"run","repo":...,"workflow":...,"gate":...,"run":...}` JSON line per
fetched run followed by a final
`{"type":"summary",...}` line containing the top-level
metadata and `summary`, so callers can save progress incrementally without
losing work if interrupted. When GitHub reports a rate limit, the export waits
for the core limit's reset time from `gh api rate_limit` (at most about an
hour), or a minute per attempt when the core limit is not exhausted (a secondary
limit), and reads again, up to three times per read. A `--gate` that names no
job that ran in any run exits 1 when no runs were skipped via `--known` (without
reading job logs, and in `--jsonl` mode runs are buffered until `--gate` is
confirmed so nothing is streamed on a mistyped gate); when runs were skipped via
`--known`, it warns on stderr instead of failing. With `--turbo-cache`, plain
`--json` reads job logs after all jobs reads and the gate check, while `--jsonl`
reads each run's logs as it streams (after `--gate` is confirmed): one read per
executed job (about 30 per `ci.yml` run, so a few days per hour); a log GitHub
no longer serves (HTTP 404 or 410) counts as `null`, and any other failure
exits 1.

An example, from a real run with its job list cut to one job:

```json
{
  "schemaVersion": 1,
  "repo": "a2f0/tearleads",
  "workflow": "ci.yml",
  "branch": null,
  "event": null,
  "gate": "CI gate",
  "since": "2026-09-22",
  "limit": 20000,
  "turboCache": true,
  "listed": 1,
  "skipped": 0,
  "complete": true,
  "summary": {
    "runs": 1,
    "reruns": 0,
    "conclusions": { "success": 1 },
    "excluded": { "reruns": 0, "notSuccess": 0, "noJobs": 0, "missingGate": 0 },
    "wallMs": { "p50": 2561000, "p90": 2561000 },
    "startLagMs": { "p50": 6000, "p90": 6000 },
    "lastToFinish": [{ "lane": "core / Rust and WASM core", "runs": 1 }],
    "turbo": { "hit": 52, "miss": 53, "bypass": 0 }
  },
  "runs": [
    {
      "id": 50814159731,
      "attempt": 1,
      "event": "push",
      "conclusion": "success",
      "createdAt": "2026-12-21T13:44:50Z",
      "startedAt": "2026-12-21T13:44:50Z",
      "updatedAt": "2026-12-21T14:27:31Z",
      "wallMs": 2561000,
      "startLagMs": 6000,
      "lastToFinish": "core / Rust and WASM core",
      "turbo": { "hit": 52, "miss": 53, "bypass": 0 },
      "jobs": [
        {
          "id": 156819696446,
          "name": "core-wasm / Build core WASM",
          "lane": "core-wasm / Build core WASM",
          "conclusion": "success",
          "startedAt": "2026-12-21T13:44:57Z",
          "completedAt": "2026-12-21T13:52:54Z",
          "durationMs": 477000,
          "queueMs": 6000,
          "turbo": { "hit": 0, "miss": 1, "bypass": 0 }
        }
      ]
    }
  ]
}
```

- Top level: the filters as given (`null` when absent), the effective `limit`,
  `listed` (completed runs matched in the window), `skipped` (listed runs
  omitted because `--known` already held that finished attempt), and `complete`,
  false when `--limit` or GitHub's cap stopped the listing before the last
  matching run (a single second holding more than 1000 runs, which GitHub cannot
  list in full). When `--known` skips runs, `runs` and `summary` cover only the
  newly fetched runs.
- `runs` are newest first. Times are GitHub's ISO strings; durations are
  integer milliseconds. `startedAt` is the attempt's start. `wallMs` runs from
  the attempt's start (`createdAt` for attempt 1, `startedAt` for a re-run) to
  the `--gate` job's end, or the last job's end without `--gate`;
  `startLagMs` to the first job's start; `lastToFinish` is the lane that
  finished last among the jobs the gate waited for, by the summary's rule.
  All three are `null` when no job ran or the named gate job is missing. A
  run lists only the jobs of its listed attempt.
- `jobs` are in start order. `durationMs` is `null` for a job that did not run
  (skipped, or missing a timestamp); `queueMs` is the time from the job's
  creation to its start, `null` when either is missing.
- `summary.conclusions` counts every reported run by its latest attempt's
  conclusion (`unknown` when GitHub gives none) and `reruns` counts runs whose
  latest attempt is above 1. `wallMs`,
  `startLagMs` (nearest-rank `p50` and `p90`; 0 when `summary.runs` is 0, so
  check it first), and
  `lastToFinish` cover only `summary.runs`: successful first attempts in which
  a job ran and the gate job, when named, exists; `excluded` counts the rest
  by the first reason that applies. `summary.turbo` sums every reported run.
- `turbo` keys appear on runs and jobs only with `--turbo-cache`;
  `summary.turbo` is `null` without it.
- New fields may be added; existing ones keep their names, types, and meaning
  while `schemaVersion` stays 1.

## Release decisions and verification

```sh
agent-tool release plan package.json --github-output
agent-tool release verify @owner/package 1.2.3 <merge-oid> --workflow 'Publish npm package'
```

Plan reads npm's public registry, pins scoped registry resolution too, and
publishes only an unpublished stable x.y.z newer than `latest`. It refuses
private packages unless `--allow-private-source` is explicit. That option supports
private source workspaces whose build generates a publishable consumer manifest;
the repository must still validate the generated package before publishing. It
does not rewrite the source or artifact. Plan requires first publication to be handled explicitly when
no existing registry package is found. `--github-output` appends only
`publish=true|false` to the Actions output file; without it no file is written.
The command does not publish. Install the pinned agent-tool before running it;
agent-tool itself can invoke the source CLI before dependency installation.

Verify waits for the latest workflow run matching the exact merge SHA, then
polls npm for the requested version; once the publishing workflow run has
completed with `success`, subsequent propagation polls query npm only instead
of re-polling `gh run list`. A failed publishing workflow fails immediately;
propagation delays (HTTP 404, or 404/410 on the tarball) and transient npm
registry errors (HTTP 429, 5xx, or network/timeout errors) keep polling and
time out with the last reason. Terminal registry errors (other 4xx statuses,
redirects, malformed JSON, mismatched `gitHead`, integrity, or embedded
manifest) fail immediately. It verifies package identity,
registry gitHead when present, SHA-512 tarball integrity, and the package.json
inside the tarball. Tarballs must come from HTTPS registry.npmjs.org, are capped
at 100 MiB, and are read with `tar -xzOf` without extraction to disk. `tar` must
be on PATH. Reports include workflow URL and artifact integrity. Timeout and
interval use the same options and per-call limits as PR checks; without
`--timeout` it waits 3600 seconds, since publishing runs can take most of an
hour before npm propagation. Project-specific deploy previews,
health checks, trusted-publishing credentials, and release artifacts remain local.

## Durable validation groups

```json
{
  "label": "verify",
  "steps": [
    { "label": "types", "command": ["bun", "run", "typecheck"] },
    { "label": "tests", "command": ["bun", "test"] }
  ]
}
```

Relative run-group plan paths are resolved from the repository root, including
when invoked from a subdirectory; child steps also run from that root.

```sh
agent-tool run-group scripts/testing/verify.json [--on-fail tail|full]
agent-tool runs list --head <tested-head>
agent-tool runs list --branch chore/maintenance --since 2026-10-01
```

Steps run sequentially through the same private-log runner as `run`, preserving
exit status and hooks. The report records HEAD/tree/branch plus staged, tracked,
and nonignored untracked content fingerprints before/after, monotonic durations,
and per-step log receipts. Every step is recorded as running before launch;
SIGINT, SIGTERM, or SIGHUP to the coordinator is forwarded to the running step,
starts no further step, and finalizes the report as failed (`Interrupted by
<signal>.`) before the coordinator terminates by that signal. A signal handled
after the group has finished changes neither its report nor its exit status. A SIGKILLed
coordinator leaves an incomplete record, never a passed group. A child
signal fails its step and finalizes the group report. Group stdout is one JSON
report containing the per-step receipts. Failure
stops subsequent steps; source changes invalidate a zero-exit command (exit 1),
while a failing step that also changes source state preserves its own exit code
and receipt and records the drift in `error`. On failure, local runs print the
compact 4 KiB / 40-line tail to stderr (`--on-fail tail`), whereas CI (`CI`
truthy), nested invocations (`AGENT_TOOL_RUN_NESTED=1`), or `--on-fail full`
emit the failing step's bounded sanitized log (up to 512 KiB) to stderr after
the JSON report, wrapped in `::group::Failed step log: <label>` /
`::endgroup::` for top-level GitHub Actions runs (`GITHUB_ACTIONS` truthy)
unless the log already contains its own group markers.
Reports are atomically updated under the common Git directory's
`agent-tool/runs/`, persist across branch cleanup, and are not committed.
Ignored dependencies/build outputs are excluded from source fingerprints. An
untracked nested Git repository, which Git lists as one `dir/` entry, is
fingerprinted the same way from its own root: its HEAD commit (or `unborn`),
its changes against HEAD, its staged changes, and its own nonignored untracked
files, so a commit or edit inside it changes the fingerprint. Dirty submodules
are refused because a parent Git diff cannot fingerprint their contents.
Applications must retain richer artifact/test-plan completeness checks; a
process exit alone does not establish that every expected task ran. Reports
and private logs have no automatic pruning; remove inspected local artifacts
when no longer needed.

## Reviews

`reviews` reads the local review ledger without requiring a Git checkout:

```sh
agent-tool reviews list [--repo owner/name] [--branch name] [--head oid] [--since ISO-date] [--json]
agent-tool reviews stats [--repo owner/name] [--since ISO-date] [--include-backfill] [--json]
agent-tool reviews sync [--full] [--dry-run] [--timeout ms] [--json]
```

The ledger stores immutable, write-once JSON files under
`${AGENT_TOOL_REVIEWS_DIR:-${XDG_STATE_HOME:-~/.local/state}/agent-tool/reviews}/v1/<YYYY-MM-DD>/<id>.<event>.json`
(`schemaVersion: 1`, `source: "live" | "backfill"`):

- **`started`**: written once the review input is pinned (`id`, `at`, `repo`,
  `branch`, `prNumber`, `reviewer`, `requestedModel`, `effort`, `effortSource`,
  `baseCommit`, `headCommit`, `diffBytes`, `changedFiles`, `timeoutMs`,
  `maxAttempts`, `requestedBy`, `agentToolVersion`, `machineId`; optional
  metadata fields may be `null` on `backfill` events).
- **`finished`**: written when the review completes, fails, or is interrupted
  (`id`, `at`, `durationMs`, `attempts`, `actualModel`, `outcome`, optional
  `usage` and `costUsd`).
- **`carried`**: written when `review carry` returns `ok: true` (`id`, `at`,
  `repo`, `branch`, `reviewedHead`, `head`, `baseCommit`).

Reading pairs each `started` event with its matching `finished` event. An
unpaired `started` event is derived as `abandoned` once
`timeoutMs * maxAttempts + 60s` has elapsed, and `in-progress` before that.
Malformed, oversized, duplicate, orphan, or symlinked files are reported under
`skipped` rather than failing the command. When `--since` is given, date
directories more than one calendar day before its UTC date are skipped without
reading or parsing (keeping a one-day margin for events stored under a local
negative-offset date or crossing UTC midnight), so malformed files in older
directories do not appear under `skipped`.

`reviews stats` groups runs by `(reviewer, actualModel, effort)` (keeping
unverified or unknown `actualModel` values separate as `null` / `unknown`),
reports blocking rates (`BLOCKER` or `MAJOR` over reviewed runs), failure
counts by closed `reason`, duration percentiles (`p50`, `p90`, `max` — excluding
`backfill` runs by default until `--include-backfill` is passed), and rounds
per branch (distinct reviewed `headCommit`s ordered by earliest `startedAt`,
tie-broken by `id`, taking the most severe verdict when multiple reviewers
review the final head; failed runs, extra reviewers on the same head, and
`carried` heads do not add rounds).

### Structured PR review summary blocks

When the local ledger holds reviews matching the branch's commits, `pr open`
appends a concise summary line and a machine-readable HTML comment block:

```text
Reviewed by claude (xhigh): 2 rounds (3 runs), final verdict CLEAN on abc1234, 2m31s total.
<!-- agent-tool:reviews v1 {"schemaVersion":1,"rounds":2,...} -->
```

Characters `<`, `>`, and `--` inside the JSON payload are escaped as
`\u003c`, `\u003e`, and `\u002d\u002d` so the comment never terminates early.
With no matching local reviews, `pr open` leaves the body untouched. After
`pr merge` confirms `MERGED`, it refreshes the block in place (non-fatally),
leaving the rest of the body byte-for-byte unchanged and unioning entries by
run `id` and carried heads so a partial multi-machine ledger never shrinks an
existing block. `pr merge` sends `commitBody=""`, so the block stays out of Git
history. `agent-tool pr reviews check [--require]` validates any summary block
in the current PR's body and lists any local ledger runs not yet reflected in
it.

### Syncing to private R2

`agent-tool reviews sync` uploads immutable v1 ledger events from the local
ledger to a private S3-compatible bucket (such as Cloudflare R2) under
`<prefix>/v1/events/<YYYY-MM-DD>/<file>.json`. Configuration lives in a separate
optional file, `${AGENT_TOOL_TELEMETRY_CONFIG:-${XDG_CONFIG_HOME:-~/.config}/agent-tool/telemetry.json}`
(never `config.json`, which rejects unknown keys on older pins):

```json
{
  "schemaVersion": 1,
  "reviews": {
    "enabled": true,
    "bucket": "example-reviews-bucket",
    "endpoint": "https://<account-id>.r2.cloudflarestorage.com",
    "region": "auto",
    "prefix": "reviews",
    "credentials": {
      "envFile": "/path/to/reviews-uploader.env",
      "accessKeyIdEnv": "AGENT_TOOL_REVIEWS_R2_ACCESS_KEY_ID",
      "secretAccessKeyEnv": "AGENT_TOOL_REVIEWS_R2_SECRET_ACCESS_KEY"
    },
    "postMergeTimeoutMs": 5000
  }
}
```

Raw credentials in `telemetry.json`, non-HTTPS endpoints (outside loopback test
endpoints), credential env var names outside the `AGENT_TOOL_REVIEWS_*` prefix,
and telemetry configs, credential env files, or ledger directories resolving
inside any enclosing Git checkout (invoking directory, `--repo` target, parent
checkouts of nested/sibling worktrees and submodules, or a `$HOME` initialized
as a Git repository) are rejected. Credentials resolve
from environment variables first, then `credentials.envFile` (plain `KEY=VALUE`
lines parsed without a shell). When `telemetry.json` is absent or
`reviews.enabled` is `false`, `reviews sync` is a zero-exit no-op. Each upload
serializes the validated event record (dropping unknown fields) with
`If-None-Match: *` write-once semantics (HTTP 412 is recorded as already synced
without overwriting remote objects) using cancellable SigV4 `fetch` requests
(capped at 30 seconds per request), unaffected by ambient `AWS_SESSION_TOKEN` or
`S3_SESSION_TOKEN` variables.

Incremental sync tracks uploaded event paths in `<ledgerDir>/synced.json`
(`0600`), keyed to the active `(bucket, endpoint, prefix)`, so steady-state
syncs skip reading or parsing files already recorded in `synced.json` (still
checking for regular non-symlink files and pruning deleted local entries) and
upload only new events without listing remote keys. Pass `--full` to scan and
re-validate every local file, reconcile against the bucket's remote listing,
and rebuild `synced.json`,
`--dry-run` to preview pending uploads (`status: "preview"`) without writing,
and `--timeout <ms>` (up to 3,600,000ms) to abort slow requests and exit 1 with
`status: "partial"` while persisting keys uploaded before stopping. After `pr
merge` confirms `MERGED`, agent-tool runs a best-effort sync bounded by
`postMergeTimeoutMs` (default 5000ms), logging at most one stderr warning on
failure without changing the merge exit status.

## Diagnostics

`toolchain check` compares simple numeric `.mise.toml` pins with executables
actually resolved on PATH. It reports expected/resolved/actual versions and
fails unsupported pin syntax instead of claiming compatibility. It does not
install tools or activate mise. Put pinned installations first on PATH.

`toolchain env [--json]` reads `.mise.toml` (falling back to `mise.toml`) and
`rust-toolchain.toml` from the repository root without running `mise trust`,
resolves each declared tool's local install directory under
`MISE_DATA_DIR/installs`, `XDG_DATA_HOME/mise/installs`, or
`~/.local/share/mise/installs` (including kebab-cased aqua/github slugs, direct
`bin/`, direct executable directories, nested `<subdir>/bin`, and nested archive
directories such as `shellcheck-v0.12.0/shellcheck`), and resolves
`rustToolchain` from `rust-toolchain.toml` (`[toolchain].channel`) before
falling back to `.mise.toml`'s `rust` pin when it names a rustup toolchain
(`stable`, `beta`, `nightly[-YYYY-MM-DD]`, or `x.y[.z]`). Empty or uninstalled
directories stay off `PATH` and are reported in `missingTools`. Default output
prints shell-safe single-quoted `export PATH='...':"$PATH"` and
`export RUSTUP_TOOLCHAIN='...'` lines on stdout (writing any missing tools to
stderr so stdout stays safe to `eval`); `--json` prints `{ file, installsRoot,
pathDirs, pathPrefix, rustToolchain, tools, missingTools }` and exits 0.

`policy check` reads classic branch protection and the default branch's effective
rules, then compares required check contexts with `merge.requiredChecks`. It
never changes protection. Workflow names and conditional aggregate dependencies
still require inspection of repository YAML; an API check context alone cannot
prove the workflow-to-job mapping. A classic-protection 404 is reported as absent
or unavailable, while effective rules are queried independently.
