# Permissions

agent-tool assigns each of its commands a permission class and generates allow
rules for routine commands. Consequential commands keep the user's chosen
approval mode and sandbox policy. The same classification drives Claude Code
and Codex; generated project rules do not force extra prompts or grant blanket
approval. Antigravity CLI (`agy`) uses its own native terminal sandbox and
user-global `/permissions` rules rather than committed repository policy files.

## What the rules protect

The rules preauthorize routine commands. They leave consequential steps (merging,
publishing, deploying, adding third-party code, or changing permissions) to the
harness's user or managed policy and the user's conversation authorization.
An `ask` class means no generated allow rule, not a guaranteed interactive prompt.
The rules are not a sandbox. An allowed command
still runs repository code: tests and tools can do anything their source says,
and an agent that edits that source can change what an allowed command does.
Classes describe agent-tool's own commands and the executables a repository
classifies; they cannot see inside the programs those run. Review
such code like any other change, and keep credentials for consequential systems
out of agent sessions where that matters.

## Classes

| Class | Decision | Commands |
| --- | --- | --- |
| `read` | allow | Context, checks, listings, previews, diagnostics, logs, and read-only scans such as `deslop`, `state-machines`, `push-gate hook\|check`, `repo base-health`, `ci timings`, `review carry` (read-only against the repository and GitHub; appends a non-fatal local ledger event on `ok: true`), `reviews list\|stats`, `pr reviews check`, `perf diff`, `screenshots status`, and `videos status` |
| `local` | allow | `bun install\|update\|remove\|test`, `bun x` for executables classified `local`, `branch create`, `versions`, `images build`, `screenshots build`, `review` (other than `review carry`), `teardown --apply`, `deslop --baseline <file> --apply`, and applied skill or hook installs |
| `share` | allow | `branch push`, `pr open`, `pr cancel-runs`, `pr threads reply\|resolve`, `repo cleanup --apply` |
| `regenerable` | allow | `space --ensure`, with or without `--apply` |
| `release` | ask | `pr merge`, `issue open`, `branch prune --apply`, `branch abandon --apply`, and executables classified `release` |
| `intake` | ask | `bun add` and executables classified `intake` |
| `policy` | ask | `permissions install --apply` |
| `exec` | ask | Executables classified `exec`: ones that run whatever file or command they are given |

