/** Each clone's `.screenshots` or `.videos` link into the shared store. */
import { lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmdirSync, type Stats, symlinkSync } from "node:fs";
import path from "node:path";
import { claimNamespace } from "./namespace";
import { lexists, SCREENSHOTS_STORE, type StoreKind, storeDir, type Target } from "./store";

export type LinkState =
  | { readonly state: "linked" }
  | { readonly state: "missing" }
  | { readonly state: "directory"; readonly entries: number }
  | { readonly state: "elsewhere"; readonly target: string }
  | { readonly state: "other" };

function sameFile(left: string, right: string): boolean {
  try {
    return realpathSync(left) === realpathSync(right);
  } catch {
    return false;
  }
}

export function linkState(target: Target, artifacts: string, kind: StoreKind = SCREENSHOTS_STORE): LinkState {
  const link = path.join(target.root, kind.link);
  let stats: Stats;
  try {
    stats = lstatSync(link);
  } catch {
    return { state: "missing" };
  }
  if (stats.isSymbolicLink()) {
    const destination = path.resolve(target.root, readlinkSync(link));
    const store = storeDir(target, artifacts, kind);
    // A link to the store's path counts even before the first capture creates the directory.
    return destination === store || sameFile(destination, store) ? { state: "linked" } : { state: "elsewhere", target: destination };
  }
  if (stats.isDirectory()) return { state: "directory", entries: readdirSync(link).length };
  return { state: "other" };
}

/**
 * Whether the root .gitignore ignores the link whatever its type. A
 * trailing slash (`.screenshots/` or `.videos/`) matches only a directory, so
 * the link would show up as untracked and hold back `matrix sync`.
 */
function ignorePatternMatchesFile(root: string, kind: StoreKind): boolean {
  let text = "";
  try {
    text = readFileSync(path.join(root, ".gitignore"), "utf8");
  } catch {
    return false;
  }
  return text
    .split("\n")
    .map(line => line.trim())
    .some(line => [kind.link, `/${kind.link}`, `**/${kind.link}`].includes(line));
}

function emptyOrMissing(directory: string): boolean {
  try {
    return readdirSync(directory).length === 0;
  } catch {
    return !lexists(directory);
  }
}

export interface LinkResult {
  readonly name: string;
  readonly project: string;
  readonly store: string;
  readonly before: LinkState["state"];
  /** What --apply does or did; absent when nothing needs doing. */
  readonly action?: "link" | "move-and-link" | "replace-empty-directory" | "supersede-and-link";
  /** With --supersede, where the clone's own capture was moved. */
  readonly superseded?: string;
  readonly applied?: boolean;
  /** Why it cannot be linked automatically. */
  readonly blocked?: string;
}

export type Action = NonNullable<LinkResult["action"]>;

/** Plan, and with apply perform, the link for one repository. */
export function link(
  target: Target,
  artifacts: string,
  apply: boolean,
  supersede = false,
  now = new Date(),
  kind: StoreKind = SCREENSHOTS_STORE,
): LinkResult {
  const store = storeDir(target, artifacts, kind);
  const base = { name: target.name, project: target.project, store };
  const state = linkState(target, artifacts, kind);
  const blocked = (reason: string): LinkResult => ({ ...base, before: state.state, blocked: reason });
  // A linked clone whose origin now names another repository must not keep reading this namespace.
  if (state.state === "linked") {
    // With --apply this also records a GitHub-confirmed rename in the owner file.
    const foreign = claimNamespace(target, artifacts, apply, kind);
    return foreign ? blocked(`${foreign}; remove ${kind.link} from this clone`) : { ...base, before: "linked" };
  }
  const refusal = linkRefusal(target, artifacts, state, kind);
  if (refusal) return blocked(refusal);
  const action = linkAction(state, store, supersede);
  if (!action)
    return blocked(`${kind.link} holds a capture and the store already holds another; compare them, then rerun with --supersede to move this clone's aside`);
  const superseded = supersededPath(target, artifacts, action, now, kind);
  if (!apply) return { ...base, before: state.state, action, ...(superseded ? { superseded } : {}) };
  const failure = applyLink(target, artifacts, store, state, action, superseded, symlinkSync, kind);
  if (failure) return blocked(failure);
  return { ...base, before: state.state, action, applied: true, ...(superseded ? { superseded } : {}) };
}

