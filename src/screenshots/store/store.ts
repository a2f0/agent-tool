/** The shared store's layout, and the file primitives every part of it writes with. */
import { lstatSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

/** One artifact type stored in `<artifacts>/<project>/<subdir>` and linked from each clone. */
export interface StoreKind {
  /** Subdirectory inside `<artifacts>/<project>/` that holds the capture and `capture.json`. */
  readonly subdir: string;
  /** Gitignored symlink in each clone pointing at `<artifacts>/<project>/<subdir>`. */
  readonly link: string;
  /** Lock file held beside the shared directory for the length of one capture. */
  readonly lock: string;
  /** Root `package.json` script `capture` runs (`bun run <script>`). */
  readonly script: string;
  /** Environment variable naming `<root>/<link>` for the capture script. */
  readonly outputEnv: string;
  /** Prefix added to `<project>/superseded/` entries when superseding a clone's own capture. */
  readonly supersededPrefix: string;
  /** CLI command group (`agent-tool <command> status|link|capture`). */
  readonly command: string;
  /** Managed skill that documents the repository contract for this store. */
  readonly skill: string;
  /** Plural noun for messages (`screenshots`, `videos`). */
  readonly plural: string;
}

export const SCREENSHOTS_STORE: StoreKind = {
  subdir: "screenshots",
  link: ".screenshots",
  lock: ".capture.lock",
  script: "screenshots",
  outputEnv: "SCREENSHOT_OUTPUT_DIR",
  supersededPrefix: "",
  command: "screenshots",
  skill: "capture-artifacts",
  plural: "screenshots",
};

export const VIDEOS_STORE: StoreKind = {
  subdir: "videos",
  link: ".videos",
  lock: ".videos.capture.lock",
  script: "videos",
  outputEnv: "VIDEO_OUTPUT_DIR",
  supersededPrefix: "videos-",
  command: "videos",
  skill: "capture-artifacts",
  plural: "videos",
};

/** The link every clone carries for screenshots, and the directory its capture writes. */
export const LINK = SCREENSHOTS_STORE.link;

/** Held for the length of one screenshot capture, beside the shared directory. */
export const LOCK = SCREENSHOTS_STORE.lock;

export interface Target {
  readonly name: string;
  readonly root: string;
  readonly project: string;
  readonly repo?: string;
  /** GitHub confirmed `repo`; false when it came from origin's URL alone. */
  readonly verified?: boolean;
  /** origin's URL name when GitHub reported another (a rename or other casing). */
  readonly alias?: string;
  /** --project chose the namespace; nothing may substitute another. */
  readonly explicit?: boolean;
  /** GitHub's node id for `repo`, which survives renames and transfers. */
  readonly id?: string;
}

export function storeDir(target: Target, artifacts: string, kind: StoreKind = SCREENSHOTS_STORE): string {
  return path.join(artifacts, target.project, kind.subdir);
}

export function lockPath(target: Target, artifacts: string, kind: StoreKind = SCREENSHOTS_STORE): string {
  return path.join(artifacts, target.project, kind.lock);
}

export function lexists(file: string): boolean {
  try {
    lstatSync(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * Replaces a file through a private, hidden temporary file beside it, so a
 * reader never sees half a file and concurrent writers never share one.
 */
export function writeAtomic(file: string, text: string, mode?: number): void {
  const temporary = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${process.hrtime.bigint()}.tmp`);
  writeFileSync(temporary, text, { flag: "wx", ...(mode === undefined ? {} : { mode }) });
  renameSync(temporary, file);
}
