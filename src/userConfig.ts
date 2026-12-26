import { existsSync, lstatSync, readFileSync, statSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

/** The review adapters, spelled as `agent-tool review` takes them. */
export const REVIEWERS = ["agy", "claude", "codex", "opencode"] as const;
export type ReviewerName = (typeof REVIEWERS)[number];

/** Whether `value` is a known review adapter name. */
export function isReviewerName(value: unknown): value is ReviewerName {
  return REVIEWERS.includes(value as ReviewerName);
}

/**
 * Preferences of the person running agent-tool, shared by every repository on
 * the machine: which reviewers their accounts can use is not repository policy.
 */
export interface UserConfig {
  readonly path: string;
  readonly review: {
    readonly disabled: readonly ReviewerName[];
    readonly order?: readonly ReviewerName[];
  };
}

/** `AGENT_TOOL_USER_CONFIG`, else `$XDG_CONFIG_HOME/agent-tool/config.json`, else `~/.config/agent-tool/config.json`. */
export function userConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.AGENT_TOOL_USER_CONFIG) return path.resolve(env.AGENT_TOOL_USER_CONFIG);
  const xdg = env.XDG_CONFIG_HOME;
  const base = xdg && path.isAbsolute(xdg) ? xdg : path.join(env.HOME || homedir(), ".config");
  return path.join(base, "agent-tool", "config.json");
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function parseUserConfig(source: string, file: string): UserConfig {
  const invalid = (detail: string): never => { throw new Error(`Invalid agent-tool user config ${file}: ${detail}.`); };
  let input: unknown;
  try { input = JSON.parse(source); } catch { invalid("not valid JSON"); }
  if (!isObject(input)) return invalid("expected an object");
  for (const key of Object.keys(input)) if (key !== "schemaVersion" && key !== "review") invalid(`unknown setting '${key}'`);
  if (input.schemaVersion !== 1) invalid("schemaVersion must be 1");
  const review = input.review === undefined ? {} : input.review;
  if (!isObject(review)) return invalid("review must be an object");
  for (const key of Object.keys(review)) if (key !== "disabled" && key !== "order") invalid(`unknown setting 'review.${key}'`);
  const disabled = review.disabled === undefined ? [] : review.disabled;
  if (!Array.isArray(disabled) || !disabled.every(isReviewerName) || new Set(disabled).size !== disabled.length) {
    invalid(`review.disabled must list distinct reviewers from ${REVIEWERS.join(", ")}`);
  }
  let order: ReviewerName[] | undefined;
  if (review.order !== undefined) {
    const rawOrder = review.order;
    if (!Array.isArray(rawOrder) || !rawOrder.every(isReviewerName) || new Set(rawOrder).size !== rawOrder.length) {
      invalid(`review.order must list distinct reviewers from ${REVIEWERS.join(", ")}`);
    }
    order = (rawOrder as unknown[]).filter(isReviewerName);
  }
  return {
    path: file,
    review: {
      disabled: REVIEWERS.filter(name => (disabled as unknown[]).includes(name)),
      ...(order !== undefined ? { order } : {}),
    },
  };
}

/**
 * Whether a missing path hangs off a dangling link: its nearest existing
 * ancestor (or itself) is a link whose target is gone, as a dotfiles link to a
 * moved checkout leaves.
 */
function danglingLink(file: string): boolean {
  for (let current = file; ; current = path.dirname(current)) {
    try { lstatSync(current); } catch {
      if (current === path.dirname(current)) return false;
      continue;
    }
    return !existsSync(current);
  }
}

/**
 * A default file that is truly absent disables nothing. Anything else that
 * hides it fails closed, so a reviewer the user turned off never comes back on
 * by accident: a dangling link, an unreadable file, or an explicit
 * `AGENT_TOOL_USER_CONFIG` that does not exist.
 */
export function loadUserConfig(env: NodeJS.ProcessEnv = process.env): UserConfig {
  const file = userConfigPath(env);
  const unreadable = (error: unknown, dangling = false): never => {
    throw new Error(`Cannot read agent-tool user config ${file}: ${dangling ? "dangling link" : ((error as NodeJS.ErrnoException).code ?? String(error))}.`);
  };
  let stats: Stats;
  try {
    // Follows links, so the file can live in a dotfiles repository.
    stats = statSync(file);
  } catch (error) {
    // A file where a directory belongs (ENOTDIR) is a misplaced config, not an absent one.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return unreadable(error);
    if (danglingLink(file)) return unreadable(error, true);
    if (env.AGENT_TOOL_USER_CONFIG) throw new Error(`agent-tool user config does not exist: ${file}`);
    return { path: file, review: { disabled: [] } };
  }
  if (!stats.isFile()) throw new Error(`agent-tool user config must be a regular file: ${file}`);
  let source: string;
  try { source = readFileSync(file, "utf8"); } catch (error) { return unreadable(error); }
  return parseUserConfig(source, file);
}

export function enabledReviewers(config: UserConfig): ReviewerName[] {
  return REVIEWERS.filter(name => !config.review.disabled.includes(name));
}

/** Enabled reviewers ordered by `review.order` first, then remaining enabled reviewers in canonical order. */
export function orderedEnabledReviewers(config: UserConfig): ReviewerName[] {
  const remaining = new Set(enabledReviewers(config));
  const ordered: ReviewerName[] = [];
  for (const name of config.review.order ?? []) {
    if (remaining.delete(name)) ordered.push(name);
  }
  for (const name of REVIEWERS) {
    if (remaining.has(name)) ordered.push(name);
  }
  return ordered;
}

/** Refuse a reviewer the user turned off before any snapshot or reviewer process starts. */
export function assertReviewerEnabled(name: ReviewerName, config: UserConfig = loadUserConfig()): void {
  if (!config.review.disabled.includes(name)) return;
  const enabled = enabledReviewers(config);
  throw new Error(
    `Reviewer '${name}' is disabled in ${config.path} (review.disabled); ${enabled.length ? `enabled reviewers: ${enabled.join(", ")}` : "no reviewer is enabled"}.`,
  );
}
