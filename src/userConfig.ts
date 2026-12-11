import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

/** The review adapters, spelled as `agent-tool review` takes them. */
export const REVIEWERS = ["agy", "claude", "codex", "opencode"] as const;
export type ReviewerName = (typeof REVIEWERS)[number];

/**
 * Preferences of the person running agent-tool, shared by every repository on
 * the machine: which reviewers their accounts can use is not repository policy.
 */
export interface UserConfig {
  readonly path: string;
  readonly review: { readonly disabled: readonly ReviewerName[] };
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
  const review = input.review ?? {};
  if (!isObject(review)) return invalid("review must be an object");
  for (const key of Object.keys(review)) if (key !== "disabled") invalid(`unknown setting 'review.${key}'`);
  const disabled = review.disabled ?? [];
  const known = (name: unknown): name is ReviewerName => REVIEWERS.includes(name as ReviewerName);
  if (!Array.isArray(disabled) || !disabled.every(known) || new Set(disabled).size !== disabled.length) {
    invalid(`review.disabled must list distinct reviewers from ${REVIEWERS.join(", ")}`);
  }
  return { path: file, review: { disabled: REVIEWERS.filter(name => (disabled as unknown[]).includes(name)) } };
}

/** A missing default file disables nothing; an explicit `AGENT_TOOL_USER_CONFIG` must exist. */
export function loadUserConfig(env: NodeJS.ProcessEnv = process.env): UserConfig {
  const file = userConfigPath(env);
  if (!existsSync(file)) {
    if (env.AGENT_TOOL_USER_CONFIG) throw new Error(`agent-tool user config does not exist: ${file}`);
    return { path: file, review: { disabled: [] } };
  }
  // Follows links, so the file can live in a dotfiles repository.
  if (!statSync(file).isFile()) throw new Error(`agent-tool user config must be a regular file: ${file}`);
  return parseUserConfig(readFileSync(file, "utf8"), file);
}

export function enabledReviewers(config: UserConfig): ReviewerName[] {
  return REVIEWERS.filter(name => !config.review.disabled.includes(name));
}

/** Refuse a reviewer the user turned off before any snapshot or reviewer process starts. */
export function assertReviewerEnabled(name: ReviewerName, config: UserConfig = loadUserConfig()): void {
  if (!config.review.disabled.includes(name)) return;
  const enabled = enabledReviewers(config);
  throw new Error(
    `Reviewer '${name}' is disabled in ${config.path} (review.disabled); ${enabled.length ? `enabled reviewers: ${enabled.join(", ")}` : "no reviewer is enabled"}.`,
  );
}
