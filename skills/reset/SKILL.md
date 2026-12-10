---
name: reset
description: Return a clean checkout to its updated default branch after confirmed shipping or an explicit checkout cleanup request.
---

# Reset

This is checkout cleanup, not a destructive Git reset. Read repository guidance
for setup and hooks. Determine the default branch through the repository's
remote metadata rather than assuming main.

For post-merge cleanup, preview with
`agent-tool repo cleanup <PR-number> <shipped-head>`, then run it with `--apply`
within the authorized cleanup scope. It requires a confirmed MERGED PR, refuses
the default and `branch.exempt` branches, preserves local edits, checks exact
local/remote feature commits, verifies the merge is on the default branch, and
fast-forwards that branch. By default it prunes the
shipped local feature branch and deletes the matching remote branch if present.
Local pruning also applies after a squash merge or when GitHub already deleted
the remote branch; a missing remote is not evidence that local cleanup is done.
Pass `--keep-branch` when the user asked to preserve both feature refs.
Read the receipt's completed steps if a later operation fails; do not claim full
cleanup from a partial result. Verify the final branch and clean worktree, and
check that `git branch --list <feature-branch>` is empty unless keeping the branch.
If the feature branch is checked out in another worktree, shared cleanup always
reports a partial failure after updating the default branch and leaves both
feature refs in place. If that worktree does not belong to this finished task,
preserve it and report the remaining cleanup.

Standing checkouts — the canonical `<repo>` clone, numbered sibling clones
(`<repo>2`, `<repo>3`, ...), clones of other repositories, and
`checkouts/<name>` in a matrix workspace — stay and return to their updated
default branch. Ephemeral checkouts created for the finished task — linked
worktrees added for it (`<repo>-wt-*`, `<repo>-wt/<slice>`) and named,
non-numbered task clones (`<repo>-issue<N>`, `<repo>-<slug>`) — should be pruned
once confirmed shipping succeeds (unless the user asked to keep them). Before
removing any ephemeral checkout, run `agent-tool teardown` for it and require
empty `leftover` and `untracked` lists (not just exit 0), confirm no uncommitted
changes or unmerged work remain outside what landed on the default branch or was
explicitly superseded, check stashes (only entries on its branch for a linked
worktree, since worktrees share `refs/stash`), and inspect
`git status --ignored` so non-regenerable local state (real `.env*`, non-symlink
`.secrets`, `.wrangler/state`, local databases) is not destroyed. For an
ephemeral linked worktree checking out the shipped feature branch, leave it,
remove it from its main checkout with
`git -C <main-checkout> worktree remove <path>` (and remove an empty container
directory such as `<repo>-wt` if nothing else uses it) before running
`agent-tool repo cleanup <PR-number> <shipped-head> --apply` in the main
checkout so both feature refs prune cleanly (an exception to waiting for
post-merge release and base-health verification); if the main checkout is dirty
or on an unrelated branch, `repo cleanup` refuses, so preserve it and report the
remaining cleanup. For a standalone ephemeral clone or other ephemeral worktree,
complete `repo cleanup`, release/deploy verification, base-health, and
`teardown` first, move out of the directory, and then remove it along with any
temporary sibling runtime directory created strictly for it. Never remove a
dirty, busy, or standing/numbered checkout; preserve it and report why.

Remote branch deletion uses GitHub REST after checking the live ref to avoid
pre-push hooks. The API has no atomic expected-OID delete guard; the check and
deletion retain a small concurrent-update window. Fork PRs require manual remote
handling and are refused by the shared cleanup command.
Use a repository's stronger cleanup procedure when required, including atomic
remote deletion or additional local verification; do not weaken it to use the
shared command. The same local pruning and keep-branch outcomes still apply.

For an explicit checkout cleanup without a merged PR, preserve all feature refs:
check worktree/index, resolve the default branch with `repo context`, fetch it,
switch, and update by fast-forward only. Never discard or automatically stash
edits, force a diverged default branch, or infer shipping from Git ancestry after
a squash merge.

Run `agent-tool teardown` and stop what the finished work left running
(`teardown --apply` for recorded processes); report anything that remains.
Run the repository's documented dependency/hook setup if required. When copied
hooks are configured, use `agent-tool hooks check` and `hooks install --apply`;
inspect unmanaged hooks before an explicit `--adopt`, which backs them up.
Do not assume a package manager. Report final branch, commit, whether the shipped
local branch was pruned or preserved, any ephemeral checkouts pruned or
preserved, and unfinished cleanup or setup.
