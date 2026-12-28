/** Which store namespace a repository uses, and the owner file that reserves it. */
import { spawnSync } from "node:child_process";
import { linkSync, mkdirSync, readdirSync, readFileSync, readlinkSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { githubRepo } from "../../system/checkouts";
import { gitValue } from "./git";
import { readRecord } from "./record";
import { lexists, SCREENSHOTS_STORE, type StoreKind, type Target, VIDEOS_STORE, writeAtomic } from "./store";

export { githubRepo };

/**
 * owner/name as GitHub reports it now, following renames and fixing case. Asks
 * about origin's repository by name, since bare `gh repo view` prefers an
 * `upstream` remote and would name a fork's parent. MATRIX_ARTIFACTS_NO_GH
 * skips the network (offline use and tests).
 */
function canonicalRepo(root: string, parsed?: string): Resolved | undefined {
  if (process.env.MATRIX_ARTIFACTS_NO_GH) return undefined;
  // Without a github.com origin there is no name to ask about, and bare `gh repo view` could answer for a fork's parent.
  if (!parsed) return undefined;
  // Bounded: a stalled network falls back to origin's URL rather than hanging `status`.
  // Host-qualified, so a GH_HOST pointing elsewhere never answers for a github.com origin.
  const result = spawnSync("gh", ["repo", "view", `github.com/${parsed}`, "--json", "nameWithOwner,id", "--jq", '.nameWithOwner + " " + .id'], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 20_000,
  });
  const [repo, id] = result.status === 0 ? result.stdout.trim().split(/\s+/) : [];
  return repo && /^[^/\s]+\/[^/\s]+$/.test(repo) ? { repo, ...(id ? { id } : {}) } : undefined;
}

/** GitHub's current name for a repository and its node id, which survives renames and transfers. */
export interface Resolved {
  readonly repo: string;
  readonly id?: string;
}

/** origin's GitHub name, GitHub's current name for it, and its node id, each when known. */
function identity(root: string, resolve: (root: string, parsed?: string) => Resolved | string | undefined) {
  const remote = gitValue(root, "remote", "get-url", "origin");
  const parsed = remote ? githubRepo(remote) : undefined;
  const resolved = resolve(root, parsed);
  if (typeof resolved === "string") return { parsed, canonical: resolved, id: undefined };
  return { parsed, canonical: resolved?.repo, id: resolved?.id };
}

/**
 * A repository's store namespace: its GitHub name, like matrix-secrets'. GitHub
 * names it when reachable (a clone's remote can carry a pre-rename name or other
 * casing); otherwise origin's URL does. A repository with neither needs --project.
 */
export function targetFor(root: string, project?: string, resolve: (root: string, parsed?: string) => Resolved | string | undefined = canonicalRepo): Target {
  const { parsed, canonical, id } = identity(root, resolve);
  const repo = canonical ?? parsed;
  const name = namespaceName(root, repo, project);
  return {
    name: path.basename(root),
    root,
    project: name,
    ...(repo ? { repo } : {}),
    verified: canonical !== undefined,
    ...(canonical && parsed && parsed !== canonical ? { alias: parsed } : {}),
    ...(project ? { explicit: true } : {}),
    ...(id ? { id } : {}),
  };
}

/** --project, else the repository's name; refuses a repository with neither, and names that are not one plain directory. */
function namespaceName(root: string, repo: string | undefined, project: string | undefined): string {
  if (!repo && !project) throw new Error(`${root} has no GitHub origin; pass --project to name its namespace`);
  const name = project ?? repo!.split("/")[1]!;
  if (!/^[A-Za-z0-9._-]+$/.test(name) || name === "." || name === "..") throw new Error(`'${name}' is not a usable project name`);
  return name;
}

/** The repository a namespace belongs to, reserved by the first clone that links or captures into it. */
export const OWNER = "repository.json";

/** A namespace's owner file: its repository and the remote names GitHub confirmed for it. */
interface Owner {
  repo: string;
  aliases: string[];
  id?: string | undefined;
  explicit?: boolean | undefined;
}

function readOwner(file: string): Owner | undefined {
  try {
    const value = JSON.parse(readFileSync(file, "utf8")) as { repo?: unknown; aliases?: unknown; id?: unknown; explicit?: unknown };
    if (typeof value.repo !== "string" || value.repo === "") return undefined;
    const aliases = Array.isArray(value.aliases) ? value.aliases.filter((alias): alias is string => typeof alias === "string") : [];
    return { repo: value.repo, aliases, ...(typeof value.id === "string" ? { id: value.id } : {}), ...(value.explicit === true ? { explicit: true } : {}) };
  } catch {
    return undefined;
  }
}