/**
 * Where supersede-and-link moves the clone's own capture; undefined for other
 * actions. Kept, never deleted: a person removes superseded captures once
 * nothing needs them.
 */
function supersededPath(target: Target, artifacts: string, action: Action, now: Date, kind: StoreKind): string | undefined {
  if (action !== "supersede-and-link") return undefined;
  return path.join(artifacts, target.project, "superseded", `${kind.supersededPrefix}${target.name}-${now.toISOString().replace(/[:.]/g, "-")}`);
}

/** Why an unlinked clone cannot be linked automatically, checked in this order. */
function linkRefusal(target: Target, artifacts: string, state: LinkState, kind: StoreKind): string | undefined {
  if (isInside(artifacts, target.root)) return `the store ${artifacts} is inside the repository`;
  if (!ignorePatternMatchesFile(target.root, kind)) return `the root .gitignore must list ${kind.link} without a trailing slash, so the link is ignored`;
  const foreign = claimNamespace(target, artifacts, false, kind);
  if (foreign) return foreign;
  if (state.state === "elsewhere") return `${kind.link} already links to ${state.target}; remove it by hand if that is stale`;
  if (state.state === "other") return `${kind.link} is neither a directory nor a link`;
  return undefined;
}

/** What linking does with the clone's current link path; undefined when both it and the store hold captures. */
function linkAction(state: LinkState, store: string, supersede: boolean): Action | undefined {
  if (state.state !== "directory") return "link";
  if (state.entries === 0) return "replace-empty-directory";
  if (emptyOrMissing(store)) return "move-and-link";
  if (supersede) return "supersede-and-link";
  return undefined;
}

/**
 * Performs a planned link; returns why it stopped, or undefined once linked.
 * `makeLink` creates the symbolic link; tests substitute one that fails.
 */
export function applyLink(
  target: Target,
  artifacts: string,
  store: string,
  state: LinkState,
  action: Action,
  superseded: string | undefined,
  makeLink: (target: string, file: string) => void = symlinkSync,
  kind: StoreKind = SCREENSHOTS_STORE,
): string | undefined {
  // Recheck at apply time: another process may have linked or written since the plan.
  const current = linkState(target, artifacts, kind);
  if (current.state !== state.state || (current.state === "directory" && state.state === "directory" && current.entries !== state.entries)) {
    return `${kind.link} changed while planning; run link again`;
  }
  const claimed = claimNamespace(target, artifacts, true, kind);
  if (claimed) return claimed;
  mkdirSync(path.dirname(store), { recursive: true });
  const linkPath = path.join(target.root, kind.link);
  const relative = path.relative(realpathSync(target.root), path.join(realpathSync(path.dirname(store)), path.basename(store)));
  const vacated = vacateLink(action, linkPath, store, superseded, kind);
  if (vacated) return vacated;
  try {
    makeLink(relative, linkPath);
  } catch (error) {
    if (action === "move-and-link") renameSync(store, linkPath);
    if (action === "supersede-and-link") renameSync(superseded!, linkPath);
    throw error;
  }
  return undefined;
}

/** Moves the clone's directory out of the way of the link, as the action says; returns why it could not. */
function vacateLink(action: Action, linkPath: string, store: string, superseded: string | undefined, kind: StoreKind): string | undefined {
  switch (action) {
    case "move-and-link":
      if (lexists(store)) rmdirSync(store); // empty, checked above; rename cannot replace it across all platforms
      try {
        renameSync(linkPath, store);
      } catch (error) {
        return `could not move ${kind.link} into the store (${(error as NodeJS.ErrnoException).code ?? String(error)}); move it by hand`;
      }
      break;
    case "supersede-and-link":
      mkdirSync(path.dirname(superseded!), { recursive: true });
      if (lexists(superseded!)) return `${superseded} already exists; run link again`;
      renameSync(linkPath, superseded!);
      break;
    case "replace-empty-directory":
      rmdirSync(linkPath); // fails, safely, if something was written meanwhile
      mkdirSync(store, { recursive: true });
      break;
    default:
      mkdirSync(store, { recursive: true });
  }
  return undefined;
}

function isInside(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}
