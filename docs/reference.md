# CLI reference

A CLI for independent agent code reviews, guarded GitHub PR operations, package
version management, and portable skills for Antigravity CLI (`agy`), Claude Code,
Codex, OpenCode, and Hermes.

- **Review** a committed branch with a different agent than the one that wrote
  it, using a pinned, read-only snapshot.
- **Ship** pull requests: open them, check CI, and squash-merge only the exact
  reviewed commit.
- **Version** packages: bump changed packages against an exact base and keep
  `bun.lock` in sync.
- **Share skills**: install the same workflow instructions where each harness
  discovers them, and check them in CI.
- **Render brand images**: build app icons, splash screens, favicons, and store
  graphics from the SVGs in `assets/brand/`, with every size and destination
  declared in `agent-tool.json`.
- **Capture and stage screenshots**: capture once into a store every clone
  links to, copy the captures into a website with a manifest, guarded against
  unfinished or uncommitted captures, and show them with framework-free
  gallery and carousel elements.
- **Compact output**: run noisy commands with full private logs and bounded
  diagnostics, keeping routine output out of an agent's context.
- **Free disk space**: remove only regenerable, git-ignored output from a
  repository or a matrix workspace's checkouts, and developer caches, after a
  dry run.
- **Measure page loads**: serve a build as a CDN would, time cold loads and
  screenshot the ready state through the repository's own Playwright, and
  diff screenshots pixel by pixel.
- **Probe websites**: report what a deployed site serves to search engines and
  link previews, for the bundled SEO skill.

## Install

### From npm

```sh
bun add --dev --exact @a2f0/agent-tool
# or
npm install --save-dev --save-exact @a2f0/agent-tool
```

The package ships the TypeScript source, embedded skills, and documentation
(`docs/`), with no install scripts or build step. Bun runs the executable, so
Bun must be on `PATH` wherever it runs, including npm projects and CI; without
it, the shell reports `env: bun: No such file or directory`.

Add a script such as `"agent-tool": "agent-tool"` and run
`bun run agent-tool --help`. For a command with an empty positional argument,
invoke `node_modules/.bin/agent-tool` directly, for example
`node_modules/.bin/agent-tool pr merge '' "$REVIEWED_SHA" "$REVIEW_BASE_REF"`.

To use an unreleased commit, pin its full SHA from GitHub:

```json
{
  "devDependencies": {
    "@a2f0/agent-tool": "github:a2f0/agent-tool#<full-commit-sha>"
  }
}
```

npm records a GitHub dependency in `package-lock.json` as a `git+ssh` URL, but
`npm ci` installs this public repository without SSH credentials.

### Standalone executable

Bun compiles the CLI and its skills into one executable that needs no Node, Bun,
or npm dependencies at runtime:

```sh
bun install --frozen-lockfile
bun run build
./dist/agent-tool --help
```