/** Adds a GitHub-confirmed remote name to the owner file, atomically, so offline clones still find the namespace. */
function writeOwner(file: string, owner: Owner): void {
  const body = {
    repo: owner.repo,
    ...(owner.aliases.length ? { aliases: owner.aliases } : {}),
    ...(owner.id ? { id: owner.id } : {}),
    ...(owner.explicit ? { explicit: true } : {}),
  };
  writeAtomic(file, `${JSON.stringify(body)}\n`);
}

/**
 * Read, change, and write the owner file under its own short lock, so two
 * clones recording different aliases at once both keep theirs. `change`
 * returns the new owner, or undefined to leave the file alone.
 */
export function updateOwner(file: string, change: (owner: Owner | undefined) => Owner | undefined, waitMs = 10_000): void {
  const lock = `${file}.lock`;
  const mine = `${lock}.${process.pid}.${process.hrtime.bigint()}`;
  writeFileSync(mine, `${process.pid}\n`, { flag: "wx" });
  try {
    linkWhenFree(mine, lock, waitMs);
    try {
      const next = change(readOwner(file));
      if (next) writeOwner(file, next);
    } finally {
      unlinkSync(lock);
    }
  } finally {
    unlinkSync(mine);
  }
}

/** Hard-links `mine` to `lock` once no other process holds it, polling for up to `waitMs`. */
function linkWhenFree(mine: string, lock: string, waitMs: number): void {
  for (const deadline = Date.now() + waitMs; ; ) {
    try {
      linkSync(mine, lock);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      // Never broken automatically: two recovering processes could each remove the other's fresh lock.
      if (Date.now() > deadline)
        throw new Error(`${lock} is held; an update takes milliseconds, so if no link or capture is running it was left by a killed process: remove it`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}

/** Reserve the namespace for this repository, or explain whose it is. */
export function claimNamespace(target: Target, artifacts: string, apply: boolean, kind: StoreKind = SCREENSHOTS_STORE): string | undefined {
  const file = path.join(artifacts, target.project, OWNER);
  const damaged = () => lexists(file) && readOwner(file) === undefined;
  if (!apply) return decideClaim(target, artifacts, readOwner(file), damaged(), kind).error;
  // Decide and write under the owner lock, so a concurrent claim sees this one's result.
  mkdirSync(path.dirname(file), { recursive: true });
  let error: string | undefined;
  updateOwner(file, owner => {
    const result = decideClaim(target, artifacts, owner, damaged(), kind);
    error = result.error;
    return result.error ? undefined : result.next;
  });
  return error;
}

/** Why a claim is refused, or the owner record to write; neither when the namespace is this repository's as recorded. */
interface Claim {
  readonly error?: string;
  readonly next?: Owner;
}

const lower = (name: string) => name.toLowerCase();

function foreignClaim(holder: string, identity: string): Claim {
  return { error: `the store holds captures of ${holder}, not ${identity}; pass --project to use another namespace` };
}

function decideClaim(target: Target, artifacts: string, owner: Owner | undefined, damaged: boolean, kind: StoreKind): Claim {
  const identity = target.repo ?? `local:${target.project}`;
  if (damaged) return foreignClaim("(unreadable repository.json)", identity);
  if (!owner) return firstClaim(target, artifacts, identity, kind);
  return ownedClaim(target, owner, identity);
}

/** A namespace with no owner file yet: refuse it only when its capture record names another repository. */
function firstClaim(target: Target, artifacts: string, identity: string, kind: StoreKind): Claim {
  const subdirs = [...new Set([kind.subdir, SCREENSHOTS_STORE.subdir, VIDEOS_STORE.subdir])];
  const recorded = subdirs.map(subdir => readRecord(path.join(artifacts, target.project, subdir))?.repo).find(Boolean);
  const renamed = target.alias !== undefined && recorded !== undefined && lower(recorded) === lower(target.alias);
  if (recorded !== undefined && lower(recorded) !== lower(identity) && !renamed) return foreignClaim(recorded, identity);
  return {
    next: {
      repo: identity,
      aliases: target.verified && target.alias ? [target.alias] : [],
      id: target.verified ? target.id : undefined,
      explicit: target.explicit,
    },
  };
}

/** A namespace with an owner: this repository's under its name, a confirmed earlier name, or its GitHub id. */
function ownedClaim(target: Target, owner: Owner, identity: string): Claim {
  // GitHub's node id survives renames and transfers; a different id is a different repository, whatever its name.
  if (target.verified && target.id !== undefined && owner.id !== undefined && owner.id !== target.id) {
    return foreignClaim(`${owner.repo} (another GitHub repository, ${owner.id})`, identity);
  }
  const names = [owner.repo, ...owner.aliases].map(lower);
  const sameName = lower(owner.repo) === lower(identity);
  // The same repository after renames or transfers: GitHub confirmed origin's old name, which the namespace
  // knows, or GitHub's id matches the recorded one.
  const priorName = target.alias !== undefined && names.includes(lower(target.alias));
  const sameId = target.verified === true && target.id !== undefined && owner.id === target.id;
  if (!sameName && !(target.verified && (priorName || sameId))) return foreignClaim(owner.repo, identity);
  if (!target.verified) return {};
  return confirmedOwner(target, owner, identity);
}

/**
 * The owner record once GitHub confirmed this repository as `identity`: that
 * name, every other name it was known by as an alias, and its id; nothing to
 * write when the record already says so.
 */
function confirmedOwner(target: Target, owner: Owner, identity: string): Claim {
  const aliases = [...owner.aliases, owner.repo, ...(target.alias ? [target.alias] : [])].filter(
    (name, index, all) => lower(name) !== lower(identity) && all.findIndex(other => lower(other) === lower(name)) === index,
  );
  const next = { ...owner, repo: identity, aliases, id: owner.id ?? target.id };
  const changed = JSON.stringify(next) !== JSON.stringify({ ...owner, id: owner.id });
  return changed ? { next } : {};
}

/**
 * The target with its project spelled like an existing namespace that differs
 * only in case, so a repository whose GitHub name gains capitals keeps its store
 * on case-sensitive filesystems too.
 */
export function existingCase(target: Target, artifacts: string): Target {
  if (target.explicit) return target;
  let entries: string[];
  try {
    entries = readdirSync(artifacts);
  } catch {
    return target;
  }
  if (entries.includes(target.project)) return target;
  const variant = entries.find(entry => entry.toLowerCase() === target.project.toLowerCase());
  return variant ? { ...target, project: variant } : target;
}

/**
 * The namespace that already serves this repository: one whose owner file names
 * its GitHub repository, or lists origin's name as an alias GitHub confirmed
 * earlier. Renames and transfers therefore keep one store whether a clone's
 * remote uses the old or the new name, online or offline. --project is never
 * overridden.
 */
export function knownNamespace(target: Target, artifacts: string, kind: StoreKind = SCREENSHOTS_STORE): Target {
  if (!target.repo) return target;
  if (target.explicit) {
    // The chosen namespace stays; offline, a confirmed old name of its owner still counts as that owner.
    const owner = readOwner(path.join(artifacts, target.project, OWNER));
    const confirmed = !target.verified && owner?.aliases.some(alias => alias.toLowerCase() === target.repo!.toLowerCase());
    return confirmed ? { ...target, repo: owner!.repo } : target;
  }
  let entries: string[];
  try {
    entries = readdirSync(artifacts);
  } catch {
    return target;
  }
  const names = [target.repo, target.alias].filter((name): name is string => name !== undefined).map(name => name.toLowerCase());
  const matches = entries
    .filter(entry => !entry.startsWith("."))
    .flatMap(entry => {
      const owner = readOwner(path.join(artifacts, entry, OWNER));
      if (!owner) return [];
      const canonical = owner.repo.toLowerCase() === target.repo!.toLowerCase();
      // Offline, origin's name counts only as an alias GitHub confirmed for that namespace.
      const confirmed = owner.aliases.some(alias => names.includes(alias.toLowerCase()));
      const verifiedAlias = target.verified && target.alias !== undefined && owner.repo.toLowerCase() === target.alias.toLowerCase();
      return canonical || confirmed || verifiedAlias ? [{ entry, owner, canonical }] : [];
    });
  // Prefer the namespace this clone already links to (for this store or the sibling artifact store), then the
  // one its current name owns (its own directory first), then this project's directory, so an extra --project
  // namespace stays shared across screenshots and videos without taking over other clones.
  const sibling = kind.subdir === VIDEOS_STORE.subdir ? SCREENSHOTS_STORE : VIDEOS_STORE;
  const linked = linkedNamespace(target, artifacts, kind) ?? linkedNamespace(target, artifacts, sibling);
  // Namespaces made with --project are extras: used implicitly only by a clone already linked to one.
  const primary = matches.filter(match => !match.owner.explicit);
  const chosen =
    matches.find(match => match.entry === linked) ??
    primary.find(match => match.canonical && match.entry === target.project) ??
    primary.find(match => match.entry === target.project) ??
    primary.find(match => match.canonical) ??
    primary[0];
  if (!chosen) return target;
  return { ...target, project: chosen.entry, repo: target.verified ? target.repo : chosen.owner.repo };
}

/** The namespace this clone's link points into, when it links to a namespace's store directory in this store. */
export function linkedNamespace(target: Target, artifacts: string, kind: StoreKind = SCREENSHOTS_STORE): string | undefined {
  try {
    const relative = path.relative(artifacts, path.resolve(target.root, readlinkSync(path.join(target.root, kind.link)))).split(path.sep);
    if (relative.length === 2 && relative[1] === kind.subdir) return relative[0];
  } catch {
    /* not linked */
  }
  return undefined;
}
