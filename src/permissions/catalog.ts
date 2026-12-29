/**
 * Permission classes for agent-tool's own commands. Harness rules are generated from
 * this table, so a command's risk is decided once, next to the code, instead of in
 * every harness configuration.
 */
export const CLASSES = {
  read: { decision: "allow", description: "Reads local or GitHub state without changing it." },
  local: { decision: "allow", description: "Changes only this checkout: files, local branches, lockfile installs, and versions of declared or already-resolved dependencies." },
  share: { decision: "allow", description: "Publishes work for review without changing a shared branch: pushes a feature branch, opens a PR, answers review threads, or prunes a merged PR's feature branch." },
  regenerable: { decision: "allow", description: "Removes only caches and build output that a command rebuilds, on this machine, where no other process is working." },
  release: { decision: "ask", description: "Merges into a shared branch, publishes a package, opens an issue, or deletes remote state." },
  intake: { decision: "ask", description: "Brings new third-party code into the repository." },
  policy: { decision: "ask", description: "Changes the permissions agents run with." },
  exec: { decision: "ask", description: "Runs whatever command or file its arguments name." },
} as const;
export type PermissionClass = keyof typeof CLASSES;
export type Decision = "allow" | "ask";

/** `applyClass` covers the same command with `--apply`; harnesses without flag matching use the stricter class. */
export interface CatalogEntry { command: string; class: PermissionClass; applyClass?: PermissionClass }

export const CATALOG: CatalogEntry[] = [
  ...["--help", "--version", "logs", "runs list", "doctor", "config show", "branch check", "branch status", "commits check", "checks binaries", "repo context", "policy check", "toolchain check", "toolchain env", "ci gate", "ci timings", "release plan", "release verify", "pr context", "pr checks", "pr logs", "pr preflight", "pr reviews check", "pr threads list", "versions plan", "versions check", "dependencies check-terraform-plan", "dependencies diff", "skills list", "skills check", "hooks check", "push-gate hook", "push-gate check", "repo base-health", "review carry", "reviews list", "reviews stats", "images list", "graph check", "state-machines", "permissions show", "permissions check", "proc list", "perf diff", "screenshots status", "videos status"]
    .map(command => ({ command, class: "read" as const })),
  ...["bun install", "bun update", "bun remove", "bun test", "branch create", "versions bump", "versions prepare", "versions resolve-conflicts", "images build", "screenshots build", "review", "init", "proc stop"]
    .map(command => ({ command, class: "local" as const })),
  { command: "skills install", class: "read", applyClass: "local" },
  { command: "hooks install", class: "read", applyClass: "local" },
  { command: "teardown", class: "read", applyClass: "local" },
  // `deslop --baseline <file> --apply` records the duplication ratchet in this checkout.
  { command: "deslop", class: "read", applyClass: "local" },
  { command: "permissions install", class: "read", applyClass: "policy" },
  ...["branch push", "pr open", "pr cancel-runs", "pr threads reply", "pr threads resolve"].map(command => ({ command, class: "share" as const })),
  // The one form of `space` with a rule: `--ensure` picks what it removes and refuses every option that would widen it
  // (`--deps`, `--include-busy`, names), so an agent on a full disk can make room and keep working.
  { command: "space --ensure", class: "regenerable" },
  { command: "pr merge", class: "release" },
  // Issues are opened only on explicit user request, so `issue open` asks rather than auto-allowing.
  { command: "issue open", class: "release" },
  // Cleanup acts only after GitHub confirms the PR MERGED and the local and remote
  // feature refs match the shipped head, so pruning them is routine follow-through.
  { command: "repo cleanup", class: "read", applyClass: "share" },
  // Prune reaches every branch in the repository, whoever owns it, including a closed PR's branch
  // someone may reopen and a long-lived branch with no naming policy to mark it; each PR can restore
  // its branch, but its --apply asks.
  { command: "branch prune", class: "read", applyClass: "release" },
  // Abandon closes an open PR and can delete commits no PR holds, so its --apply asks.
  { command: "branch abandon", class: "read", applyClass: "release" },
  { command: "bun add", class: "intake" },
  // Legacy action names stay classified so a broad user rule cannot reach them unclassified.
  ...["checkVersions"].map(command => ({ command, class: "read" as const })),
  ...["bumpVersions", "resolveVersionConflicts", "solicitClaudeCodeReview", "solicitCodexReview", "solicitOpencodeReview"].map(command => ({ command, class: "local" as const })),
  { command: "openPr", class: "share" },
];
// `run`, `run-group`, `push-gate run` and `proc start` execute arbitrary commands, so they stay unclassified and keep the harness default.
// `seo probe` requests whatever host its arguments name, and public hosts its fetched pages name, like curl, so it keeps the harness default too.
// So do `perf measure` and `perf shot`, which open any URL in Chrome and evaluate the JavaScript their arguments give,
// `perf serve`, which serves a directory to every local user, `perf graph`, whose --out overwrites any file, and the rest of `space`, whose --apply removes output in other
// checkouts and developer caches across the machine, with --include-busy even where other sessions work.
// `screenshots link`, `screenshots capture`, `videos link`, and `videos capture` keep it as well: --apply links every clone
// on the machine with --all and writes the shared store outside the checkout, and capture runs the repository's script.
// `reviews sync` stays unclassified too: even with Git checkout paths refused, Bun still loads `.env` from
// non-Git directories or can point `AGENT_TOOL_TELEMETRY_CONFIG` at a file outside the checkout, so an allow
// rule would still let an untrusted directory trigger outbound uploads without a prompt.
// `bun x` runs only executables that `permissions.executables` classifies; project.ts adds those.
// Package scripts are not classified, so `bun run` keeps the harness default.

