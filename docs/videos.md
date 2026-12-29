# Videos

`agent-tool videos status|link|capture` keep one marketing or demo video
capture per repository in the shared `matrix-artifacts` store outside its
clones, so videos captured and assembled in one checkout are immediately
available through `.videos` in every other clone on the machine. Capturing is a
separate step run through the `capture-artifacts` skill; builds and deploys never
capture.

## Shared store

```sh
agent-tool videos status                     # link state and newest capture
agent-tool videos link --apply               # point .videos at the store
agent-tool videos capture                    # dry run: what would run and be recorded
agent-tool videos capture --apply            # capture and assemble into the shared store
agent-tool videos status --all --json        # every clone on this machine
```

### Layout

The store uses the same root and namespace ownership as the
[shared screenshot store](screenshots.md#layout): `MATRIX_ARTIFACTS_DIR`, or
`matrix-artifacts` beside the matrix workspace a repository is (or is a
checkout of), or beside the repository outside one. Each repository shares one
project namespace (`<store>/<project>/repository.json`) across its screenshots
and videos:

- `<store>/<project>/videos/`: the video capture, which each clone's gitignored
  `.videos` links to with a relative symbolic link, and its provenance record,
  `capture.json`.
- `<store>/<project>/repository.json`: the owner file reserving `<project>` for
  one GitHub repository, shared with `<store>/<project>/screenshots/`.
- `<store>/<project>/.videos.capture.lock`: held for the length of one video
  capture. Separate from `.capture.lock`, so video and screenshot captures
  never contend with each other.
- `<store>/<project>/superseded/videos-<clone>-<time>/`: a clone's own video
  capture moved aside by `link --supersede`, kept for a person to remove.

### Commands

Repositories are checkout names (or `owner/name`) or paths. With none, the
commands cover the repository holding the working directory, or, from a matrix
workspace, every checkout that captures videos: one with a `videos` package
script or a `.videos` directory or link. `--all` (`status` and `link`) selects
every clone on this machine that captures videos into a namespace the store
already holds: clones beside the store and the checkouts of matrix workspaces
beside it, linked worktrees included. Repositories that capture screenshots
without a `videos` script or `.videos` are left out until they adopt video
capture. Every command takes `--json`; with nothing selected it prints `[]`.

- `status [repo...] [--all]` reports each clone's `.videos` link (`linked`,
  `missing`, `directory`, `elsewhere`, or `other`), its newest capture relative
  to HEAD (`current`, `behind`, `ahead`, `diverged`, or `unknown`), a running
  capture's lock, and a namespace that belongs to another repository. It exits
  1 unless every selected clone is linked and its own.
- `link [repo...] [--all] [--apply] [--supersede]` plans, and with `--apply`
  makes, each clone's `.videos` link. A missing `.videos` is linked and an
  empty directory replaced; an existing capture in a clone moves into an empty
  store, or with `--supersede` (never with `--all`) to
  `superseded/videos-<clone>-<time>/`. It refuses when the root `.gitignore`
  does not list `.videos` without a trailing slash, since `.videos/` matches
  only a directory and leaves a symlink untracked.
- `capture [repo] [--apply] [--allow-dirty] [-- args...]` checks that the
  repository has a `videos` package script, a clean tree, and a linkable
  `.videos`, then plans the capture. With `--apply` it links every unlinked
  clone of the store's video-capturing projects that needs no decision, itself
  first, then runs `bun run videos [args...]` in its own process group under
  `.videos.capture.lock`, with `VIDEO_OUTPUT_DIR` naming `.videos` and the
  script's output on stderr so `--json` on stdout stays parseable.

### Capture record and lock

`<store>/<project>/videos/capture.json` and `.videos.capture.lock` follow the
exact same schema, atomic transitions, process-group signal forwarding, partial
capture tainting, and stale-lock refusal semantics as
[screenshots capture records and locks](screenshots.md#capture-record-and-lock).

`videos status` is in the `read` permission class. `videos link` and
`videos capture` keep the harness's default decision, since `--apply` writes
outside the checkout and `capture` runs the repository's `videos` package
script.

## Repository contract

Any repository that captures videos follows one contract so
`agent-tool videos`, the shared store, and matrix audits work uniformly:

- Root `package.json` exposes a `videos` script that captures (and assembles,
  such as MP4 + poster frames via `ffmpeg`) into `<root>/.videos/`, forwarding
  extra arguments after `--` to the runner.
- Capture and assembly scripts honor `VIDEO_OUTPUT_DIR` when set, defaulting to
  `<root>/.videos` resolved from the repository root.
- Root `.gitignore` lists `.videos` with no trailing slash, so the symlink to
  the shared store is ignored too.
- Capture code writes files inside `.videos` (for example `<cut>/raw.webm`,
  `timeline.json`, `captions.srt`, `captions.vtt`, `<cut>.mp4`, `poster.png`)
  and never removes `.videos` itself or `capture.json`.
- A linked `.videos` store refuses direct unguarded runs that did not start
  under `agent-tool videos capture --apply` (checking `.videos.capture.lock`
  and `.videos/capture.json`).
