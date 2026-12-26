import { readFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import path from "node:path";
import { loadConfig, type AgentToolConfig } from "../config";
import { validateBinaryAllow } from "./config";
import { validateCommitSubject } from "../pr/validateCommitSubject";
import { stripPrNumberSuffix } from "../pr/prNumberSuffix";
import { assert, git, option, flag, output } from "./core";
import { gitEnvironment } from "../git/environment";

export function signatureAccepted(status: string, policy: AgentToolConfig["commits"]["signatures"]): boolean {
  return policy === "none" || (policy === "verified" ? ["G", "U"].includes(status) : ["G", "U", "E", "X", "Y", "R"].includes(status));
}

export function commitsCommand(args: string[], invoked = process.cwd()): number {
  const action = args.shift();
  const messageFile = option(args, "--message-file");
  if (messageFile) {
    assert(action === "check" && !args.length, "Usage: commits check --message-file <file>");
    const config = loadConfig();
    const message = readFileSync(path.resolve(invoked, messageFile), "utf8");
    const trailers = execFileSync("git", ["interpret-trailers", "--parse"], { input: message, encoding: "utf8", env: gitEnvironment(), maxBuffer: 1024 * 1024 });
    const errors: string[] = [];
    if (config.commits.rejectCoauthors && /^co-authored-by:\s*\S/im.test(trailers)) errors.push("Co-authored-by trailer is forbidden.");
    if (config.commits.rejectClaudeAttribution && /^(?:co-authored-by:.*(?:claude|anthropic)|.*generated.*(?:claude|anthropic))/im.test(message)) errors.push("Claude/Anthropic attribution is forbidden.");
    if (config.commits.subjects) { try { validateCommitSubject(process.cwd(), stripPrNumberSuffix(message.split(/\r?\n/, 1)[0]!), { allowGenerated: true }); } catch (error) { errors.push((error as Error).message); } }
    output({ ok: !errors.length, messageFile, errors }); return errors.length ? 1 : 0;
  }
  const range = option(args, "--range");
  const excludes: string[] = [];
  while (args.includes("--exclude")) { const index = args.indexOf("--exclude"); const value = args[index + 1]; assert(value && !value.startsWith("-"), "--exclude requires a revision."); excludes.push(value); args.splice(index, 2); }
  const remote = option(args, "--exclude-remotes");
  assert(!remote || /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(remote), "--exclude-remotes requires a named remote.");
  assert(action === "check" && !!range && !range.startsWith("-") && !args.length, "Usage: commits check --range <revision-range>");
  const commits = git(["rev-list", range, ...(excludes.length || remote ? ["--not", ...excludes, ...(remote ? [`--remotes=${remote}`] : [])] : []), "--"]).split("\n").filter(Boolean);
  const findings = commitFindings(commits, loadConfig());
  output({ ok: !findings.length, range, checked: commits.length, findings }); return findings.length ? 1 : 0;
}

/** Signature, attribution, and subject policy for each listed commit; only failing commits are returned. */
export function commitFindings(commits: string[], config: AgentToolConfig): { commit: string; errors: string[] }[] {
  const findings: { commit: string; errors: string[] }[] = [];
  for (const commit of commits) {
    const errors: string[] = [];
    if (config.commits.signatures !== "none") {
      const status = git(["show", "--no-patch", "--format=%G?", commit]);
      const headerFallback = config.commits.signatures === "present" && config.commits.signatureHeaderFallback && status === "N" && /^gpgsig(?:-sha256)? .+/m.test(git(["cat-file", "commit", commit]).split("\n\n", 1)[0]!);
      if (!signatureAccepted(status, config.commits.signatures) && !headerFallback) errors.push(`Signature does not meet '${config.commits.signatures}' policy (${status}).`);
    }
    if (config.commits.rejectCoauthors && git(["show", "--no-patch", "--format=%(trailers:key=Co-authored-by,valueonly)", commit]).trim()) errors.push("Co-authored-by trailer is forbidden.");
    if (config.commits.rejectClaudeAttribution && /^(?:co-authored-by:.*(?:claude|anthropic)|.*generated.*(?:claude|anthropic))/im.test(git(["show", "--no-patch", "--format=%B", commit]))) errors.push("Claude/Anthropic attribution is forbidden.");
    if (config.commits.subjects) {
      try { validateCommitSubject(process.cwd(), stripPrNumberSuffix(git(["show", "--no-patch", "--format=%s", commit])), { allowGenerated: true }); }
      catch (error) { errors.push((error as Error).message); }
    }
    if (errors.length) findings.push({ commit, errors });
  }
  return findings;
}

/** Parse NUL-delimited --numstat; rename records carry an empty path then old/new. */
export function binaryPaths(source: string): string[] {
  const records = source.split("\0");
  const result: string[] = [];
  for (let i = 0; i < records.length; i++) {
    const record = records[i]!;
    if (!record) continue;
    const match = /^([^\t]+)\t([^\t]+)\t([\s\S]*)$/.exec(record);
    assert(match, "Malformed Git numstat output.");
    let file = match[3]!;
    if (!file) { i++; file = records[++i]!; assert(!!file, "Incomplete rename record."); }
    if (match[1] === "-" && match[2] === "-") result.push(file);
  }
  return result;
}

/** Where `checks binaries` and the push gate's guard read the allowlist from, and what it allows. */
export interface BinaryPolicy { from: string | null; allow: string[]; error?: string }

export const BINARY_HINT = "binaries.allow is read from agent-tool.json at policy.from: the commit a range or push starts from, or HEAD for --staged and --all, never from the files being checked. Its paths are the repository owner's decision: ask before adding one, and land the addition in its own change before the files it allows.";

export const commitExists = (ref: string) => spawnSync("git", ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { stdio: "ignore", env: gitEnvironment() }).status === 0;

/** The merge base of two commits, or null when they share no history. */
export function mergeBase(left: string, right: string): string | null {
  const result = spawnSync("git", ["merge-base", left, right], { encoding: "utf8", env: gitEnvironment() });
  return result.status === 0 ? result.stdout.trim() || null : null;
}

/**
 * `binaries.allow` as committed at the commit a change starts from. Only that
 * setting is read, so settings another agent-tool version knows do not hide it.
 * No commit, no agent-tool.json there, or an allowlist that does not parse
 * allows nothing, so a change that adds no binary can still repair it.
 */
export function binaryPolicyAt(commit: string | null): BinaryPolicy {
  if (!commit) return { from: null, allow: [] };
  const shown = spawnSync("git", ["cat-file", "blob", `${commit}:agent-tool.json`], { encoding: "utf8", env: gitEnvironment(), maxBuffer: 16 * 1024 * 1024 });
  if (shown.error) return { from: commit, allow: [], error: shown.error.message };
  if (shown.status !== 0) return { from: commit, allow: [] };
  try {
    const config: unknown = JSON.parse(shown.stdout);
    const binaries = config && typeof config === "object" ? (config as { binaries?: unknown }).binaries : undefined;
    const allow = binaries && typeof binaries === "object" ? (binaries as { allow?: unknown }).allow : undefined;
    return { from: commit, allow: binaries === undefined || allow === undefined ? [] : validateBinaryAllow(allow) };
  }
  catch (error) { return { from: commit, allow: [], error: (error as Error).message }; }
}

/** The commit a range starts from: `A` in `A..B`, their one merge base in `A...B`, or the one revision a diff against the working tree names. */
function rangeBase(range: string): string {
  const revisions = git(["rev-parse", range]).split("\n").filter(Boolean);
  const bases = revisions.filter(line => line.startsWith("^")).map(line => line.slice(1));
  assert(bases.length === 1 || (bases.length === 0 && revisions.length === 1), "Pass --range as <base>..<head>, <base>...<head>, or one revision, so the commit the allowlist is read from is known.");
  return bases[0] ?? revisions[0]!;
}

export function binariesCommand(args: string[]): number {
  const staged = flag(args, "--staged");
  const all = flag(args, "--all");
  const upstream = flag(args, "--from-upstream");
  const range = option(args, "--range");
  assert(!args.length && [staged, all, upstream, !!range].filter(Boolean).length <= 1 && !range?.startsWith("-"), "Usage: checks binaries [--staged|--all|--range <range>|--from-upstream]");
  let revisions = staged ? ["--cached"] : all ? ["--cached", git(["hash-object", "-t", "tree", "--stdin"])] : range ? [range] : [];
  // The index is judged by HEAD's committed allowlist, a range by its base's.
  let policyCommit = staged || all ? (commitExists("HEAD") ? git(["rev-parse", "HEAD"]) : null) : range ? rangeBase(range) : null;
  if (!revisions.length) {
    const targets = [...(process.env.GITHUB_BASE_REF ? [`refs/remotes/origin/${process.env.GITHUB_BASE_REF}`] : []), "refs/remotes/origin/HEAD", "refs/remotes/origin/main", "refs/remotes/origin/master", "refs/heads/main", "refs/heads/master"];
    const base = ["@{upstream}", ...targets.filter(ref => ref !== "refs/remotes/origin/HEAD")].find(commitExists);
    assert(base, "No upstream/base ref is available; pass --range explicitly."); revisions = [`${base}...HEAD`];
    // The allowlist comes from where HEAD meets the default branch, never from an upstream this branch may already have widened; without one, nothing is allowed.
    const target = targets.find(commitExists);
    policyCommit = target ? mergeBase(target, "HEAD") : null;
  }
  const files = diffBinaries(revisions);
  const policy = binaryPolicyAt(policyCommit);
  const rejected = rejectedBinaries(files, policy.allow);
  output({ ok: !rejected.length, binaries: files, rejected, policy, ...(rejected.length ? { hint: BINARY_HINT } : {}) }); return rejected.length ? 1 : 0;
}

function diffBinaries(revisions: string[]): string[] {
  return binaryPaths(git(["diff", "--no-ext-diff", "--no-textconv", "--numstat", "-z", "--diff-filter=ACMRT", ...revisions, "--"]));
}

export function rejectedBinaries(files: string[], allow: string[]): string[] {
  const allowed = allow.map(pattern => new Bun.Glob(pattern));
  return files.filter(file => !allowed.some(pattern => pattern.match(file)));
}

/**
 * Binary files the listed commits introduce. A commit is compared with its
 * parent; a merge only reports paths that differ from every parent, the
 * content the merge itself adds, so files a parent already carried are not
 * counted twice.
 */
export function binariesAddedByCommits(commits: string[]): string[] {
  const found = new Set<string>();
  let emptyTree: string | undefined;
  for (const commit of commits) {
    const parents = git(["rev-list", "--parents", "-n", "1", commit, "--"]).split(" ").slice(1);
    if (!parents.length) { emptyTree ??= git(["hash-object", "-t", "tree", "--stdin"]); for (const file of diffBinaries([emptyTree, commit])) found.add(file); continue; }
    const perParent = parents.map(parent => new Set(diffBinaries([parent, commit])));
    for (const file of perParent[0]!) if (perParent.every(set => set.has(file))) found.add(file);
  }
  return [...found].sort();
}

export interface GatePolicy { required?: string[]; allowSkipped?: string[]; conditional?: { job: string; source: string; output: string }[] }
export function evaluateGate(needs: unknown, policy: GatePolicy = {}): { ok: boolean; errors: string[] } {
  assert(needs && typeof needs === "object" && !Array.isArray(needs), "Needs must be an object of GitHub job results.");
  const entries = needs as Record<string, { result?: unknown; outputs?: Record<string, unknown> }>;
  const errors: string[] = [];
  if (!Object.keys(entries).length) errors.push("No dependency jobs were supplied.");
  const conditional = new Map((policy.conditional ?? []).map(rule => [rule.job, rule]));
  for (const name of new Set([...Object.keys(entries), ...(policy.required ?? []), ...conditional.keys()])) {
    const item = entries[name];
    const rule = conditional.get(name);
    if (rule) {
      const source = entries[rule.source];
      const scope = source?.outputs?.[rule.output];
      if (source?.result !== "success" || !["true", "false"].includes(String(scope)) || typeof scope !== "string") errors.push(`${name}: scope source ${rule.source}.${rule.output} must succeed and produce 'true' or 'false'.`);
      else if (item?.result !== (scope === "true" ? "success" : "skipped")) errors.push(`${name}: expected ${scope === "true" ? "success" : "skipped"}.`);
    } else if (item?.result !== "success" && !(item?.result === "skipped" && policy.allowSkipped?.includes(name) && !policy.required?.includes(name))) errors.push(`${name}: expected success, received ${String(item?.result)}.`);
  }
  return { ok: !errors.length, errors };
}

export function gateCommand(args: string[], invoked = process.cwd()): number {
  const policyFile = option(args, "--policy");
  assert(args.length === 1, "Usage: ci gate <needs.json|-> [--policy <policy.json>]");
  const policy = policyFile ? JSON.parse(readFileSync(path.resolve(invoked, policyFile), "utf8")) as GatePolicy : {};
  assert(policy && typeof policy === "object" && !Array.isArray(policy) && Object.keys(policy).every(key => ["required", "allowSkipped", "conditional"].includes(key)), "Invalid gate policy.");
  for (const key of ["required", "allowSkipped"] as const) assert(policy[key] === undefined || (Array.isArray(policy[key]) && policy[key]!.every(value => typeof value === "string" && value.length)), `Invalid gate ${key}.`);
  assert(policy.conditional === undefined || (Array.isArray(policy.conditional) && policy.conditional.every(rule => rule && Object.keys(rule).every(key => ["job", "source", "output"].includes(key)) && [rule.job, rule.source, rule.output].every(value => typeof value === "string" && value.length))), "Invalid conditional gate policy.");
  const result = evaluateGate(JSON.parse(readFileSync(args[0] === "-" ? 0 : path.resolve(invoked, args[0]!), "utf8")), policy);
  output(result); return result.ok ? 0 : 1;
}
