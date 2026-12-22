/** The repositories a space cleanup covers. */
import { type Dirent, existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { type Checkout, githubRepo, isMatrixWorkspace, isolatedGit, namedRoot, toplevel, workspaceAt, workspaceCheckouts } from "../system/checkouts";

export type Target = Checkout;

export interface ResolveOptions {
  /** Also discover sibling clones (matched by origin remote), sibling matrix workspaces, and linked worktrees. */
  readonly siblings?: boolean;
  /** Also discover the linked worktrees of the seed repositories alone; `siblings` already includes them. */
  readonly worktrees?: boolean;
}

/** Canonical root when `directory` is its own Git repository Git can read, else undefined. */
function readableRoot(directory: string): string | undefined {
  let real: string;
  try {
    real = realpathSync(directory);
  } catch {
    return undefined;
  }
  try {
    const top = toplevel(real);
    return top !== undefined && realpathSync(top) === real ? real : undefined;
  } catch {
    return undefined;
  }
}

/** Normalized remote identity for matching sibling clones of the same repository. */
function originKey(root: string): string | undefined {
  const result = isolatedGit(root, ["remote", "get-url", "origin"]);
  if (result.status !== 0) return undefined;
  const url = result.stdout.trim();
  if (!url) return undefined;
  const gh = githubRepo(url);
  if (gh) return `github:${gh.toLowerCase()}`;
  try {
    return `path:${realpathSync(path.resolve(root, url))}`;
  } catch {
    return `url:${url}`;
  }
}

/** GitHub repo keys declared in a matrix workspace's `matrix.json`, best-effort offline. */
function manifestRepos(workspace: string): string[] {
  try {
    const parsed = JSON.parse(readFileSync(path.join(workspace, "matrix.json"), "utf8")) as { repos?: unknown };
    if (!Array.isArray(parsed.repos)) return [];
    return parsed.repos.filter((repo): repo is string => typeof repo === "string" && /^[^/\s]+\/[^/\s]+$/.test(repo)).map(repo => `github:${repo.toLowerCase()}`);
  } catch {
    return [];
  }
}

/** Expands `allowed` with offline rename aliases recorded in `matrix-artifacts/<project>/repository.json`. */
function addArtifactAliases(allowed: Set<string>, parent: string): void {
  const stores = [...new Set([process.env.MATRIX_ARTIFACTS_DIR ? path.resolve(process.env.MATRIX_ARTIFACTS_DIR) : undefined, path.join(parent, "matrix-artifacts")].filter((dir): dir is string => !!dir))];
  for (const store of stores) {
    let entries: Dirent[];
    try {
      entries = readdirSync(store, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(readFileSync(path.join(store, entry.name, "repository.json"), "utf8"));
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== "object") continue;
      const owner = parsed as { repo?: unknown; aliases?: unknown };
      const group: string[] = [];
      if (typeof owner.repo === "string" && owner.repo) group.push(`github:${owner.repo.toLowerCase()}`);
      if (Array.isArray(owner.aliases)) {
        for (const alias of owner.aliases) if (typeof alias === "string" && alias) group.push(`github:${alias.toLowerCase()}`);
      }
      if (group.some(key => allowed.has(key))) for (const key of group) allowed.add(key);
    }
  }
}

/** Every live, non-bare linked worktree root attached to `root`. */
function linkedWorktrees(root: string): string[] {
  const result = isolatedGit(root, ["worktree", "list", "--porcelain"]);
  if (result.status !== 0) return [];
  const found: string[] = [];
  let current: string | undefined;
  let bare = false;
  const flush = () => {
    if (current && !bare && existsSync(current)) {
      const real = readableRoot(current);
      if (real) found.push(real);
    }
    current = undefined;
    bare = false;
  };
  for (const line of result.stdout.split("\n")) {
    if (line === "") flush();
    else if (line.startsWith("worktree ")) current = line.slice("worktree ".length);
    else if (line === "bare") bare = true;
  }
  flush();
  return found;
}

function displayName(root: string, parent: string): string {
  return root.startsWith(`${parent}${path.sep}`) ? path.relative(parent, root).split(path.sep).join("/") : root;
}

/**
 * Repositories to clean. From a matrix workspace: the workspace and every
 * checkout, or the named checkouts. From anywhere else: the repository
 * containing the working directory, or the named paths.
 * With `siblings: true`, expands to matching clones beside the workspace or
 * repository (by `origin` remote and `matrix.json` / rename aliases), matching
 * checkouts inside sibling matrix workspaces, and linked worktrees.
 * With `worktrees: true`, expands only to the seed repositories' linked worktrees.
 */
export function resolveTargets(cwd: string, names: string[], options?: ResolveOptions): { workspace?: string; anchor: string; targets: Target[] } {
  const { here, workspace } = workspaceAt(cwd);
  let seed: Target[];
  if (names.length === 0) {
    if (workspace) seed = [{ name: path.basename(workspace), root: workspace }, ...workspaceCheckouts(workspace)];
    else if (here) seed = [{ name: path.basename(here), root: here }];
    else throw new Error(`${cwd} is not inside a git repository; run it from one, or name one`);
  } else {
    const resolved = names.map(name => {
      const root = namedRoot(cwd, workspace, name);
      return { name: path.basename(root), root };
    });
    seed = resolved.filter((target, index) => resolved.findIndex(other => other.root === target.root) === index);
  }
  const anchor = workspace ?? seed[0]!.root;
  const primaryParent = path.dirname(anchor);
  if (!options?.siblings) {
    if (!options?.worktrees) return { workspace, anchor, targets: seed };
    const roots = new Set(seed.map(target => target.root));
    const linked = [...new Set(seed.flatMap(target => linkedWorktrees(target.root)))].filter(root => !roots.has(root));
    return { workspace, anchor, targets: [...seed, ...linked.map(root => ({ name: displayName(root, primaryParent), root }))] };
  }

  const parents = [...new Set([primaryParent, ...seed.map(target => path.dirname(target.root))])];
  const allowed = new Set<string>();
  for (const target of seed) {
    const key = originKey(target.root);
    if (key) allowed.add(key);
  }
  if (workspace && names.length === 0) for (const key of manifestRepos(workspace)) allowed.add(key);
  for (const parent of parents) addArtifactAliases(allowed, parent);

  const matched = new Set<string>(seed.map(target => target.root));
  for (const parent of parents) {
    let entries: Dirent[];
    try {
      entries = readdirSync(parent, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const directory = path.join(parent, entry.name);
      if (isMatrixWorkspace(directory)) {
        const realWorkspace = readableRoot(directory);
        if (realWorkspace) {
          const key = originKey(realWorkspace);
          if (key && allowed.has(key)) matched.add(realWorkspace);
          let checkouts: Target[];
          try {
            checkouts = workspaceCheckouts(realWorkspace);
          } catch {
            checkouts = [];
          }
          for (const checkout of checkouts) {
            const checkoutKey = originKey(checkout.root);
            if (checkoutKey && allowed.has(checkoutKey)) matched.add(checkout.root);
          }
        }
        continue;
      }
      if (!existsSync(path.join(directory, ".git"))) continue;
      const real = readableRoot(directory);
      if (!real) continue;
      const key = originKey(real);
      if (key && allowed.has(key)) matched.add(real);
    }
  }

  for (const root of [...matched]) {
    for (const worktree of linkedWorktrees(root)) matched.add(worktree);
  }

  const targets = [...matched]
    .map(root => ({ name: displayName(root, primaryParent), root }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { workspace, anchor, targets };
}