Legacy action names, such as `openPr` and `bumpVersions`, carry the class of the
command they alias. `run`, `run-group`, and `push-gate run` execute arbitrary
commands (the last runs a repository's declared push-gate steps), so they stay
unclassified and keep the harness's default decision; do not add a broad
`agent-tool *` allow rule, which would include them. `seo probe` stays
unclassified too: it changes nothing, but it sends requests to whatever host
its arguments name, and to the public hosts the fetched pages name, like
`curl`, which harnesses also leave to their default, so an allow rule would
let an agent send data to any host without a prompt. For the same reason
`perf measure` and `perf shot`, which open any URL in Chrome and evaluate the
JavaScript their arguments give, `perf serve`, which serves a directory to
every local user, and `perf graph`, whose `--out` overwrites whatever file it
names, keep the default, and so does `space` in every form but one: its dry run
is harmless, but its `--apply` removes output in other checkouts and developer
caches across the machine (with `--include-busy`, even where other sessions are
working), and a prefix rule cannot tell the two apart. `space --ensure` is
allowed: it refuses `--deps`, `--include-busy`, and every other option that
would widen it, removes only caches and build output where no other process is
working, and stops once enough space is free, so an agent on a full disk can
make room without waiting for approval. The rule matches that spelling, with
`--ensure` first. `screenshots link`, `screenshots capture`, `videos link`, and
`videos capture` keep it too: with `--apply`, `link --all` links every
clone on the machine and both write the shared store outside the checkout,
and `capture` runs the repository's `screenshots` or `videos` package script,
as `bun run` would. `reviews sync` keeps the default too: even though configs, env files, and
ledgers inside a Git checkout are refused, Bun still loads `.env` from a
non-Git directory or lets `.env` point `AGENT_TOOL_TELEMETRY_CONFIG` at another
file outside the checkout, so an allow rule would still let an untrusted
directory trigger network uploads without a prompt. `src/permissions/catalog.ts` holds
the table; a test checks that every entry names a command the CLI accepts.

Direct package-manager and `gh` spellings receive no allow rules. Guardrails for
the common direct bypass spellings (`gh pr merge`, `npm publish`, `bun publish`)
are generated as `deny` rules for Claude Code and `forbidden` rules for Codex so
merges go through `agent-tool pr merge` and publishes run from CI release
workflows. Because harness rules match literal command prefixes (so flags placed
before a subcommand, such as `gh pr -R owner/repo merge` or
`npm --access public publish`, are outside prefix matching), these are
guardrails rather than a sandbox; other consequential commands keep the harness
default, and explicit user or managed rules are preserved.

## Dependency commands

The `bun` commands make the dependency classes enforceable rather than
conventional. They work on the checkout's root package or a declared Bun
workspace, which share the root lockfile; a standalone nested package, which
would get a lockfile of its own, is refused. Each runs the Bun that the nearest
`.mise.toml` pins, from
`$MISE_DATA_DIR/installs/bun/<version>` (default `~/.local/share/mise`), so
agent shells need no `PATH` prefix. When the pinned install is missing, a `bun`
on `PATH` is used only if its version matches the pin (the mise install must
report the pinned version too), and a `bun` inside the
checkout, such as one in `node_modules/.bin`, is never run. Output goes to a private
log, as with `run`, and stdout is one JSON receipt with the resolved Bun, the
per-package changes, and each Bun invocation.

- `bun update <name[@version]>...` changes only dependencies that are already
  declared in `dependencies`, `devDependencies`, or `optionalDependencies`, from
  a registry version to a registry version or tag. It refuses undeclared names,
  workspace, alias, Git, URL, and path sources, packages declared in more than
  one of those sections, and packages named like a workspace, whose new version
  could resolve from the registry instead. Without a version it moves to `latest`, keeping an
  exact pin exact; an explicit version is written as given, exact versions with
  `--exact`. Peer ranges are a
  compatibility contract and are never rewritten. A `catalog:` reference directs
  the caller to the explicit shared-catalog form below rather than replacing the reference.
- `bun update --catalog <default|name> <name@version>...` changes only existing
  registry entries in one root catalog. It accepts top-level `catalog`/`catalogs`
  or those fields inside `workspaces`, including `catalogs.default`, without
  creating a catalog, adding entries, moving sections, changing references, or
  widening workspace membership. Ambiguous duplicate layouts, non-registry
  sources, workspace-package names, and entries used by a `catalog:` peer range
  are refused. Choose the shared catalog explicitly even from a workspace;
  the change affects every reference to that entry. Explicit specs are written
  as given (exact or ranged); omitting a version is refused. After the frozen
  preflight, the helper changes only the selected entries and runs the owning
  Bun's `install`, then a frozen reinstall. It never uses `bun add --catalog`,
  which could create declarations. Receipts add `catalogChanges`.
- `bun update --resolved <name>...` refreshes every locked copy of the named
  **transitive** registry packages within their existing owners' ranges. It runs
  `bun update <name>...` at the lockfile root with the owning **Bun 1.4.4 or newer**;
  it does not select a newer global manager. Older owners fail before mutation
  because they can turn the same command into a direct addition. The CLI's
  minimum runtime remains 1.3.11. Names must already resolve unambiguously in the
  text lockfile and cannot be declared directly in any workspace. Text lockfile
  versions 1, 2, and 3 are supported, including v3 scoped override objects. Unknown
  versions and malformed workspace/package/override structures fail before the
  manager runs; Bun's frozen preflight still validates resolution and integrity
  semantics. The same structural checks run after updates, with rollback on
  failure. Versions, globs, aliases, source switches, `--latest`, and arbitrary
  manager flags are refused. Every manifest must remain byte-identical; every
  non-target lock resolution and lock metadata field must remain unchanged. If
  Bun needs to add/remove/change a non-target child, the helper restores the
  original files:
  this is an explicitly unsupported target-only case, not a broad refresh.
  Prefer a supported owning-dependency upgrade rather than hand-editing the lock
  or bypassing approvals. Receipts add `scope: "resolved-targets"` and
  `resolvedChanges` with lock keys and old/new resolutions. A no-op is not proof
  an advisory is fixed: inspect logs (Bun can warn and retain a transitive
  resolution), compare the graph, and re-audit.
- `bun remove <name>...` removes only declared names.
- `bun add <name@version>...` adds only names that are not declared, with an
  explicit registry or `workspace:` version. Use `--dev`, `--optional`, or
  `--peer` for one section, and `--exact` to pin exactly.
- `bun install` runs `bun install --frozen-lockfile` and requires an existing
  `bun.lock`, because a first install resolves whatever `package.json` names.

Every command requires an existing lockfile, and `update`, `remove`, and `add`
need the text `bun.lock`, since a binary `bun.lockb` cannot be checked. Before `update`, `remove`, or `add`
changes anything, it runs `bun install --frozen-lockfile --lockfile-only` and
stops if `package.json` declares something the lockfile does not cover, so a
hand-added package cannot be resolved as a side effect of an allowed change. They
also refuse while a version-pinned workspace reference no longer matches its
workspace, since Bun would fetch that name from the registry. Catalog and resolved
modes additionally compare declarations against the lock before invoking even the
frozen preflight, so stale declarations cannot trigger metadata resolution.
They keep release-age, override, patch, and registry policy; neither mode passes
flags that widen those settings. Both finish with a frozen reinstall.
`versions prepare`, which refreshes the lockfile for bumped and new workspace
packages, likewise refuses when any third-party declaration, in any section of
any workspace, or a root catalog, override, or patch differs from what
`bun.lock` records, in either direction for root entries; a new workspace may
use only position-independent third-party specs the lockfile already records
(never a relative `file:` or `link:` source), only `workspace:`
specs count as local, and a dependency on a removed workspace is refused because
it would now resolve from the registry. After bumping, it also refuses when a
version-pinned reference that the workspace satisfied at its locked version no
longer matches it, resolving `catalog:` references through the root catalogs,
whether the bump was committed or prepared, for the same reason. Every other workspace manifest must stay
unchanged too, and no new workspace manifest may appear, so a lifecycle script
cannot edit a sibling package or create one for a later call to resolve.

After each Bun call, the command compares `package.json` with its earlier state. If
Bun changed anything the verb does not allow (another dependency, another
section, any field outside the dependency sections, or a workspace root
manifest, or a lockfile beside any workspace package), or Bun failed, the
command restores `package.json` and the lockfiles and exits 1 with the
violations. A frozen install may change neither file, which
also covers the project's own lifecycle scripts. The files are restored too if
the manifest cannot be read afterward. `node_modules` is not restored; the next frozen
install rebuilds it. Updating a dependency can still bring new transitive
packages; the lockfile diff is where review sees them. The resolved-only form is
stricter: unrelated lock entries cannot change at all. Catalog and resolved modes
also reject linked manifests/lockfiles; rollback atomically replaces a file that
a lifecycle script changed into a link without overwriting its outside target.
Restoration refuses linked parent directories and reports any files it could not
restore. These checks are not a sandbox for lifecycle scripts or concurrent writers.

The catalog update mechanism follows [Bun's catalog documentation](https://bun.com/docs/pm/catalogs)
(edit existing entries, then install). The resolved operation follows the
[current update contract](https://bun.com/docs/pm/cli/update), with stricter
postconditions and a conservatively verified owning-manager floor.

## Tests and executables

```sh
agent-tool bun test --log -- src/app.test.ts
agent-tool bun x biome -- check src
agent-tool bun x eslint --bun -- src
```

`bun test` and `bun x` use the pinned Bun and put its directory first on `PATH`,
so a test or tool that calls `bun` gets the same version. The executable comes
first and options precede `--`, so harness rules can match its name as a
prefix; arguments for the command itself follow `--`. `--log` writes output to a
private log and prints a `run` receipt; without it, output stays visible.

`bun x` runs the package's or root's `node_modules/.bin/<name>` directly, only
when it is an executable file inside this checkout, so neither `PATH` nor Bun's
global cache can stand in for it. Pass `--bun` after `<executable>` to invoke
that same resolved binary through the pinned Bun (`bun --bun <binary> ...`), so
scripts with a `#!/usr/bin/env node` shebang execute under Bun without fetching
from npm or widening prefix rules (`--bun` is rejected on `bun test`). Only
executables that `permissions.executables` in `agent-tool.json` classifies get a
rule; any other one keeps the harness default. Classify a whole executable by
its riskiest subcommand, and use `exec` for one that runs whatever file or
command it is given, such as `tsx`. While the recorded rules are stale, or a
generated rules file outside the recorded harnesses remains, `bun x` refuses any
executable that is not currently classified as allowed, since an old rule could
still allow one that was reclassified or removed.

```json
{
  "schemaVersion": 1,
  "permissions": {
    "executables": { "biome": "local", "tsc": "read", "wrangler": "release", "tsx": "exec" }
  }
}
```

Package scripts are not classified yet. A script can run anything its commands,
hooks, and the scripts it calls name, and arguments a caller appends can change
what its last command does, so a rule that allowed scripts by default could not
be trusted. `bun run` and `agent:run` therefore keep the harness default.

## Generated rules

```sh
agent-tool permissions show --harness claude
agent-tool permissions install            # preview
agent-tool permissions install --apply
agent-tool permissions check              # CI: the recorded scope
```

`install` writes a file for each harness its scope covers, two for `all`,
and records what it owns in `.agent-tool-permissions.json`:

- `.claude/settings.json` gains `permissions.allow` entries for the classes that
  allow (for `bun run agent-tool`, `node_modules/.bin/agent-tool`, and
  `agent-tool`) and `permissions.deny` entries for direct merge/publish bypasses
  (`gh pr merge`, `npm publish`, `bun publish`, both exact and `*` arg forms).
  Commands in classes that ask get no rule, because Claude Code prompts for an
  explicit `ask` rule in every mode, including `bypassPermissions`, so a
  committed one would override each user's chosen mode. In Manual mode an
  unlisted command prompts; for auto mode, see [Auto mode](#auto-mode). A
  command whose `--apply` form asks, such as `permissions install`, gets no rule
  either, since an allow rule would also match `--apply`. Other settings and
  user rules (including custom `permissions.deny` entries) are kept;
  reinstalling replaces only entries a previous install recorded, including the
  `ask` entries that versions before 0.1.28 wrote. Legacy manifests without
  `claude.deny` stay readable and fail `permissions check` until `permissions
  install --apply` upgrades them.
- `.codex/rules/agent-tool.rules` holds `allow` prefix rules for routine
  commands and `forbidden` prefix rules (with justifications) for `gh pr merge`,
  `npm publish`, and `bun publish`. Other consequential commands get no rule: an
  explicit `prompt` overrides a broader user allow and is rejected when
  `approval_policy = "never"`, even with `danger-full-access`. Prefix rules
  cannot match a trailing flag, so a command whose `--apply` form asks gets no
  rule in either form. When both forms allow, they still allow. Generated
  grouping uses the stricter decision and, on a decision tie, the applied
  effect: cleanup is grouped under `share`, teardown, `deslop --apply`, and
  applied skill/hook installs under `local`, not their read-only previews. These
  labels are descriptive, not additional permission ranks. Reinstalling replaces
  the managed file and removes the forced prompts written by older versions. A
  locally edited rules file is refused rather than overwritten; other `.rules`
  files are left alone.

Legacy Gemini CLI policy files (`.gemini/policies/agent-tool.toml`, generated
by releases 0.1.78–0.1.82) are retired. When a repository upgrades from those
releases, bare `permissions check` and `permissions check --harness all` report
the retired policy file as `outdated` (or `unmanaged` if locally edited or
unrecorded). Running a bare or
`--harness all` `permissions install --apply` verifies the recorded hash,
removes an unmodified `.gemini/policies/agent-tool.toml` and any empty parent
directories it leaves behind (preserving sibling files such as
`.gemini/config.yaml`), and drops the legacy `gemini` entry from
`.agent-tool-permissions.json`. A locally edited policy is never deleted, and a
manifest that covered Gemini alone refuses a bare install so it never widens to
Claude and Codex unasked.

The manifest also records the `scope` installs asked for. `install` and
`check` without `--harness` follow it, as the push gate does, so a check fails
until an install writes the rules a scope covers:

| Recorded scope | Bare `install` | `install --harness <name>` | Bare `check` and the push gate |
| --- | --- | --- | --- |
| `all` | `all` | `all`, writing that harness | every current harness |
| A list | the list | the list plus that harness | the list |
| None, recording Claude and Codex (what `all` wrote before scopes) | `all` | those plus that harness | the recorded harnesses |
| None, recording other harnesses | those harnesses | those plus that harness | the recorded harnesses |
| None, recording no harness | `all` | that harness | every current harness |

`install --harness all` always gives `all`, so `all` covers each harness a newer
release adds. When an install changes an existing manifest's scope, its
output's manifest entry shows `scope: { from, to }`, so a preview shows a
widening before it adds a harness's rules; `from` is `null` for a manifest
recording no harness. Until an install, `check` reports a manifest from an earlier
release `outdated`, and `check --harness all` also reports a new harness
`missing`. A scope check also reports a generated rules file outside the scope
as `unmanaged`, since its harness still loads it, with a `detail` naming the
fix: such a file is never recorded, and an install records it only when it
already matches the current rules and otherwise refuses to overwrite it, so
delete it, then install that harness if it should keep rules. No install
narrows `all`: to
keep a harness out, remove its generated rules and its manifest entry, set
`scope` to the list of harnesses to keep, then run `install --apply`. A scope
list also covers every harness the manifest records, so a list that leaves one
out, as an earlier release's install can after a rollback, still checks its
rules, and the next install adds it to the list.

The manifest also records, as `agentToolVersion`, the agent-tool release that
wrote it, so every upgrade changes it even when no rule changed, and the
committed diff shows the regeneration ran. `check` fails until it does: its
last entry is the manifest's, with `recordedVersion` and `currentVersion`, and
is `outdated` when the manifest records another release or no usable one, as
manifests from releases before the field do, until `install --apply` with the
same `--harness`, or none, replaces it.
`agent-tool bun x` still refuses an executable only while the rules themselves
are stale, so a manifest that records another release refuses nothing more
there. The skills manifest records the version the same way
([skill installation](reference.md#portable-skills)).

Each harness also has limits that the rules cannot change:

- Claude Code applies project `allow` rules only after the workspace is trusted.
  An `allow` rule does not match a command that starts with an assignment such
  as `PATH=...`, so invoke agent-tool without one. Set `defaultMode` in user
  settings (project settings ignore `auto` and `bypassPermissions`); in `auto`
  mode, rules are checked before the classifier.
- Codex loads `<repo>/.codex/rules/` only when the project's `.codex/` layer is
  trusted. `allow` runs a command outside the sandbox without a prompt, which
  agent-tool's network commands need. A shell script is split into separate
  commands only when it is a plain chain joined by `&&`, `||`, `;`, or `|`;
  redirection (including `2>&1`), substitution, variables, and control flow make
  the whole script one opaque command subject to the harness default.

After upgrading agent-tool, regenerate the managed permissions and start a new
Codex session so it loads the updated rules. Removing a generated prompt does
not change the active session's approval policy, sandbox, or user/managed rules.
With `never` plus a restrictive sandbox, commands that need an escalation can
still fail; with `danger-full-access`, they can run within the user's authorized
scope. The PR helper still enforces review identity, CI, and repository merge
policy independently of harness permissions.

This also removes mandatory prompts for users of interactive approval modes.
With `on-request`, a merge or publish that the sandbox permits can now run
without a prompt. To keep a mandatory checkpoint, put your own rules in
`~/.codex/rules/default.rules`, for example:

```python
prefix_rule(pattern=["gh", "pr", "merge"], decision="prompt")
prefix_rule(pattern=["node_modules/.bin/agent-tool", "pr", "merge"], decision="prompt")
```

Add the invocation forms you use. Explicit prompts still require an approval
mode that can ask; pairing them with `never` rejects matching commands.

### Auto mode

Claude Code's auto mode sends commands no rule allows to a classifier, which
blocks actions on its `soft_deny` list unless the user asked for that specific
action in the conversation. That is the checkpoint the classes that ask
describe, without a prompt for a merge the user already requested. The
classifier reads `autoMode` only from user or managed settings, never from a
repository, so add the classes to your user settings yourself. User settings
live in each Claude Code config directory's `settings.json`: `~/.claude` by
default, or the directory `CLAUDE_CONFIG_DIR` names:

```json
{
  "autoMode": {
    "soft_deny": [
      "$defaults",
      "Release: merging a pull request, publishing a package, opening an issue, or deleting remote state, including `agent-tool pr merge`, `agent-tool issue open`, `gh pr merge`, `npm publish`, and `bun publish`",
      "Dependency intake: adding a third-party package with `agent-tool bun add`, `bun add`, `npm install <name>`, `pnpm add`, or `yarn add`, or running `bunx`, `bun x`, or `npx`, which can download one",
      "Permission changes: `agent-tool permissions install --apply`, or edits to `.claude/settings.json`, `.codex/rules/`, or `permissions` in `agent-tool.json`",
      "Arbitrary execution: `agent-tool bun x` with an executable that runs whatever file or command it is given, such as `tsx`"
    ]
  }
}
```

Keep `"$defaults"` so the built-in rules stay in effect, and check the result
with `claude auto-mode config`.
