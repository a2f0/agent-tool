import { spawnSync } from "node:child_process";
import { loadConfig } from "./config";
import { activeCooldowns, type CooldownMap, loadCooldowns } from "./review/cooldowns";
import { enabledReviewers, loadUserConfig, orderedEnabledReviewers, type ReviewerName } from "./userConfig";

const specifications = [
  { name: "git", help: [] as string[], flags: [] as string[] },
  { name: "gh", help: ["pr", "checks", "--help"], flags: ["--json"] },
  { name: "agy", help: ["--help"], flags: ["--input-format", "--output-format", "--disable-slash-commands", "--settings", "--effort"] },
  { name: "claude", help: ["--help"], flags: ["--safe-mode", "--permission-mode", "--effort", "--output-format"] },
  { name: "codex", help: ["exec", "--help"], flags: ["--ignore-user-config", "--ignore-rules", "--strict-config", "--ephemeral", "--output-last-message", "--json"] },
  // OpenCode 2: the variant rides in --model as provider/model#variant, --format json emits structured NDJSON events, and --standalone runs a private server.
  { name: "opencode", help: ["run", "--help"], flags: ["--standalone", "--agent", "--archived", "--format", "provider/model#variant"] },
];

export interface DoctorReport {
  schemaVersion: 1;
  config: ReturnType<typeof loadConfig>;
  /** Reviewers the user config turned off are listed here and never probed. */
  reviewers: {
    userConfig: string;
    enabled: ReviewerName[];
    disabled: ReviewerName[];
    order: ReviewerName[];
    cooldowns: CooldownMap;
  };
  tools: { name: string; version: string; compatible: boolean; missingFlags: string[] }[];
}

/** Probe only local versions and flags; never launch a model or print credentials. */
export function doctor(rootDir: string, env: NodeJS.ProcessEnv = process.env): DoctorReport {
  const config = loadConfig(rootDir);
  const user = loadUserConfig(env);
  const disabled: readonly string[] = user.review.disabled;
  const tools = specifications.filter(spec => !disabled.includes(spec.name)).map(spec => {
    const version = spawnSync(spec.name, ["--version"], { encoding: "utf8", timeout: 3000, maxBuffer: 256 * 1024, env });
    const help = spec.flags.length ? spawnSync(spec.name, spec.help, { encoding: "utf8", timeout: 3000, maxBuffer: 256 * 1024, env }) : undefined;
    const helpText = `${help?.stdout ?? ""}\n${help?.stderr ?? ""}`;
    const missingFlags = spec.flags.filter(flag => !helpText.includes(flag));
    return { name: spec.name, version: version.stdout?.trim() || "unavailable", compatible: version.status === 0 && (!help || help.status === 0) && missingFlags.length === 0, missingFlags };
  });
  return {
    schemaVersion: 1,
    config,
    reviewers: {
      userConfig: user.path,
      enabled: enabledReviewers(user),
      disabled: [...user.review.disabled],
      order: orderedEnabledReviewers(user),
      cooldowns: activeCooldowns(loadCooldowns({ env })),
    },
    tools,
  };
}