The executable works when copied anywhere. See [Releases](#releases) for
platform archives, a Homebrew formula, and Debian packages.

### Requirements

- Git.
- An authenticated GitHub CLI (`gh`) for `pr` commands. `pr merge` needs a
  `gh` whose `pr checks` supports `--json`; gh 2.45, still shipped by some
  distributions, fails with `unknown flag: --json`.
- An authenticated CLI for each agent you review with: `agy`, `claude`, `codex`,
  or `opencode`. OpenCode must be 2.0 or newer: its `run` takes the variant as
  `--model provider/model#variant` and runs a private server with
  `--standalone`, replacing 1.x's `--variant` and `--pure`, and `doctor`
  reports 1.x as incompatible. Turn off a reviewer you cannot use, such as one
  whose subscription lapsed, in the [user configuration](#user-configuration).
- Bun 1.3.11 or newer to run the npm package.
- Bun 1.4 or newer (resolved from `.mise.toml` via mise installs before `PATH`)
  for `versions prepare`, with either install, because it refreshes workspace
  versions in `bun.lock`.
- Bun 1.4 or newer to run `seo probe` from the npm package, because older Bun
  keeps only the last of repeated response headers, which can hide an
  `X-Robots-Tag: noindex`. The standalone executable embeds a newer Bun.

Run `agent-tool doctor` to report installed versions and the flags the tool needs
from each CLI, such as `gh pr checks --json` for merging, without calling a model.
It also lists the enabled and disabled reviewers and skips probing disabled ones.

## Quick start

These examples call `agent-tool` from `PATH`. With the npm package, use
`bun run agent-tool` or `node_modules/.bin/agent-tool` instead.

```sh
# Review the current branch with an independent agent:
agent-tool review codex
# Review another checkout against a local base, without GitHub:
agent-tool --repo ../some-project review opencode high --base main

# Create project policy, then preview and install the shared skills:
agent-tool init
agent-tool skills install
agent-tool skills install --apply
```

## Commands

For repository workflow commands added alongside these interfaces, see
[shared workflows](workflows.md).

| Command | Behavior |
| --- | --- |
| `run [--label text] [--max-bytes N] [--tail-lines N] -- <command> [args...]` | Run with full local logs and compact results; preserve exit status |
| `logs <file> [--max-bytes N] [--tail-lines N]` | Inspect a bounded, terminal-safe tail of a local file |
| `proc start [--label text] [--keep] -- <command> [args...]` | Start a long-running process in its own group, logged privately and recorded for the repository |
| `proc list` / `proc stop <id...>\|--all [--grace-ms N]` | Show recorded processes with their members and ports; stop them, SIGKILL after the grace period |
| `teardown [--apply]` | Report what the checkout still runs or holds, and list the agent session's background `-c` shells by pid, age and name, never their arguments (`sessionShells`, never failing or stopped); `--apply` stops recorded processes not started with `--keep` |
| `review auto [effort] [--base ref] [--exclude r1,r2] [--ignore-cooldown] [--context-file file] [--since-review commit]` | Pick the first available enabled non-self reviewer (per `review.order` and active cooldowns) and fall back across remaining candidates on one pinned raw-file snapshot |
| `review agy\|claude\|codex\|opencode [effort] [--base ref] [--model id] [--fallback [r1,r2]] [--exclude r1,r2] [--ignore-cooldown] [--context-file file] [--since-review commit]` | Review committed HEAD using a pinned raw-file snapshot; refuses a reviewer the [user configuration](#user-configuration) disables, and with `--fallback` reuses the same snapshot on quota/auth/unavailability/service failures |
| `review carry <reviewed-head> <new-head> [--base ref]` | Read-only against the repository and GitHub: whether a clean review of the reviewed head still covers a new head that only merged the base and prepared versions; JSON, exit 1 when it does not, and records a non-fatal local `carried` ledger event when `ok: true` |
| `reviews list [--repo owner/name] [--branch name] [--head oid] [--since ISO-date] [--json]` | Read-only: list paired review runs and carried counts from the local review ledger without requiring a Git checkout ([reviews](workflows.md#reviews)) |
| `reviews stats [--repo owner/name] [--since ISO-date] [--include-backfill] [--json]` | Read-only: summarize review runs by `(reviewer, actualModel, effort)`, blocking rates, failure reasons, duration percentiles, and rounds per branch ([reviews](workflows.md#reviews)) |
| `reviews sync [--full] [--dry-run] [--timeout ms] [--json]` | Upload pending local v1 review ledger events to the private R2 bucket configured in `telemetry.json` (no-op when absent or disabled; [syncing](workflows.md#syncing-to-private-r2)) |
| `pr open [title] [--body-file file]` | Open a same-repository PR; body from the file or stdin; appends structured review summary block from local ledger when present; branch already pushed |
| `issue open <title> [--body-file file] [--allow-duplicate]` | Open a GitHub issue in the resolved repository assigned to `@me`; rejects exact case-insensitive duplicate open titles unless `--allow-duplicate` is set, and verifies assignment |
| `pr checks [--wait] [--head oid] [--allow-behind] [--timeout seconds] [--interval seconds]` | Report or wait for the PR head's checks and whether the head is behind its live base; stop for that only under `merge.requireStrictBaseFreshness` |
| `pr cancel-runs --head <oid>` | Cancel the unfinished GitHub Actions runs of a superseded PR head |
| `pr logs [--head oid] [--max-bytes N] [--tail-lines N]` | Save each failed GitHub Actions job log of the PR head privately and show a bounded tail |
| `pr reviews check [--require]` | Read-only: validate the `<!-- agent-tool:reviews v1 ... -->` summary block in the current PR's body and report any unreflected local ledger runs |
| `pr merge <subject-or-empty> <head-oid> <base-branch>` | Run every `pr preflight` gate against the live base, synchronously squash the reviewed HEAD, non-fatally refresh its PR review summary block in place, and run a bounded best-effort `reviews sync` when telemetry is enabled |
| `push-gate hook` | Print the canonical `pre-push` body to commit as `scripts/git/hooks/pre-push` |
| `push-gate run --pre-push <remote> <url>` | The hook's whole body: built-in trust guards, then the declared `pushGate` steps as a recorded run group, with a budget warning |
| `push-gate check` | Read-only: the tracked hook is canonical and installed, and no declared step runs tests, builds, or installs without `allowSlow` |
| `branch prune [--apply]` | Preview by default; delete GitHub branches whose PR merged or closed at their tip ([orphaned branches](workflows.md#orphaned-branches)) |
| `branch abandon <branch> <head> [--body-file file] [--apply]` | Preview by default; retire a branch that will not ship: close its open PR with the file as comment, delete it on GitHub and locally at that head, and return to the default branch |
| `repo base-health [--branch name] [--limit N] [--wait] [--timeout seconds] [--interval seconds] [--expect-tip oid]` | Read the default branch's CI from GitHub: `green`, `red`, `pending`, or `no-ci`, with failing jobs, the breaking range, and open repairs; `--wait` polls until settled or timeout |
| `toolchain check` / `toolchain env [--json]` | Check simple `.mise.toml` pins on `PATH`, or resolve local mise install directories and `rust-toolchain.toml` into shell-safe `export` lines or JSON without running `mise trust` |
| `ci timings [--workflow file] [--gate job] [--limit N]` / `--run <id>` / `--job <id>` / `--json --workflow file [--since YYYY-MM-DD] [--limit N] [--branch name] [--event event] [--gate job] [--turbo-cache] [--known file] [--jsonl]` | Read-only: which jobs hold a workflow's wall clock, one run's steps, or one job log's Turbo tasks and test files; `--json` exports every completed run with per-job durations and queue times, p50/p90 wall clock, `lastToFinish` counts, re-run counts, and optional Turbo cache totals as `schemaVersion: 1` JSON; `--known` skips jobs/log reads for already-stored finished attempts and `--jsonl` streams each run before the summary ([CI timings export](workflows.md#ci-timings-export)) |
| `versions plan\|bump\|check <base-oid>` | Plan, rewrite, or check package versions against an exact base |
| `versions prepare <base-oid>` | Bump, refresh `bun.lock`, validate, and commit versions; print a JSON receipt |
| `versions resolve-conflicts` | Resolve only version-field conflicts in configured manifests |
| `dependencies check-terraform-plan <json-file>` | Read-only screening for destructive or incomplete Terraform JSON plans |
| `dependencies diff --base <ref>` | Declared dependencies added, removed, or changed in every tracked `package.json`, and the new third-party package names |
| `skills list` | List embedded portable skills |
| `skills install [--harness all\|agy\|claude\|codex\|opencode\|hermes] [--apply]` | Preview by default; install or update managed skills |
| `skills check [--harness all\|agy\|claude\|codex\|opencode\|hermes]` | Read-only CI check for current managed skills and the agent-tool version their manifest records |
| `bun install [--cwd dir]` | Frozen-lockfile install with the Bun that `.mise.toml` pins; requires an existing lockfile |
| `bun update <name[@version]>... [--cwd dir]` | Change versions of declared registry dependencies only, keeping each one's section |
| `bun update --catalog <default\|name> <name@version>... [--cwd dir]` | Change only existing root catalog entries to explicit registry specs; preserve references and catalog layout |
| `bun update --resolved <name>... [--cwd dir]` | Refresh already-resolved transitive registry names within owner ranges with owning Bun 1.4.4+; refuse any non-target resolution or manifest change |
| `bun remove <name>... [--cwd dir]` | Remove declared dependencies only |
| `bun add <name@version>... [--dev\|--optional\|--peer] [--exact] [--cwd dir]` | Add new dependencies; the one dependency verb that asks for approval |
| `bun test` / `bun x <executable> [--bun] [--cwd dir] [--log] [-- args...]` | Run the test runner or an installed executable with the pinned Bun (`--bun` runs a resolved `node_modules/.bin` script under Bun); `--log` captures output like `run` |
| `permissions show\|check [--harness all\|claude\|codex]` | Print, or check in CI, the harness permission rules generated from command classes; without `--harness`, `show` prints `all` and `check` checks the manifest's recorded scope, and the check also requires its recorded agent-tool version |
| `permissions install [--harness all\|claude\|codex] [--apply]` | Preview by default; write the managed rules into `.claude/settings.json` and `.codex/rules/`, and remove any unmodified retired `.gemini/policies/agent-tool.toml`; without `--harness`, the recorded scope, as the [scope table](permissions.md#generated-rules) gives it |
| `images list [target...]` | List the files each image target writes, without rendering |
| `images build [target...] [--out dir]` | Render image targets from `assets/brand/*.svg`; `--out` redirects one target |
| `screenshots build [target...] [--out dir] [--json]` | Stage guarded captures and a gallery manifest per the `screenshots` section; `--out` redirects one target |
| `screenshots status [repo...] [--all] [--json]` | Read-only: each clone's link to the shared screenshot store and its newest capture relative to HEAD; exit 1 while one is not linked ([shared store](screenshots.md#shared-store)) |
| `screenshots link [repo...] [--all] [--apply] [--supersede] [--json]` | Preview by default; point each clone's `.screenshots` at the shared store; exit 1 when one is blocked |
| `screenshots capture [repo] [--apply] [--allow-dirty] [--json] [-- args...]` | Preview by default; link the store's unlinked clones, then run the repository's `screenshots` script under the store's lock and record `capture.json`; exit 1 when it does not finish `complete` |
| `videos status [repo...] [--all] [--json]` | Read-only: each clone's link to the shared video store and its newest capture relative to HEAD; exit 1 while one is not linked ([shared video store](videos.md#shared-store)) |
| `videos link [repo...] [--all] [--apply] [--supersede] [--json]` | Preview by default; point each clone's `.videos` at the shared store; exit 1 when one is blocked |
| `videos capture [repo] [--apply] [--allow-dirty] [--json] [-- args...]` | Preview by default; link the store's unlinked clones, then run the repository's `videos` script under the store's video lock and record `capture.json`; exit 1 when it does not finish `complete` |
| `graph check` | Fail on import cycles and layer violations among the TypeScript sources the `graph` section names; print a JSON report |
| `space [checkout-or-path...] [--siblings] [--min-age <dur>] [--builds] [--deps] [--machine] [--include-busy] [--apply] [--json]` | Preview by default; remove regenerable, git-ignored output from the repository, a matrix workspace, or matching sibling clones and worktrees, and with `--machine` developer caches ([disk space](#disk-space)) |
| `space --ensure <GiB> [--apply] [--json]` | Exit 0 when that much is free, else 1; with `--apply`, clean caches and build output in stages until it is ([disk space](#disk-space)) |
| `perf serve\|measure\|shot\|diff\|graph ...` | Serve a build as a CDN would, time cold loads and screenshot them through the repository's own Playwright, count differing pixels, or list a module graph ([page performance](#page-performance)) |
| `seo probe [--page\|--headers\|--links\|--sitemap] <host> [path...]` | Report a website's live search and preview metadata as served before JavaScript runs, for the `seo-optimization` skill; changes nothing, but requests whatever URLs its arguments and the fetched pages name ([SEO probe](#seo-probe)) |
| `deslop [path...] [--limit N] [--min-score N] [--include-tests] [--by-dir] [--json]` | Rank tracked source files by simplification leads (duplicated blocks, parametric clones, oversized files, long functions, suppression clusters, thin-wrapper cascades, single-caller micro-files) and optional directory hotspots (`--by-dir`) in the repository holding the working directory, or each named path's repository; read-only, exit 1 when a repository cannot be listed |
| `deslop --baseline <file> [--apply] [--json]` | Check the [duplication ratchet](#duplication-ratchet): exit 1 when a directory's duplicated lines pass the larger of its entry and the file's threshold, or when the baseline is missing, malformed, or counted by another scanner version, and 2 when the working directory is outside a Git repository or the baseline is not a `.json` file inside it and outside every `.git`; `--apply` records current counts in the file |
| `state-machines [path...] [--limit N] [--min-score N] [--json]` | Rank tracked source files by signals of implicit state machines in the repository holding the working directory, or each named path's repository; read-only, exit 1 when a repository cannot be listed |
| `init` / `config show` | Create or inspect data-only project policy |
| `doctor` | Inspect local versions and required CLI flags without running a model, and list `reviewers.enabled`, `reviewers.disabled`, `reviewers.order`, and active `reviewers.cooldowns` from the [user configuration](#user-configuration) and local cooldown state; exit 1 without Git or a compatible enabled reviewer |

Global options are `--repo <directory>` and `--config <file>`. User-supplied
relative file arguments (`--config`, `--body-file`, `--context-file`, `--message-file`, `ci gate`
files, `ci timings --known`, `dependencies check-terraform-plan`, `logs`) resolve against the
directory where `agent-tool` was invoked before `--repo` or repository-root
changes (`run-group` plans, `release plan` manifests, and `images`/`screenshots`
`--out` directories stay repository-relative). Effort accepts
`low`, `medium`, `high`, `xhigh`, and `max`; the default is `xhigh` for Claude
and `high` for Antigravity CLI (`agy`), Codex, and OpenCode. `--model <id>`
overrides `review.<harness>Model` from `agent-tool.json` for that invocation
only, validated with the same rules before creating a snapshot (no whitespace
or leading `-` for `agy`, `claude`, and `codex`; `provider/model` without
spaces, leading `-`, or `#` for `opencode`). Legacy camelCase action names, listed in
`--help`, remain available. The legacy `squashMerge` action was removed, since
its manual form skipped the preflight gates; it exits non-zero and names
`pr merge <subject-or-empty> <reviewed-head-oid> <base-branch>`.

A successful review exit means a complete review was returned, ending in a
standalone `VERDICT:` line (optional inline bold/italic/backtick wrapping and a
trailing period are tolerated). BLOCKER or MAJOR findings still require action.
Stdout contains only the reviewer's text; after a review finishes (including on
HEAD drift or signal interruption), stderr receives a compact JSON receipt
`{ event: "review-receipt", reviewer, model, actualModel, effort, baseCommit, headCommit, verdict, reason, durationMs, attempts }`
(with `verdict: null` and a closed `reason` on failure, or `reason: null` on a
valid verdict). Valid failure `reason` values are `timeout`, `quota`, `auth`,
`service-error`, `invalid-request`, `context-limit`, `output-limit`,
`reviewer-unavailable`, `degenerate-output`, `interrupted`, `head-moved`,
`reviewer-exit`, and `internal`. The review command does not repair, push, or merge; the shipping skills
coordinate that work.

Review prompts include the PR title (when open) and up to 50 commit subjects
from `base..HEAD` inside a randomized untrusted metadata envelope, never as
trusted instructions. Optional `--context-file <file>` reads a regular,
non-gitignored, non-secret UTF-8 file of at most 64 KiB inside the repository
(resolved relative to the invoking directory, validating both the requested and
canonical on-disk paths to reject paths outside the repository, symlinks
anywhere along the path, `.git/`, secret segments such as `.secrets`, `.env*`
— including `.env.*` templates, `.envrc`, `.env-production`, and `.env_local` —
`.npmrc`, `.netrc`, `*.pem`, `*.key`, `*.p8`, `*.p12`, `*.pfx`, and standard
SSH private keys, and `.gitignore` matches) and wraps it in its own untrusted
context envelope. Optional `--since-review <commit>` validates that `<commit>`
is a strict ancestor of
`HEAD` and includes the incremental diff since that commit in an untrusted
envelope alongside the full PR diff (scoped to PR-touched paths with a note
when base commits were merged after `<commit>`, and offloaded together when
`agy` offloads oversized diffs). Oversized diff sections (over 50,000 bytes)
for known lockfiles (`bun.lock`, `package-lock.json`, `pnpm-lock.yaml`,
`yarn.lock`, and `Cargo.lock`) are replaced with a deterministic summary that
flags same-version source/integrity changes, non-default/changed sources,
high-risk directives, and unparsed package keys first, followed by added,
updated, and removed resolved package entries, while leaving the full lockfile
readable in the immutable snapshot; non-lockfile files and smaller lockfile
diffs stay byte-for-byte unchanged.

#### Reviewer fallback and local cooldowns

`review auto` selects candidates from `review.order` followed by remaining
enabled reviewers in canonical order (`agy`, `claude`, `codex`, `opencode`),
never including `review.disabled`, `--exclude` entries, or any detected caller
harness (`detectCallers()`, including nested sessions where multiple harness
markers are set) so reviews stay cross-provider independent.
`review <primary> --fallback [r1,r2]` always attempts `<primary>` first and
falls back to explicit `r1,r2` (validated and checked against `review.disabled`
upfront) or, with bare `--fallback`, the remaining ordered enabled non-self
reviewers. `--model` is rejected with `review auto` or `--fallback` because
model IDs are harness-specific.

All fallback attempts run inside a single pinned review snapshot (`baseCommit`,
`headCommit`, diff, instructions, generated-file list, and read-only tree),
re-checking active cooldowns and that `HEAD` has not moved before each fallback
as well as after.
Fallback triggers only on `quota`, `auth`, `reviewer-unavailable`, and
`service-error`, never on `timeout`, `interrupted`, `head-moved`,
`invalid-request`, `context-limit`, `output-limit`, `degenerate-output`,
`reviewer-exit`, or `internal`. Each attempted reviewer records its own
`started`/`finished` ledger events and stderr `review-receipt`, while stdout
carries only the final reviewer's text.

Machine-local cooldowns live in
`${AGENT_TOOL_COOLDOWNS_FILE:-${XDG_STATE_HOME:-~/.local/state}/agent-tool/cooldowns.json}`
(relative `AGENT_TOOL_COOLDOWNS_FILE` paths resolve against the invoking
directory; updated under a lockfile and written atomically with mode `0600`,
never inside a Git repository). Finishing with `quota` (30m), `auth` (15m), or
`reviewer-unavailable` (5m) records a cooldown; finishing with `status:
"reviewed"` clears it. `review auto` and `--fallback` skip cooling-down
candidates unless `--ignore-cooldown` is passed (explicitly named primary
reviewers always run regardless of cooldown, so `--exclude` and
`--ignore-cooldown` take effect only when `review auto` or `--fallback` selects
candidates); if every eligible `review auto` candidate is cooling down, it fails
fast listing each reason and expiry. Malformed or
unreadable cooldown files warn on stderr and degrade safely to empty.

#### Local review ledger

Once a `review` invocation (including legacy `solicit*Review` actions) pins its
review input (so pre-flight rejections like a disabled reviewer, invalid
`--model`, unresolved base, or empty diff record nothing), and whenever
`review carry` returns `ok: true`, agent-tool appends immutable, write-once JSON
event files under
`${AGENT_TOOL_REVIEWS_DIR:-${XDG_STATE_HOME:-~/.local/state}/agent-tool/reviews}/v1/<YYYY-MM-DD>/<id>.<event>.json`
(directories `0700`, files `0600`), alongside a random per-machine UUID in
`machine-id` (`0600`). Events hold closed enums, numbers, and identifiers only
(`started`, `finished`, `carried`) — never review text, error text, prompts, or
local filesystem paths (for `--base` reviews, `repo` resolves to `owner/name`
from `origin` or `null`). Ledger writes are strictly non-fatal: an unwritable
directory prints one warning to stderr and never alters review stdout, verdict,
or exit code. Files are retained locally until pruned or synced by the user.

#### Carrying a review across base integration

In a repository that versions packages, two open PRs often take the same next
version, so the one merged second integrates the base and runs `versions
prepare` again. `review carry <reviewed-head> <new-head>` decides mechanically,
without a reviewer, whether that new head still has the clean review its
reviewed head received. Both heads are full OIDs. The base is `--base <ref>`,
or else the PR's base branch (the default branch without a PR), fetched fresh
as `repo context --fetch` does. It walks the first-parent history from the
reviewed head to the new head and accepts only:

- **Base merges**: a merge whose other parent the base already contains and
  whose tree is Git's own merge of its parents (`git merge-tree --write-tree`,
  Git 2.38 or newer). Conflicts are allowed only in versioned manifests, and
  each must be resolved byte for byte as `versions resolve-conflicts` resolves
  it. Custom merge drivers never run: each configured `merge.<name>.driver`
  becomes the shell's `false` and `merge.renormalize` is off, so the check runs
  no repository code, and a merge that relied on a driver needs a new review.
- **Version commits**: a commit that changes only the `version` field of
  versioned manifests and, when `versions.lockfile` is set, only the workspace
  versions in `bun.lock`, which must match the manifests, and that sets every
  package to the version `versions prepare` targets on the commit's parent
  against the newest base commit it contains. A new major or minor version in
  that commit is therefore refused.

It prints `{ ok, reviewedHead, head, base: { ref, oid }, steps, reasons }`.
Each step is `{ commit, kind, ok, paths, reason }`, with `kind` `base-merge`
or `versions` (`other` for an octopus merge) and `paths` the conflicted
manifests of a merge or the files a version commit changes. It exits 1 when
anything else changed: content outside version fields, a conflict resolved by
hand, a merge of a branch the base does not contain, or history that does not
descend from the reviewed head, such as a rebase. CI still runs on the new
head.

### Compact command output

```sh
agent-tool run --label tests -- bun test
agent-tool run --label build -- npm run build
agent-tool run --label checks -- sh -c 'npm run lint && npm test'
agent-tool logs /path/from/receipt/output.log --max-bytes 8192 --tail-lines 80
```

`run` executes the argv after `--` directly, without a shell, in the current
directory (or `--repo`), with inherited environment and stdin. Use an explicit
shell only when the command needs shell syntax. The child receives regular files
for stdout and stderr, so interactive/TTY programs should run directly. This
works outside Git and does not depend on project policy or a package manager.
Use it for finite commands; start long-running servers with `proc start`
([process teardown](workflows.md#process-teardown)). When the command exits but
processes it started remain in its group, such as `server &`, the receipt adds
`leftoverProcessGroup` and stderr says how to stop them; the exit status is
unchanged.

Both streams go directly to one private log: even gigabytes of output do not
accumulate in the runner's memory. On completion, stdout contains one JSON
receipt with `status`, `exitCode`, `signal`, `durationMs`, `outputBytes`, and
`log` (plus an optional label of at most 120 characters). Command arguments and
environment are not copied to the receipt. A success emits no log content;
failure adds a terminal-control-stripped tail on stderr. The default tail is at
most 4096 bytes and 40 lines, with explicit limits up to 65536 bytes and 1000
lines. When neither `--max-bytes` nor `--tail-lines` is passed, CI environments
(`CI` set to a truthy value) and nested invocations inside an outer `run` or
`run-group` (`AGENT_TOOL_RUN_NESTED=1`, exported to children by `run`) default
to up to 512 KiB of sanitized output without the 40-line cap so ephemeral CI
runners and outer captures preserve failure details; explicit `--max-bytes` or
`--tail-lines` options always take precedence. Limits bound the excerpt after
decoding too, including one huge line or invalid UTF-8; receipt metadata is
additional. A command's numeric status is
preserved, missing executables return 127, and other launch failures return 126.
On macOS/Linux, SIGINT, SIGTERM, and SIGHUP are forwarded to the child process
group, with SIGKILL escalation after five seconds; the runner then terminates by
the original signal. Children that create a separate session escape that group;
SIGKILL of the runner cannot be intercepted. The command is not a sandbox.

Logs live in unique `agent-tool-run-*` directories under the system temporary
directory, with mode 0700 directories and 0600 files. They are retained until you
remove the specific directory reported by the receipt or the OS cleans temporary
files. Remove task logs after investigation; long or repeated commands can use
substantial disk space. There is no automatic age sweep or disk quota. Logs are
complete, raw, and may contain secrets; terminal cleanup is not secret redaction.
`logs` reads any explicitly supplied regular local file, including symlink targets;
it does not authenticate a file as an agent-tool artifact.

Use bounded log inspection or scoped searches for a failure, required warnings,
coverage, timing assertions, or build artifacts; do not reread successful suite
logs wholesale. Success means the command exited zero, not that its logs contain
no warnings. Keep structured output and decisions visible: run `review`,
`versions prepare`, audit reports, and infrastructure plan guards directly.
Review commands retain full reviewer stderr in separate private
`agent-tool-review-log-*` directories and show bounded stderr on failure, while
always displaying the final findings and verdict. Empty reviewer logs are removed.
The bundled shipping, review, and dependency skills use this distinction.

### Disk space

```sh
agent-tool space                          # dry run: this repository's caches
agent-tool space --siblings --builds --min-age 8h --apply
agent-tool space --builds --deps --machine --json
agent-tool space --apply                  # remove the caches it listed
agent-tool space app web --deps --apply   # named matrix checkouts, or paths
agent-tool space --ensure 20 --apply      # before a heavy build: clean only if under 20 GiB is free
```

`space` lists git-ignored, untracked paths whose names mark them as
regenerable, sized with `du`, and removes them only with `--apply`. These
lists are complete. Caches are always included: `.turbo`, `.parcel-cache`,
`.eslintcache`, `.stylelintcache`, `coverage`, `.nyc_output`, `test-results`,
`playwright-report`, `blob-report`, `__pycache__`, `.pytest_cache`,
`.mypy_cache`, `.ruff_cache`, and `node_modules/.cache`, `node_modules/.vite`,
`.next/cache`, and `.wrangler/tmp`. `--builds` adds build output: `dist`,
`build`, `out`, `.next`, `.nuxt`, `.output`, `.svelte-kit`, `.expo`,
`.gradle`, `.build`, `DerivedData`, `*.tsbuildinfo`, `target` beside a
`Cargo.toml`, and `wasm-pack` `pkg` (beside a `Cargo.toml` or `package.json`,
when it contains a `*_bg.wasm` artifact). `--deps` adds installed dependencies: `node_modules`, `.venv`,
`Pods` beside a `Podfile`, and `vendor/bundle`. `--machine` adds
developer caches outside repositories: Xcode DerivedData (never its
`SourcePackages`, repositories, or data files), `brew cleanup`, the Bun and npm
caches, `pnpm store prune`, and Cargo registry caches
(`$CARGO_HOME/registry/{cache,src}` or `~/.cargo/registry/{cache,src}`, keeping
`bin`, credentials, and entries holding protected files), and reports Gradle caches, Playwright
browsers, simulators, iOS DeviceSupport, Time Machine local snapshots, and
Docker as `review` items it never removes.

With no names it covers the repository holding the working directory, or,
from a matrix workspace (`matrix.json` beside `checkouts/`), the workspace
and every checkout in `checkouts/`. A name is a workspace checkout's name (or
`owner/name`), else a path, a directory or a file, naming the repository that
holds it. `--siblings` expands that set to matching clones in each seed repository's parent
directory (matched offline by `origin` remote against the seed repositories,
`matrix.json`'s `repos` when run from a workspace with no names, and any
rename aliases recorded in `matrix-artifacts/*/repository.json`), matching
checkouts inside sibling matrix workspaces, and every linked Git worktree
reported by `git worktree list`, naming each target relative to the parent
directory. It refuses to run where a nested checkout's `.git` is unreadable
(mid-clone), since Git would answer for the enclosing repository.

A path is removed only when Git reports it ignored and nothing under it is
tracked (both rechecked just before removal), its name is on the tier's list,
and neither it nor a parent inside the repository is a symlink, a repository,
or a credentials or database name (`.git`, `.env*` but not `*.example`,
`*.sample`, or `*.template`, `.secrets`, `*.sqlite`, `*.sqlite3`, `*.db`), and
nothing under it is one, except the `build.db` that Xcode writes in
`XCBuildData/` and SwiftPM in `.build/`. It never runs `git clean`. A repository another
process is working in (by working directory, executable path, or a path argument, other than
this process, its ancestors, its children, idle shells, and text filters in
its pipeline), one with a live or orphaned `agent-tool proc` record in its
repository ledger, or one with an active Git lock or in-progress merge, rebase,
cherry-pick, revert, or bisect is skipped, judged again from a fresh process
list just before it is cleaned; `--include-busy` skips those busy checks.
`--min-age <duration>` (such as `30m`, `8h`, or `1d`) also skips any repository
whose Git state (`HEAD`, `index`, `ORIG_HEAD`, `logs/HEAD`,
`refs/heads/*`; excluding `FETCH_HEAD` and `packed-refs` so passive fetches do not look like edits),
dirty working-tree paths, or selected build/cache outputs were modified within
`<duration>` (rechecked right before cleaning). When `--min-age` is set and
`--deps` is not requested, a known agent harness running at least `<duration>`
with no active non-MCP worker children counts as idle, and only the inherited
working directory of its quiet MCP server launcher (and leaf runtime child) is
ignored — roots named in its arguments and any non-MCP descendants still count
as busy — so scheduled overnight cleanups can purge stale build trees under
long-idle agent windows while leaving active sessions untouched. Package caches wait for any
running install (a one-off runner such as `npm exec`, `npx`, `bunx`, or
`pnpm dlx` that has already spawned its launched target binary — not a shell,
fetch/build helper, or lifecycle script — and has no installing descendants no
longer blocks them), DerivedData
waits for Xcode, and Cargo registry caches wait for
`cargo`, `cargo-*`, `rustc`, `rustup`, `wasm-pack`, `clippy-driver`,
`rust-analyzer`, `sccache`, or `bacon`, `--include-busy` or not, each
judged again just before it runs. When lsof lists no working directory for a
live process of this user, the command stops rather than guess, or with
`--include-busy` treats the list as empty; a process whose working directory
lsof lists as unreadable (Linux's non-dumpable processes) counts only for the
repositories its absolute path arguments name. Its Git never takes optional
locks, and the tracked-file check reads path names literally.

`--ensure <GiB>` (`20` or `20GiB`) is for the middle of other work. It exits 0
when that much is free on the volume and 1 when it is not; without `--apply`
that check is all it does, and it lists no processes and scans nothing when
enough is free. With `--apply` it cleans caches and build output, never
dependencies, one repository at a time, and stops as soon as enough is free:
first the linked worktrees of the repository (or of the workspace and its
checkouts), then the repository itself (or the checkouts, then the workspace),
then the matches `--siblings` finds
that have been idle for 8 hours, as with `--min-age 8h`, and last the
`--machine` caches. Every busy check and removal check above applies. A
repository it could not scan or clean is reported but does not change the exit
status, which says only whether the space is there. It combines with `--apply`
and `--json` alone; `--json` prints `{ applied, workspace, ensure: { wanted,
reached }, free: { before, after }, repos, machine, stopped? }` in bytes, with only
the repositories it got to. `machine` is empty unless it reached the developer
caches; then it probes and lists only the cleanable developer caches (skipping
report-only host probes and directory measurements, which `space --machine`
shows), and those it cleaned have a `result`. When it
cannot list processes it exits 2 if nothing was removed yet; otherwise the run
ends there, reports what it removed, and `stopped` says why.

The text report of the other forms ends with the volume's free space before and after; their `--json`
prints `{ applied, workspace, tiers, minAgeMs?, free: { before, after }, totals: { caches,
builds, deps }, repos, machine }`, where `after` comes only with `--apply`,
`minAgeMs` only with `--min-age`, `machine` only with `--machine`, and each repository is
`{ name, root, busy, busyReason, recent, error, candidates: [{ path, tier, bytes }], removed,
failed, skipped }` (`skipped` is `"busy"` or `"recent"`) and each machine item
`{ id, description, reportOnly, bytes, skipped, result }`. It exits 1 when a repository could
not be scanned or a removal or machine item failed, and 2 with the message on stderr when it
cannot run: an unknown option, a name that is no checkout or repository, or a
process list it cannot read. `--apply` reaches other checkouts and
developer caches across the machine, so `space` keeps the harness's default
permission decision, except `space --ensure`, which the generated rules allow
([permissions](permissions.md#classes)).

### Page performance

```sh
agent-tool proc start --label serve -- agent-tool perf serve dist
agent-tool perf measure https://127.0.0.1:8765/ --ready 'window.ready === true' --waterfall --profile
agent-tool perf measure https://127.0.0.1:8765/ --ready 'window.ready === true' --latency 150 --mbps 5 --cpu 4
agent-tool perf shot https://127.0.0.1:8765/ --ready 'window.ready === true' --out before.png --hide '#stars'
agent-tool perf diff before.png after.png
agent-tool perf graph dist main.js --out dist/preload.json
```

- `serve <dir> [--port 8765] [--http1]` serves a build on 127.0.0.1 over
  HTTP/2 with a throwaway self-signed certificate (`openssl` makes it;
  `--http1` serves plain HTTP), gzips text files once per version before the
  first request, and answers with `cache-control: no-cache` and an ETag. A
  path that resolves outside the directory, through `..` or a symbolic link,
  is a 404, and a request whose host is not `127.0.0.1` or `localhost` (a
  rebound DNS name) is a 421. It runs until stopped, so start it with
  `proc start`; a port already in use makes it exit 1 at once.
- `measure <url>` times `--runs` (default 5) cold, cache-disabled loads from
  the start of navigation, waiting only for the commit, until the `--ready`
  expression (default `document.readyState === 'complete'`) is true, under
  `--latency` ms (40), `--mbps` (20; 0 for unthrottled), `--cpu` slowdown (1),
  and a `--width` by `--height` viewport (1600x900). It prints the median and
  spread of every run, and the first run's requests, bytes, when its finished
  requests ended, and how many were still pending at ready; `--waterfall` adds
  each request, and `--profile` the CPU self and inclusive times of an extra,
  unsampled run, since profiling slows the load. `--json` prints `{ url, conditions,
  readyMs: { median, min, max, runs }, samples, requests, transferredBytes,
  networkDoneMs, pendingRequests, waterfall, cpu }`.
- `shot <url> --out <png>` screenshots the ready state, unthrottled, with a
  seeded `Math.random`, as `measure` also seeds it (`--no-seed` leaves it
  alone); `--eval <js>` runs an interaction first and `--hide <css>` hides
  random decoration, reaching into open shadow roots.
- `diff <a.png> <b.png>` decodes 8-bit RGB or RGBA, non-interlaced PNGs without
  a browser, refusing truncated image data and unknown row filters, and prints
  `{ sizeMismatch, differing, total, maxChannelDelta, cells }`, the 20 busiest
  50-pixel cells; it exits 1 when any pixel differs or
  the sizes do not match (`differing` is then -1).
- `graph <dir> <entry...> [--out <file>]` prints, and writes to `--out`, the
  relative static and dynamic import closure of ES modules as a JSON array,
  entries first, refusing an entry or import that leaves `<dir>`, through
  `..` or a symbolic link, or a module it cannot read, naming the importer. Comments and import-like text in
  strings are ignored; regular expression literals, and template literals
  whose `${...}` holds quotes, are not recognised.

`measure` and `shot` launch the installed Google Chrome (`channel: "chrome"`)
as Playwright does by default, without Chrome's sandbox, so measure only pages
you trust. For a page on `127.0.0.1`, `localhost`, or `[::1]`, whose
certificate `serve` signs itself, certificate errors are ignored for every
request the page makes; other pages are checked as usual. Chrome is driven
through the `playwright` that the working directory, or `--from <directory>`,
installs: the nearest `node_modules/playwright` at or above it, searching no
higher than the Git checkout holding the working directory. `--from` must be
inside that checkout, as a matrix workspace's `checkouts/<name>` is, so the
command never loads Playwright from an arbitrary directory. agent-tool ships
no Playwright and never fetches one, so a repository without it is told to
install it or name another with `--from`. Whole-number options (`--runs`,
`--width`, `--height`, `--port`) refuse fractions, and `--help` anywhere prints
the usage. Errors exit 1. Only `diff` is in a permission class (`read`);
`serve`, `measure`, `shot`, and `graph`, which serve a directory to every
local user, open any URL and run the JavaScript their arguments give, or
overwrite the file `--out` names, keep the harness's default decision.

### SEO probe

```sh
agent-tool seo probe example.com              # the home page, then the site files
agent-tool seo probe --page example.com /about/
agent-tool seo probe --headers example.com /assets/app.js /old-path /missing
agent-tool seo probe --links example.com /
agent-tool seo probe --sitemap example.com
```

`seo probe` is the `seo-optimization` skill's view of a deployed site. The
mode flag comes first; the host is a hostname with an optional port, never a
URL, and each path starts with `/` (the default is `/`). It prints plain text,
one finding per line, as it learns each one:

- **Default and `--page`**: a heading `### <host><path>  [<result>]`, then the
  final response's `X-Robots-Tag`, and from the HTML: the title and
  description with their lengths, canonical, robots and googlebot meta, `lang`,
  `theme-color`, the Open Graph properties present, `og:url`, `twitter:card`,
  the number of JSON-LD blocks and the `@type` values they name, the `<h1>`
  count, and the `og:image` with its result, PNG size, and `X-Robots-Tag`.
  Without `--page` it continues with `robots.txt` (its first 15 directives and
  every `Sitemap` line, and notes for an HTML answer, Cloudflare's managed or
  content-signals file, `Content-Signal` lines, or comments only),
  `sitemap.xml` and its URL count, a missing path and a nested missing path
  with their body sizes, `/404` with its robots meta and header, and whether
  `http://` redirects to HTTPS.
- **`--headers <host> <path>...`**: one line per path, without following
  redirects: `<host><path>  <status>  x-robots-tag: <value>  type: <type>`,
  then `  -> <location>` for a redirect.
- **`--links`**: each link on the page to its own host that does not answer
  200 directly, with its status and redirect, then
  `### <host><path>  internal links in the static HTML: N, not a direct 200: M`.
  Absolute links are requested as written, protocol-relative ones with the
  page's scheme, and relative ones resolved against the final URL after
  redirects (which may be another host), not a `<base>`.
- **`--sitemap`**: each sitemap URL, through one level of sitemap index, whose
  status is not 200, whose canonical differs from the URL, or whose
  `X-Robots-Tag` or robots meta has a whole `noindex` or `none` directive;
  the five most repeated duplicate titles and descriptions; then
  `### <host>  sitemap URLs: N, with problems: M`. Directives are separated by
  commas or spaces; a valued directive such as `max-image-preview:none` or
  `max-image-preview: none` never counts, and in the header any other `name:`
  prefix names a crawler, as in `googlebot: none`.

A `<result>` is `<status> <content-type>` of the final response, prefixed with
`<first-status> -> <location> => ` when the first answer redirected; `000`
means no response. A missing value prints `(absent)` for a header and nothing
for markup, and `--headers` prints `-` for a missing type. The exit status is 0 for a report, 1 when `--links` or
`--sitemap` finds a problem or the host does not answer `/`
(`### <host>  does not respond: <reason>`), and 2 for a usage error, which
prints the usage on stderr; `seo probe --help` prints it on stdout.

Each request is one GET with a cache-busting `seo-probe=<time>` query, no
compression, a `seo-probe` user agent (`SEO_PROBE_USER_AGENT` sends another,
such as a browser's, since a CDN may inject scripts only for browsers), and
the proxy variables Bun's `fetch` honors. Redirects are followed by hand, at
most 50 within a 20-second limit per URL (15 seconds for the reachability
check and the `http://` root), and only `http:` and `https:` URLs are ever
requested, including redirect targets, since `og:image`, sitemap entries,
links, and `Location` come from remote markup. Bodies are read up to 64 MiB.
Repeated header lines, such as two `X-Robots-Tag` headers, print joined with
`, `, as HTTP combines them. Requests run one at a time.

A URL the command line did not name (a link, sitemap entry, child sitemap, or
`og:image`) and every redirect target must also resolve to public addresses
only: a host that is, or resolves to, any loopback, private, shared (CGNAT),
link-local, unspecified, documentation, benchmarking, multicast, or reserved
address, IPv4 or IPv6 (including IPv4-mapped, NAT64, 6to4, and Teredo forms),
gets `000` without a request, and a redirect to one ends its chain there, as a
redirect to another scheme does. The named host's own name is always allowed.
When every address of the named host is non-public, as for a local development
server, nothing is refused. Names resolve once per run with the system
resolver (`dns.lookup`), as `fetch` resolves them, just before their first
request. A name that does not resolve is left to `fetch` or the proxy; one
still resolving when the request's time limit runs out is refused, and the
named host gets 15 seconds before it is treated as public. A name that
resolves differently by the time `fetch` connects (DNS rebinding) is not
caught.

Markup is matched with the shell probe's patterns over the HTML with newlines
and tabs collapsed: double-quoted attributes only, case-insensitive names, the
first matching tag, and no JavaScript, so confirm a surprising result in the
raw response. The patterns are scanned in linear time rather than with
backtracking regular expressions, so a hostile page of unterminated tags
cannot stall the probe. `SEO_PROBE_SCHEME=http` (default `https`) exists for tests.
The command ports the shell probe that `seo-optimization` carried in balebase,
keeping its modes, lines, and exit statuses.

### Duplication ratchet

```sh
agent-tool deslop --baseline scripts/duplication.json --apply   # record, or re-record
agent-tool deslop --baseline scripts/duplication.json           # check; exit 1 on growth
```

A cleanup that removes duplicated code lasts only while nothing copies it back.
The ratchet counts each directory's duplicated lines, meaning its files'
duplicate blocks plus parametric clones with test files included (the `dup`
column of `deslop --by-dir --include-tests`), and compares them with a
committed baseline:

```json
{
  "schemaVersion": 1,
  "countVersion": 1,
  "threshold": 100,
  "directories": {
    "packages/api/test/helpers": 2502
  }
}
```

A directory fails the check when it passes the larger of its entry and the
threshold, so an entry only ever raises an allowance. Fewer lines than
recorded pass and are listed, so an unrelated change that removes duplication
does not fail. `--apply` rewrites the file from current counts: an entry for
every directory over the threshold, raised, lowered, added, or removed, and
lists the entries that rose. Each one needs a reason in review. To change the
threshold, edit it and run `--apply`. A growing directory's report names the
files that carry its duplicated lines and the peers they repeat, which is
where reuse usually starts. When two branches both recorded the file, resolve
a conflict in it by taking the base's side (`git checkout --theirs -- <file>`
when merging the base into a branch) and running `--apply` on the merged
tree, not by merging entries by hand: a hand-merged entry can be a count that
neither tree has. Starting from the base's entries, the recording lists the
branch's own rises; starting from the branch's, a directory the base lowered
and the branch refilled would not be listed, because the branch's older,
higher entry absorbs the refill. During a rebase the sides swap: take the
base's side with `--ours`.

Counts are directory-level, not recursive, and include every tracked file the
scanner reads, as the working tree holds it. A duplicated block counts in each
of its copies' directories, so copying code from elsewhere also grows the
source's directory when that code was not duplicated before. The scanner's
version of the counting rules is the baseline's `countVersion`. A release that
changes how lines are counted raises it, and the check then asks for a
re-recording instead of comparing counts taken under different rules. An
older agent-tool refuses to record over a newer count version.

One blind spot: so that boilerplate cannot make clone matching quadratic, the
scanner stops counting a block once it has more than 12 copies. A 13th copy of
a block therefore lowers the counts of every directory that holds one instead
of raising them, and the check passes. The ratchet catches a block's first
copies, not its spread past a dozen; review a sharp drop in a directory's count
as closely as a rise.

Run the check in a push gate step and in CI. It reads every tracked source
file, so it costs about as much as `deslop --include-tests`: about 13 seconds
for 12,000 files. With `--json`, every outcome is one JSON object with a
`status`: a check's is `pass` (with `slack`), `grew` (with `grew` and
`slack`), or `recount`; a recording's is `recorded`, with the number of
`directories`, whether it was `fresh`, and its `changes`; and a failure's is
`missing`, `error`, or `usage`, with a `message`.

## Configuration

`agent-tool init` creates `agent-tool.json` and never overwrites an existing
file. Missing settings use defaults; misspelled keys, invalid types, and unknown
schema versions fail before any work begins. `--config <file>` or
`AGENT_TOOL_CONFIG` selects an explicit policy file, for example to review a
feature checkout with policy from a trusted source; relative paths resolve
against the directory where `agent-tool` was invoked, before `--repo` or
repository-root changes.

```json
{
  "schemaVersion": 1,
  "subject": { "conventional": true, "maxLength": 50 },
  "merge": {
    "requiredChecks": [{ "name": "CI gate", "workflow": "CI" }],
    "requireStrictBaseFreshness": false,
    "checksTimeoutSeconds": 1800
  },
  "pushGate": {
    "steps": [{ "label": "lint", "command": ["bun", "run", "lint"] }],
    "budgetSeconds": 60
  },
  "review": {
    "agyModel": null,
    "claudeModel": null,
    "codexModel": null,
    "opencodeModel": "deepseek/deepseek-v4-pro",
    "opencodeVariants": { "xhigh": "max" },
    "timeoutMs": 600000
  },
  "versions": {
    "packages": ["packages/api", "packages/client"],
    "bundles": ["packages/client"],
    "lockfile": "bun.lock",
    "validate": [["bun", "run", "lint", "--", "--staged"]],
    "commitMessage": "chore: bump package versions"
  },
  "pr": { "rejectClaudeBranding": true }
}
```

The policy is data only: no commitlint binary or JavaScript config runs.

- **`subject`**: commit and PR titles default to conventional commits with a
  72-character limit.
- **`merge`**: by default a PR must report at least one check, and every check
  must succeed, be skipped, or be neutral. Named required checks must succeed;
  configure them before shipping. `checksTimeoutSeconds` (an integer from 0 to 86400,
  default 900) is how long `pr checks --wait` waits when `--timeout` is not
  given; set it above the slowest required job so the plain command suffices.
  `requireStrictBaseFreshness` (default false) opts back into requiring the
  live base: `pr checks --wait` then stops once the base moves, and `pr
  preflight` and `pr merge` require the head to contain the live base and an
  active strict status ruleset the actor cannot bypass. By default a base that
  moved since review merges without integration unless GitHub reports a
  conflict or configured versions are stale against the live base.
- **`pushGate`**: the steps the `pre-push` hook runs after the built-in trust
  guards, and the time budget it warns past (`budgetSeconds`, default 120).
  See [push gates](workflows.md#push-gates).
- **`review`**: Antigravity CLI (`agy`), Claude, and Codex use their CLI
  defaults unless a model is set. Set `opencodeModel` to a model your account
  supports. `review ... --model <id>` overrides the configured model for a
  single invocation without modifying `agent-tool.json`. `opencodeVariants`
  replaces the default effort-to-variant map (`xhigh` to `max`); an effort
  level missing from the map is passed to OpenCode unchanged. A review passes
  `<opencodeModel>#<variant>` as OpenCode's `--model`, so neither may contain
  `#`.

### User configuration

Which reviewers you can use depends on your own subscriptions and logins, not
on the repository, so it lives in a per-user file that every repository on the
machine shares: `AGENT_TOOL_USER_CONFIG` when set (relative to the directory
agent-tool was invoked from; the file must then exist), else
`$XDG_CONFIG_HOME/agent-tool/config.json`, else
`~/.config/agent-tool/config.json`. It may be a link, for example into a
dotfiles checkout. Without the file every reviewer is enabled.

```json
{
  "schemaVersion": 1,
  "review": {
    "disabled": ["codex", "opencode"],
    "order": ["claude", "agy"]
  }
}
```

`review.disabled` lists reviewers to turn off, from `agy`, `claude`, `codex`,
and `opencode`. Optional `review.order` lists distinct preferred reviewers in
selection order for `review auto` and bare `--fallback` (any enabled reviewers
not named follow in canonical order, and disabled reviewers are always
excluded). Omitting `review.order` stays backwards compatible with older
releases; setting `review.order` in a shared `config.json` requires
`@a2f0/agent-tool` `0.1.114` or newer in every repository that reads that file,
because earlier releases reject unknown `review.*` keys. `review` and the legacy
`solicit*Review` actions refuse a
disabled reviewer before taking a snapshot or starting a process, naming the
file and the reviewers still enabled. `doctor` lists `reviewers.enabled`,
`reviewers.disabled`, `reviewers.order`, and active non-expired
`reviewers.cooldowns`, gives the file's path as `reviewers.userConfig`, and
does not probe a disabled reviewer's CLI. Remove a name to turn that reviewer
back on. Unknown settings, unknown or repeated names, `null` values, and other
schema versions fail those commands until the file is fixed, as do a dangling
link, a file where a directory belongs, and a file agent-tool cannot read, so a
disabled reviewer never comes back on by accident. The bundled `cross-agent-review` skill chooses only among
enabled reviewers.

### Versions

Version helpers use the configured package directories, or discover committed
`package.json` workspaces when `versions.packages` is null. `.` names the
repository's root package, which then counts as changed when any file changes,
including files in other configured packages. A changed package moves one patch
past the base; a deliberate major or minor bump is kept. `plan`, `bump`, and
`check` neither regenerate lockfiles nor commit.

`versions.bundles` names versioned packages whose published artifact includes
the workspace packages they depend on. Such a package also counts as changed
when any workspace package it reaches through `workspace:` ranges in
`dependencies` changes, directly or transitively; an alias range such as
`workspace:crypto@*` names its target. `devDependencies` and
`peerDependencies` do not count. A bundled package whose only change is its
version does not move the bundle.

`versions prepare` runs the whole sequence before a review snapshot:

1. It requires a clean worktree on an attached branch with the exact base
   already merged.
2. It rewrites versions and, when `versions.lockfile` is `"bun.lock"` (the
   default), runs `bun install --lockfile-only --ignore-scripts`. It then
   verifies that `bun.lock` records every workspace version, because Bun before
   1.4 exits successfully without refreshing them. Set `versions.lockfile` to
   null for projects without a Bun lockfile.
3. Each `versions.validate` command runs in the repository root without a shell
   against the staged result. `bun` commands (both the lockfile refresh and any
   `versions.validate` command starting with `bun`) resolve through `.mise.toml`
   or `mise.toml` via mise installs before `PATH`, prepending that Bun's bin
   directory onto `PATH` for child scripts; `versions prepare` fails if the
   `.mise.toml` `bun` pin is not a version string (such as `latest`) or is not
   installed while `PATH` holds a different version. Other `versions.validate`
   commands resolve on `PATH` outside the repository.
4. It commits with `versions.commitMessage`, running the project's commit hooks
   (with an installed `.mise.toml` Bun pin first on `PATH` when configured), and
   requires the commit to reproduce the prepared tree.

On success it prints a JSON receipt with `baseOid`, `startHead`, `headOid`,
`committed`, `lockfileChanged`, and the rewritten `versions`. A failure before
the commit restores the manifests, lockfile, and index, unless HEAD or other
paths changed, in which case it leaves that state for inspection. Repeating
against the same base creates no commit. A head that only merged the base and
prepared versions again keeps its earlier review when
[`review carry`](#carrying-a-review-across-base-integration) accepts it.

### Images

`images` declares named targets of brand images rendered from SVG sources in
`assets/brand/`. Each output names its file, pixel size or variants (such as
Android densities or `@2x`/`@3x`), and the layers composed into it:

```json
{
  "schemaVersion": 1,
  "images": {
    "targets": {
      "ios": {
        "dir": "ios/App/Assets.xcassets",
        "outputs": [
          {
            "path": "AppIcon.appiconset/AppIcon.png",
            "size": 1024,
            "opaque": true,
            "layers": [{ "source": "background", "fit": "cover" }, { "source": "logo", "scale": 0.7 }]
          }
        ]
      }
    }
  }
}
```

`agent-tool images build ios` writes PNG, ICO, SVG, and Android color resource
outputs with a bundled WebAssembly renderer, so builds need no ImageMagick or
librsvg and render identically on every machine. See the
[image reference](images.md) for every setting.

### Screenshots

`screenshots` declares where captured screenshots are staged for a website and
which projects, themes, and screens it lists:

```json
{
  "schemaVersion": 1,
  "screenshots": {
    "targets": {
      "website": {
        "dir": "packages/website/public/screenshot-gallery",
        "urlPrefix": "/screenshot-gallery/",
        "projects": { "web": "Desktop", "mobile": { "label": "Phone", "frame": "phone" } },
        "screens": ["home", { "name": "notes", "label": "Notes" }]
      }
    }
  }
}
```

`agent-tool screenshots build website` copies `.screenshots/<project>/<theme>/<screen>.png`
into `<dir>/img/` and writes `<dir>/manifest.json`, refusing captures that are
unfinished, uncommitted, or overlap the copy. `screenshots status`, `link`,
and `capture` keep those captures in a store shared by every clone and need no
configuration. The package also exports
`@a2f0/agent-tool/screenshots/gallery` (the `<screenshot-gallery>` and
`<screenshot-carousel>` elements), `@a2f0/agent-tool/screenshots/gallery.css`,
and `@a2f0/agent-tool/screenshots/manifest`. See the
[screenshot reference](screenshots.md) for every setting, attribute, and
custom property.

### Graph

`graph` describes a repository's TypeScript module graph, and `agent-tool graph
check` fails (exit 1) when it has an import cycle, a production module that
imports from a higher layer, or a production module that imports a test-only
file. It replaces per-repository module-graph tests: put the section in
`agent-tool.json` and run the command in a CI job that gates merges.

```json
{
  "schemaVersion": 1,
  "graph": {
    "include": ["src/**", "scripts/**"],
    "exclude": ["**/vendor/**", "**/generated/**"],
    "tests": ["**/*.test.ts", "**/*.test.tsx", "**/*.testUtils.ts"],
    "layers": [
      { "name": "primitives", "include": ["src/git/**", "src/core.ts"] },
      { "name": "domains", "include": ["src/{review,version}/**"] },
      { "name": "entry", "include": ["src/cli.ts", "src/index.ts"] },
      { "name": "scripts", "include": ["scripts/**"] }
    ]
  }
}
```

- **Files**: `include` globs, relative to the directory the command runs in
  (`--repo`), select the sources scanned; `exclude` removes matches. Only `.ts`,
  `.tsx`, `.mts`, and `.cts` files are scanned; declaration files (`.d.ts`,
  `.d.mts`, `.d.cts`) and anything under `node_modules` or `.git` are skipped;
  hidden directories are scanned. Globs use
  Bun's syntax (`**`, `*`, `{a,b}`); they may not be absolute, contain `.` or
  `..` segments, or start with `!`. `include` must name at least one glob.
- **Edges**: every import form counts, type-only ones included: `import`,
  `import type`, `export ... from`, side-effect `import "./x"`, `import("./x")`
  (also in types and inside template-literal `${...}` interpolations), and
  `require("./x")`. Comments, template-literal text, regular expression
  literals, and other strings are ignored. Only relative specifiers are
  followed; bare packages and path aliases are leaves. A specifier resolves
  as TypeScript does: the exact file, an emitted extension's source (`.js` to
  `.ts` or `.tsx`, `.jsx` to `.tsx`, `.mjs` to `.mts`, `.cjs` to `.cts`), then
  `.ts`, `.tsx`, `/index.ts`, and `/index.tsx`; `.`, `..`, and a trailing slash
  name a directory, so only its index matches. An import of a file outside the
  scanned set is a leaf.
- **Cycles** are checked across every scanned file, tests included. The report
  lists the cycles a depth-first search finds, at least one through every
  tangle, each once and starting at its alphabetically smallest file; one
  offending import can appear in several of them.
- **`tests`** globs mark test-only files. A production file importing one is a
  violation, since packages usually omit them. Test files may import any layer
  and need none.
- **`layers`** are listed lowest first. A file belongs to the first layer with
  a matching glob, so a later broad glob (`src/workflows/**`) can follow an
  earlier exception (`src/workflows/core.ts`). A production file may import its
  own layer or a lower one. With layers configured, every scanned production
  file must belong to one, so a new file cannot escape the layering; such files
  are listed under `unlayered`. Without layers, only cycles and test-only
  imports are checked.

The command prints one JSON report and exits 0 only when `ok` is true:

```json
{
  "ok": false,
  "files": 133,
  "imports": 274,
  "cycles": [["src/a.ts", "src/b.ts"]],
  "violations": ["src/git/b.ts (primitives) imports src/cli.ts (entry)", "src/x.ts imports test-only src/x.test.ts"],
  "unlayered": ["src/new.ts"]
}
```

The scanner reads text, not a TypeScript syntax tree. A quote or backtick in
JSX text (`<p>don't</p>`) reads as the start of a string, which can hide an
import later on that line, or later in the file for a backtick; `}/>` always
reads as the end of a JSX tag.

## Portable skills

Canonical skills live in `skills/`. The build embeds them, and the installer
writes the same bytes where each harness discovers them:

| Target | Project discovery directory |
| --- | --- |
| Antigravity CLI (`agy`) | `.agents/skills` |
| Claude Code | `.claude/skills` |
| Codex | `.agents/skills` |
| OpenCode alone | `.opencode/skills` |
| Hermes | `.agents/skills` (trusted projects) |
| All | `.agents/skills` and `.claude/skills`; OpenCode discovers both without adding a third directory |

Discovery paths follow the [Antigravity](https://antigravity.google/docs/skills),
[Codex](https://learn.chatgpt.com/docs/build-skills#where-codex-loads-local-skills),
[Claude Code](https://code.claude.com/docs/en/skills),
[OpenCode](https://opencode.ai/docs/skills/), and
[Hermes](https://hermes-agent.nousresearch.com/docs/user-guide/features/skills#project-local-skills)
documentation. Restart the harness
if new skills do not appear. OpenCode may list identical skills from both
paths.

Hermes uses the same `.agents/skills` files and ownership records as Codex;
`skills install --harness hermes --apply` and `skills check --harness hermes`
select only that shared directory. The default `all` still installs just two
directories, so existing installations already contain the Hermes-readable
bundle. No copy into `.hermes/skills` is necessary. Hermes discovers project
skills from the nearest Git root only after the user trusts that project; if
discovery is disabled or the project is untrusted, inspect the installed files
directly and ask the user about enabling discovery. Installation never changes
Hermes trust or global configuration. Start the session in the target checkout;
changing a command's directory does not change the session's skill scope.

Skill consumers and review providers are distinct. Hermes can coordinate every
bundled workflow, but `review` and `doctor` support Antigravity CLI (`agy`),
Claude Code, Codex, and OpenCode as independent review providers. There is no
`review hermes` adapter or Hermes permission installer. Existing read-only
review and exact-commit guards apply regardless of which harness coordinates the
work.

The bundle provides 13 skills grouped into profiles (`skills` in
`agent-tool.json`):

- `core`: `ship-pr`, `cross-agent-review`, `reset`, `update-dependencies`,
  `space-cleanup`
- `code`: `explicit-state-machines` (pairs with `state-machines`)
- `web`: `seo-optimization` (pairs with [`seo probe`](#seo-probe)),
  `performance-pass` (pairs with [`perf`](#page-performance))
- `mobile`: `app-store-readiness`
- `backend`: `audit-trails`
- `media`: `capture-artifacts` (runs [screenshot store](screenshots.md#shared-store)
  and [video store](videos.md#shared-store) commands)
- `ci`: `optimize-ci` (pairs with [`ci timings`](workflows.md#ci-timings))
- `refactor`: `deslopify-refactor` (pairs with `deslop`)

A skill may ship Markdown files under `references/` beside its `SKILL.md`, and
the `agents/openai.yaml` that Codex reads; they install, update, prune, and
check like the skill itself, each with its own ownership record, in every
harness directory. Other files in a skill's source directory never ship, so a
skill links only to files that do (a test checks every relative link).

By default (`skills: null`, or omitted) all bundled skills install. A repository
can scope its installed set in `agent-tool.json` with `profiles`, `include`, and
`exclude` (`profiles` or `include` must be declared so an `exclude`-only object
cannot accidentally clear all skills; pass `"profiles": []` to install none):

```json
{
  "schemaVersion": 1,
  "skills": {
    "profiles": ["core", "code", "web"],
    "include": ["optimize-ci"],
    "exclude": ["performance-pass"]
  }
}
```

They make no package-manager or project-layout assumptions:

- Keep validation commands, review-bot rules, and deployment checks in the
  project's `AGENTS.md`.
- Keep title and required-check policy in `agent-tool.json`.

The installer is project-scoped and does not touch global harness settings, MCP
configuration, or authentication. It records ownership in
`.agent-tool-skills.json`, previews changes unless `--apply` is given, and
refuses to overwrite unmanaged files, locally edited skills, or symlinks; there
is no force mode. After updating the dependency, run
`agent-tool skills install --apply` and commit the skills with
`.agent-tool-skills.json`. Run `agent-tool skills check` in hooks and CI; it
fails for missing, outdated, unmanaged, or edited skills without writing
anything. Use the same `--harness` for install and check.

The manifest also records, as `agentToolVersion`, the agent-tool release whose
install wrote it, so every upgrade changes it even when no skill changed, and
the committed diff shows the sync ran. Install output ends with the manifest's
own change. `skills check` ends with an entry for the manifest that carries
`recordedVersion` and `currentVersion`: `unchanged` when they match, `missing`
without a manifest, and `outdated` when the manifest records another release or
no usable one, as manifests from releases before the field do. Rerun the
install with `--apply` and the same `--harness` to fix it, as for other drift;
a version is provenance, not ownership, so an unusable one never blocks that
install. A recorded version newer than the running one usually means the
installed package is older than the pin: reinstall dependencies first, and
rerun the install only when the running version matches the pin, as after an
intentional downgrade.
The field is additive, so `schemaVersion` stays 1, older manifests remain
readable, and older releases still read newer ones. When a release retires a
skill or `agent-tool.json` deselects one via `skills`, `skills check` flags its
recorded manifest entries as `outdated` and `skills install --apply` safely
removes unmodified manifest-owned files, cleans empty parent directories, and
drops them from `.agent-tool-skills.json` (refusing to delete locally edited
files).
`.agent-tool-permissions.json` records and checks the version the same way
([permissions](permissions.md#generated-rules)).

A skill every repository should have ships in this bundle, so each repository
pins and checks it like the rest. Earlier releases, from 0.1.67, could
instead link skills that `skills.user` declared into personal skill
directories (`skills link` and `skills check-links`). `skills.user` remains
refused as an unknown `skills` setting: remove it and those commands' calls,
delete the links it made under `~/.agents/skills` and each Claude Code config
directory's `skills`, and install the managed copies.

### Dependency upgrades

Invoke `update-dependencies` to upgrade repository-owned dependencies, runtimes,
and tool pins with compatibility checks and safe infrastructure previews.
See the [dependency upgrade guide](dependency-upgrades.md) for advisory
checks, preview limits, the Terraform plan guard, and maintaining upgrade records.

## Review guarantees and limits

Reviews run against exact base and head snapshots. Review policy comes from the
base commit's `AGENTS.md` and `REVIEW.md` (layered in that order when both are
non-empty, with `REVIEW.md` refining or overriding `AGENTS.md` for review
specifics, or whichever single non-empty file is present); the prompt adds shared instructions
for every reviewer: diff scope and sandbox limits (focus on issues introduced or
worsened by the diff, and never raise Blocker or Major solely because a runtime,
build, or dependency check cannot execute without `node_modules`, `.git`, or
network), a severity rubric (`Blocker`, `Major`, `Minor`, `Suggestion`),
security, type safety, and missing tests, and
implicit state machines the diff adds or extends (Major when an impossible
combination or stale async result is reachable, judged by the installed
`explicit-state-machines` skill's convert and leave-alone criteria when the
snapshot has it and the diff leaves that skill unchanged, since the snapshot is
the reviewed head). Outside agent-tool's own repository, which its package name
identifies, the prompt also names the changed files agent-tool generated there:
the managed skill files `.agent-tool-skills.json` records and the rule files
`.agent-tool-permissions.json` records, in `.claude/settings.json` only the
recorded rules. The reviewer lists findings about their contents under an
`Upstream (agent-tool):` heading, with no severity and without raising the
verdict, and still reviews the repository's own changes around them. The
snapshot's manifests only select among the paths whose contents match what the
running release installs, so a hand-edited skill or rules file or a forged
manifest entry stays under normal review; past 30 paths the skill files are
counted under their manifest, and a missing or malformed manifest adds nothing.
Files are materialized from raw Git blobs with collision and path
validation, and diffs are text-only without external drivers, so attributes
cannot hide text. Committed media, fonts, PDFs, and archives stay out of the
prompt: a changed path with such an extension and a blob on either side
holding a NUL byte in its first 8000 bytes (Git's own test, read from the
blob) is listed after the patch with its status and each side's kind, size,
and blob or submodule commit, and any text or submodule commit on its other
side follows as a deletion or new file. Every other path, including a source
file holding a NUL and an asset path that is a directory on one side, is
patched in full. Git first reports the exact paths each pathspec selects,
with Unicode precomposition off; if they differ from the intended set,
nothing is listed and every change is patched in full. Snapshots are
cleaned up, output must end in a standalone verdict line (tolerating basic
Markdown emphasis/code wrapping and a trailing period), an incomplete but
successful run is retried once, and once the review input is pinned a structured
`review-receipt` JSON line (with `actualModel`, `reason`, `durationMs`, and
`attempts`) is emitted to stderr alongside local ledger `started`/`finished`
events on every exit path, including HEAD drift and signal interruption. Helper Git operations disable hooks and replace objects.
Reviewer executables must resolve outside the project, reviews time out, and a
review is rejected if HEAD moves before it returns. A reviewer past its timeout,
or one running when the review receives SIGINT, SIGTERM, or SIGHUP, is stopped
and killed if it outlives a five-second grace period. An interrupted review
starts no retry, removes its snapshot, and then ends by the same signal.

Each harness runs with its own read-only protections:

- **Antigravity CLI (`agy`)**: a neutral empty working directory (so no
  repository-controlled `AGENTS.md`, `GEMINI.md`, hooks, MCP configs, or skills
  load), `--disable-slash-commands`, NDJSON `stream-json` stdin/stdout, and
  session-only `--settings` (`agentMode: ""`, `toolPermission: "request-review"`,
  `allowNonWorkspaceAccess: false`) allowing `read_file` on the snapshot alone
  while denying commands, writes, URLs, and MCP tools. Prompts above the CLI's
  inline message ceiling offload the untrusted diff envelope to a read-only
  `diff.patch` allowed through `read_file` so `## Instructions` and the
  `VERDICT:` requirement are never truncated. User-global rules,
  skills, hooks, and plugins under `~/.gemini/` still load because `agy` has no
  `--safe-mode` flag, though `--settings` denies still outrank user allow rules.
  Its `actualModel` is the model the stream reports (agy 1.6 names it in the
  `init` event only when `--model` is passed), else, without `--model`, the
  `model` in `$HOME/.gemini/antigravity-cli/settings.json` that agy falls back
  to, read once before the run and recorded only after a `SUCCESS` result. A reported name may be a CLI id (`gemini-4-neon-low`) or a
  display name (`Gemini 3 Pro (High)`: words starting with a capital, digit, or
  bracket, within matrix's report `MODEL_PATTERN`); anything else, including
  ids `--model` accepts but that pattern does not (`@`, `+`, a leading `_`), is
  recorded as `null`. `--model` and `review.agyModel` still take ids without spaces.
- **Claude**: safe mode, read-only tools, and `--output-format json` so
  `actualModel`, token usage, cost, and structured error status are recorded
  without changing the verdict gate.
- **Codex**: an ephemeral session, snapshot-scoped filesystem permissions, no
  inherited environment for model commands, hosted web search disabled,
  `--json` event capture for token usage/model metadata (with cached tokens
  subtracted from `inputTokens` to match Claude's uncached-input semantics), and
  final-message capture (`--output-last-message`).
- **OpenCode**: a private `--standalone` server rather than the shared
  background service, which would never see the review's configuration; an
  empty directory as its working directory, `PWD`, and config directory, so
  neither the checkout nor the user's global config, plugins, or MCP servers
  load; project config and Claude Code compatibility turned off; inline
  permissions that deny every tool except specific read-only ones; and
  `--format json` NDJSON event capture so `actualModel`, token usage, cost, and
  structured errors are recorded alongside the verdict gate.

Unknown or unsupported CLI flags fail the run instead of silently dropping a
protection. These are harness-level protections, not uniform OS isolation:
`agy`, Claude, and OpenCode rely on their own permission implementations, and every
reviewer runs with local authentication in the host environment. A verdict
shows that a review completed, not that its findings are correct.

`pr merge` binds the squash to the reviewed HEAD through GitHub's atomic
expected-HEAD check. GitHub has no equivalent expected-base check. By default
that is accepted: a PR whose required checks passed merges after its base moved
as long as GitHub reports no conflict and configured versions are current
against the live base, and the shipping skills read the default branch's
health with `repo base-health` and repair a broken combination there. With
`merge.requireStrictBaseFreshness`, the head must contain the live base and
`pr merge` refuses unless an active repository ruleset that the authenticated
actor cannot bypass requires strict status checks on the base. Classic branch
protection is not inspected. Reviews
can resolve fork PR bases; `pr open` supports same-repository branches.

## Development

See [development guidance](development.md) for the pinned toolchain, source and
script layout, reproducible validation, and generated skill-bundle requirements.

## Releases

See [shipping and release](development.md#shipping-and-release) for npm trusted
publishing, exact-commit/tarball verification, standalone archives, Homebrew formula
and Debian packaging. Artifact workflows do not create a hosted tap or APT repo.

## Further reading

- [Design](design.md): component boundaries and implementation choices.
- [Shared workflows](workflows.md): branch, hook, CI, and shipping contracts.
- [Images](images.md): brand image sources, targets, and output settings.
- [Screenshots](screenshots.md): the shared capture store, screenshot
  staging, its capture guard, and the gallery and carousel elements.
- [Videos](videos.md): the shared marketing video store, capture lock,
  provenance record, and repository contract.
- [Permissions](permissions.md): command classes and the harness rules
  generated from them.
- [Development](development.md): reproducible validation and release procedures.
- [Extraction record](extraction.md): the projects this tool was extracted
  from.