/** How agents invoke an installed agent-tool: the package script, the bin link, or PATH. */
export const INVOCATIONS = ["bun run agent-tool", "node_modules/.bin/agent-tool", "agent-tool"];

const rank = (value: PermissionClass) => CLASSES[value].decision === "ask" ? 1 : 0;
/** Select the stricter decision; on ties label the rule by its applied effect, not its preview. */
export function strictest(entry: CatalogEntry): PermissionClass {
  return entry.applyClass && rank(entry.applyClass) >= rank(entry.class) ? entry.applyClass : entry.class;
}

export interface ForbiddenCommand {
  pattern: readonly string[];
  justification: string;
  match: string;
}

/** Universal hard blocks: direct bypasses of reviewed-head merges and CI release workflows. */
export const FORBIDDEN_COMMANDS: readonly ForbiddenCommand[] = [
  {
    pattern: ["gh", "pr", "merge"],
    justification: "Use agent-tool pr merge so preflight and exact reviewed-head binding run.",
    match: "gh pr merge 1",
  },
  {
    pattern: ["npm", "publish"],
    justification: "Package publishes run from verified CI release workflows, not directly from an agent shell.",
    match: "npm publish",
  },
  {
    pattern: ["bun", "publish"],
    justification: "Package publishes run from verified CI release workflows, not directly from an agent shell.",
    match: "bun publish",
  },
];

export interface ClaudePermissions { allow: string[]; ask: string[]; deny: string[] }

/**
 * Claude Code matches `*` across spaces and splits compound commands before matching.
 * Routine commands receive `allow` rules and direct merge/publish bypasses receive `deny`
 * rules. No `ask` rules are generated: Claude Code prompts for an explicit ask rule in every
 * mode, bypassPermissions included, so a committed ask rule would override each user's
 * chosen mode. Classes that ask stay unlisted, so Manual mode prompts for them and auto
 * mode leaves them to the classifier. `ask` stays empty so that reinstalling removes the
 * ask rules earlier versions recorded.
 */
export function claudePermissions(project: CatalogEntry[] = []): ClaudePermissions {
  const allow: string[] = [];
  for (const invocation of INVOCATIONS) {
    for (const entry of [...CATALOG, ...project]) {
      // An allow rule also matches the `--apply` form, so a command whose `--apply` form asks gets none.
      if (CLASSES[strictest(entry)].decision !== "allow") continue;
      const base = `${invocation} ${entry.command}`;
      allow.push(entry.command.startsWith("--") ? `Bash(${base})` : `Bash(${base} *)`);
    }
  }
  const deny = FORBIDDEN_COMMANDS.flatMap(({ pattern }) => {
    const base = pattern.join(" ");
    return [`Bash(${base})`, `Bash(${base} *)`];
  });
  return { allow, ask: [], deny };
}

const quote = (value: string) => JSON.stringify(value);
const element = (values: string[]) => values.length === 1 ? quote(values[0]!) : `[${values.map(quote).join(", ")}]`;

/**
 * Routine commands receive `allow` rules and direct merge/publish bypasses receive
 * `forbidden` rules. No `prompt` rules are generated: Codex's explicit prompt rules
 * reject commands when approval_policy is never, even with danger-full-access.
 * Asking classes stay unlisted so the user's approval and sandbox policies apply.
 */
export function codexRules(project: CatalogEntry[] = []): string {
  const lines = [
    "# Managed by agent-tool; regenerate with `agent-tool permissions install --apply`.",
    "# Routine commands receive allow rules; direct merge/publish bypasses receive forbidden rules.",
    "# Other commands keep the user's approval and sandbox policies; explicit prompts would reject them in never mode.",
    "# A command whose --apply form asks gets no rule, since prefixes also match --apply.",
    "# Equal decisions group under the applied effect, not the read-only preview.",
  ];
  const groups = new Map<string, { prefix: string[]; last: string[]; class: PermissionClass }>();
  const add = (tokens: string[], value: PermissionClass) => {
    if (CLASSES[value].decision !== "allow") return;
    const prefix = tokens.slice(0, -1), key = `${value}\0${prefix.join("\0")}`;
    const group = groups.get(key) ?? { prefix, last: [], class: value };
    group.last.push(tokens.at(-1)!); groups.set(key, group);
  };
  for (const invocation of INVOCATIONS) for (const entry of [...CATALOG, ...project]) add([...invocation.split(" "), ...entry.command.split(" ")], strictest(entry));
  for (const value of Object.keys(CLASSES) as PermissionClass[]) {
    const rules = [...groups.values()].filter(group => group.class === value);
    if (!rules.length) continue;
    lines.push("", `# ${value}: ${CLASSES[value].description}`);
    for (const rule of rules) {
      const pattern = [...rule.prefix.map(quote), element(rule.last)].join(", ");
      lines.push(`prefix_rule(pattern=[${pattern}], decision="allow", match=[${quote([...rule.prefix, rule.last[0]!].join(" "))}])`);
    }
  }
  lines.push("", "# forbidden: Direct bypasses of reviewed-head merges and CI release workflows.");
  for (const rule of FORBIDDEN_COMMANDS) {
    const pattern = rule.pattern.map(quote).join(", ");
    lines.push(`prefix_rule(pattern=[${pattern}], decision="forbidden", justification=${quote(rule.justification)}, match=[${quote(rule.match)}])`);
  }
  return `${lines.join("\n")}\n`;
}
