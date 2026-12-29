import { readFileSync, writeFileSync, writeSync } from "node:fs";
import path from "node:path";
import { DEFAULT_CONFIG, loadConfig } from "./config";
import { doctor } from "./doctor";
import { checkTerraformPlan } from "./dependencies/terraformPlan";
import { dependencyDiff } from "./dependencies/diff";
import { checkGraph } from "./graph/check";
import { deslopCommand } from "./deslop/command";
import { stateMachinesCommand } from "./stateMachines/command";
import { seoCommand } from "./seo/probe";
import { buildScreenshots, describeScreenshots } from "./screenshots/build";
import { screenshotsStoreCommand, videosStoreCommand } from "./screenshots/store/command";
import { spaceCommand } from "./space/command";
import { perfCommand } from "./perf/command";
import { ciTimingsCommand } from "./ci/command";
import { parseReviewArgs, review } from "./harnesses";
import { carryReviewCommand } from "./review/carry";
import { reviewsCommand } from "./review/command";
import { runAgentToolAction } from "./runAgentToolAction";
import { BUNDLED_SKILLS } from "./skills/bundled";
import { checkSkills, installSkills } from "./skills/install";
import { bunCommand } from "./bun/dependencies";
import { checkPermissions, installPermissions, showPermissions } from "./permissions/install";
import { bumpVersions, checkVersions, planVersions } from "./version/bumpVersions";
import { prepareVersions } from "./version/prepareVersions";
import { resolveVersionConflicts } from "./version/resolveVersionConflicts";
import { openIssue } from "./pr/openIssue";
import { openPr } from "./pr/openPr";
import metadata from "../package.json";
import { runCommand } from "./commands/run";
import { inspectLog } from "./commands/output";
import { runGroup, listRuns } from "./commands/group";
import { branchCommand } from "./workflows/branch";
import { commitsCommand, binariesCommand, gateCommand } from "./workflows/checks";
import { hooksCommand } from "./workflows/hooks";
import { pushGateCommand } from "./workflows/pushGate";
import { repoCommand, policyCommand, toolchainCommand } from "./workflows/repository";
import { mergeReviewedHead, prWorkflowCommand } from "./workflows/pr";
import { releaseCommand } from "./release/commands";
import { checkoutRoot } from "./workflows/core";
import { procCommand, teardownCommand } from "./processes/commands";

export const HELP = `agent-tool ${metadata.version}

Usage: agent-tool [--repo <directory>] [--config <file>] <command>

  run [--label text] [--max-bytes N] [--tail-lines N] -- <command> [args...]
  run-group <plan.json> [--on-fail tail|full]  Sequential checks with durable source-bound receipts
  proc start [--label text] [--keep] -- <command> [args...]  Recorded long-running process
  proc list | stop <id...>|--all [--grace-ms N]
  teardown [--apply]                     What this checkout still runs; --apply stops recorded processes
  runs list [--head oid] [--branch name] [--since ISO-date]
  branch check [name...|--pre-push] | status
  branch create <name> [--base branch] [--remote origin]
  branch push <reviewed-head> [--remote origin]
  branch prune [--apply]                Delete GitHub branches whose PR merged or closed at their tip
  branch abandon <branch> <head> [--body-file file] [--apply]  Close its open PR, delete it on GitHub and here
  commits check --range <range> [--exclude ref] [--exclude-remotes remote]
  commits check --message-file <file>    Commit-msg attribution and subject policy
  checks binaries [--staged|--all|--range range|--from-upstream]
  hooks install [--apply] [--adopt] | check
  push-gate hook | check                 Canonical pre-push body; static check: no tests, builds, or installs
  push-gate run --pre-push <remote> <url>  Built-in guards, then pushGate steps (the pre-push body)
  repo context [--fetch] | cleanup <PR> <shipped-head> [--apply] [--keep-branch]
  repo base-health [--branch name] [--limit N] [--wait] [--timeout seconds] [--interval seconds] [--expect-tip oid]
                                        CI health of the default branch's tip (GitHub only); --wait polls until settled
  policy check | toolchain check | toolchain env [--json]
  ci gate <needs.json|-> [--policy policy.json]
  ci timings [--workflow file] [--limit N] [--gate job] | --run <id> | --job <id> | --json --workflow file [--since date]
                                        Which jobs hold a workflow's wall clock; ci timings --help lists options
  release plan <package.json> [--github-output] [--allow-private-source]
  release verify <package> <version> <merge-oid> --workflow name [--timeout seconds]
  logs <file> [--max-bytes N] [--tail-lines N]  Bounded local log tail
  review auto [effort] [--base <local-ref>] [--exclude <r1,r2>] [--ignore-cooldown] [--context-file <file>] [--since-review <commit>]  Pick first available non-self reviewer
  review <agy|claude|codex|opencode> [effort] [--base <local-ref>] [--model <id>] [--fallback [r1,r2]] [--exclude <r1,r2>] [--ignore-cooldown] [--context-file <file>] [--since-review <commit>]
  review carry <reviewed-head> <new-head> [--base <ref>]  Whether a clean review covers a base-merge and versions-only head
  reviews list [--repo owner/name] [--branch name] [--head oid] [--since ISO-date] [--json]
  reviews stats [--repo owner/name] [--since ISO-date] [--include-backfill] [--json]
  reviews sync [--full] [--dry-run] [--timeout ms] [--json]  Upload local ledger events to configured R2 bucket
  pr open [title] [--body-file file]    Body from the file or stdin; branch already pushed
  pr merge <subject-or-empty> <head-oid> <base-branch>
  pr context | checks [--wait] [--head oid] [--allow-behind] [--timeout seconds]
  pr cancel-runs --head <oid>           Cancel unfinished Actions runs of a superseded head
  pr logs [--head oid] [--max-bytes N] [--tail-lines N]  Failed GitHub Actions job logs
  pr preflight <reviewed-head> <base-branch> <reviewed-base>
  pr reviews check [--require]           Validate the structured review summary block in the PR body
  pr threads list | reply <comment-id> [--body-file file] | resolve <thread-id>
  issue open <title> [--body-file file] [--allow-duplicate]  Open a deduplicated, @me-assigned GitHub issue
  versions <plan|bump|check|prepare> <base-oid>
  versions resolve-conflicts
  dependencies check-terraform-plan <json-file>  Read-only destructive-plan check
  dependencies diff --base <ref>        Declared dependencies added, removed, or changed since base
  skills list
  skills install [--harness <all|agy|claude|codex|opencode|hermes>] [--apply]
  skills check [--harness <all|agy|claude|codex|opencode|hermes>]
  bun install [--cwd <dir>]             Frozen-lockfile install with the pinned Bun
  bun add <name@version>... [--dev|--optional|--peer] [--exact] [--cwd <dir>]
  bun update <name[@version]>... [--cwd <dir>]  Change versions of declared dependencies only
  bun update --catalog <default|name> <name@version>... [--cwd <dir>]  Existing catalog entries only
  bun update --resolved <name>... [--cwd <dir>]  Existing transitive resolutions only (Bun 1.4.4+)
  bun remove <name>... [--cwd <dir>]    Remove declared dependencies only
  bun test [--cwd <dir>] [--log] [-- args...]
  bun x <executable> [--bun] [--cwd <dir>] [--log] [-- args...]  Installed executables only, never fetched
  permissions show [--harness <all|claude|codex>]
  permissions install [--harness <all|claude|codex>] [--apply]  Without --harness, the recorded scope (docs/permissions.md)
  permissions check [--harness <all|claude|codex>]  Without --harness, the recorded scope
  images list [target...]               JSON files each image target writes
  images build [target...] [--out <dir>]  Render assets/brand/*.svg per agent-tool.json
  screenshots build [target...] [--out <dir>] [--json]  Stage guarded captures and a gallery manifest
  screenshots status [repo...] [--all] [--json]  Each clone's link to the shared store and its newest capture
  screenshots link [repo...] [--all] [--apply] [--supersede] [--json]  Point .screenshots at the shared store
  screenshots capture [repo] [--apply] [--allow-dirty] [--json] [-- args...]  Run the screenshots script under the store lock and record it
  videos status [repo...] [--all] [--json]  Each clone's link to the shared video store and its newest capture
  videos link [repo...] [--all] [--apply] [--supersede] [--json]  Point .videos at the shared store
  videos capture [repo] [--apply] [--allow-dirty] [--json] [-- args...]  Run the videos script under the store lock and record it
  graph check                           Import cycles and layer violations per agent-tool.json
  deslop [path...] [--limit N] [--min-score N] [--include-tests] [--by-dir] [--json]
                                        Rank files and directories by simplification leads (duplicates, parametric clones, size, wrappers, micro-files, suppressions)
  deslop --baseline <file> [--apply] [--json]  Check per-directory duplicated lines against a baseline; --apply records it
  state-machines [path...] [--limit N] [--min-score N] [--json]  Rank files that look like implicit state machines
  seo probe [--page|--headers|--links|--sitemap] <host> [path...]  Live search and preview metadata of a site
  space [checkout-or-path...] [--siblings] [--min-age <duration>] [--builds] [--deps] [--machine] [--include-busy] [--apply] [--json]
                                        Regenerable, git-ignored output and developer caches; dry run until --apply
  space --ensure <GiB> [--apply] [--json]  Exit 0 when that much is free; --apply cleans caches and builds until it is
  perf serve <dir> | measure <url> | shot <url> --out <png> | diff <a.png> <b.png> | graph <dir> <entry...>
                                        Page load timing, seeded screenshots, and pixel diffs; perf --help lists options
  init                                  Create agent-tool.json without overwriting
  config show
  doctor                                JSON versions, supported review flags, and enabled reviewers
  --help | --version

Legacy actions remain available: solicitClaudeCodeReview, solicitCodexReview,
solicitOpencodeReview, openPr, bumpVersions, checkVersions,
resolveVersionConflicts. A successful review exit means a usable review was
returned; inspect VERDICT before shipping. Skill install previews unless --apply.
`;

function output(value: unknown): void { writeSync(1, `${JSON.stringify(value, null, 2)}\n`); }
function usage(condition: boolean, message: string): void { if (!condition) throw new Error(message); }
function gitRoot(): string { return checkoutRoot(); }

export function main(argv = process.argv.slice(2)): number | Promise<number> {
  const args = [...argv];
  // File arguments are relative to where agent-tool was invoked, before --repo or the root change.
  const invoked = process.cwd();
  if (process.env.AGENT_TOOL_USER_CONFIG) process.env.AGENT_TOOL_USER_CONFIG = path.resolve(invoked, process.env.AGENT_TOOL_USER_CONFIG);
  if (process.env.AGENT_TOOL_REVIEWS_DIR?.trim()) process.env.AGENT_TOOL_REVIEWS_DIR = path.resolve(invoked, process.env.AGENT_TOOL_REVIEWS_DIR.trim());
  if (process.env.AGENT_TOOL_COOLDOWNS_FILE?.trim()) process.env.AGENT_TOOL_COOLDOWNS_FILE = path.resolve(invoked, process.env.AGENT_TOOL_COOLDOWNS_FILE.trim());
  if (process.env.AGENT_TOOL_TELEMETRY_CONFIG?.trim()) process.env.AGENT_TOOL_TELEMETRY_CONFIG = path.resolve(invoked, process.env.AGENT_TOOL_TELEMETRY_CONFIG.trim());
  if (process.env.AGENT_TOOL_CONFIG) process.env.AGENT_TOOL_CONFIG = path.resolve(invoked, process.env.AGENT_TOOL_CONFIG);
  while (args[0] === "--repo" || args[0] === "--config") {
    const flag = args.shift()!;
    const value = args.shift();
    usage(!!value && !value.startsWith("--"), `${flag} requires a path.`);
    if (flag === "--repo") process.chdir(path.resolve(invoked, value!));
    else process.env.AGENT_TOOL_CONFIG = path.resolve(invoked, value!);
  }
  const command = args.shift();
  if (!command || command === "--help" || command === "-h") {
    usage(args.length === 0, "Unexpected arguments after --help.");
    writeSync(1, HELP); return 0;
  }
  if (command === "--version") { usage(args.length === 0, "Unexpected version arguments."); writeSync(1, `${metadata.version}\n`); return 0; }
  if (command === "run") return runCommand(args);
  if (command === "ci") {
    const action = args.shift();
    if (action === "timings") return ciTimingsCommand(args, invoked);
    usage(action === "gate", "Usage: ci gate <needs.json|-> [--policy policy.json] | ci timings [options]");
    return gateCommand(args, invoked);
  }
  if (command === "release") return releaseCommand(args);
  if (command === "proc") return procCommand(args);
  if (command === "teardown") return teardownCommand(args);
  if (command === "logs") return inspectLog(args, invoked);
  if (command === "dependencies" && args[0] === "diff") {
    usage(args.length === 3 && args[1] === "--base" && !!args[2] && !args[2].startsWith("-"), "Usage: agent-tool dependencies diff --base <ref>");
    output(dependencyDiff(args[2]!)); return 0;
  }
  if (command === "dependencies") {
    usage(args.length === 2 && args[0] === "check-terraform-plan", "Usage: agent-tool dependencies check-terraform-plan <json-file>");
    const source = readFileSync(path.resolve(invoked, args[1]!), "utf8");
    let plan: unknown;
    try { plan = JSON.parse(source); } catch { throw new Error("Invalid Terraform plan JSON."); }
    const result = checkTerraformPlan(plan);
    output(result); return result.ok ? 0 : 1;
  }
  if (command === "init") {
    usage(args.length === 0, "Usage: agent-tool init");
    writeFileSync(path.join(process.cwd(), "agent-tool.json"), `${JSON.stringify(DEFAULT_CONFIG, null, 2)}\n`, { flag: "wx" });
    writeSync(1, "Created agent-tool.json. Set project policy before shipping.\n"); return 0;
  }
  if (command === "config") { usage(args.length === 1 && args[0] === "show", "Usage: agent-tool config show"); output(loadConfig()); return 0; }
  if (command === "doctor") {
    usage(args.length === 0, "Usage: agent-tool doctor");
    const result = doctor(process.cwd()); output(result);
    return result.tools.find(item => item.name === "git")?.compatible && result.tools.some(item => (result.reviewers.enabled as readonly string[]).includes(item.name) && item.compatible) ? 0 : 1;
  }
  if (command === "images") {
    const action = args.shift();
    usage(action === "list" || action === "build", "Usage: agent-tool images <list|build> [target...] [--out <dir>]");
    const names: string[] = [];
    let out: string | undefined;
    while (args.length) {
      const value = args.shift()!;
      if (value === "--out") { usage(action === "build" && out === undefined && !!args[0] && !args[0].startsWith("--"), "--out requires one directory and applies to build."); out = args.shift(); }
      else { usage(!value.startsWith("-"), `Unknown images argument '${value}'.`); names.push(value); }
    }
    const { images } = loadConfig();
    // Loaded on demand so other commands never initialize the renderer.
    return import("./images/build").then(async ({ buildImages, listImages }) => {
      output(action === "list" ? listImages(images, names) : await buildImages(process.cwd(), images, names, out)); return 0;
    });
  }
  if (command === "screenshots") {
    if (args[0] === "status" || args[0] === "link" || args[0] === "capture") return screenshotsStoreCommand(args);
    const action = args.shift();
    usage(action === "build", "Usage: agent-tool screenshots build [target...] [--out <dir>] [--json] | status|link|capture [repo...] [options]");
    const names: string[] = [];
    let out: string | undefined, json = false;
    while (args.length) {
      const value = args.shift()!;
      if (value === "--out") { usage(out === undefined && !!args[0] && !args[0].startsWith("--"), "--out requires one directory."); out = args.shift(); }
      else if (value === "--json") { usage(!json, "Duplicate --json."); json = true; }
      else { usage(!value.startsWith("-"), `Unknown screenshots argument '${value}'.`); names.push(value); }
    }
    const receipt = buildScreenshots(process.cwd(), loadConfig().screenshots, names, out);
    if (json) output(receipt); else writeSync(1, describeScreenshots(receipt));
    return 0;
  }
  if (command === "videos") return videosStoreCommand(args);
  if (command === "graph") {
    usage(args.length === 1 && args[0] === "check", "Usage: agent-tool graph check");
    const report = checkGraph(process.cwd(), loadConfig().graph);
    output(report); return report.ok ? 0 : 1;
  }
  if (command === "deslop") return deslopCommand(args, process.cwd(), undefined, invoked);
  if (command === "state-machines") return stateMachinesCommand(args, process.cwd(), undefined, invoked);
  if (command === "seo") return seoCommand(args);
  if (command === "space") return spaceCommand(args);
  if (command === "perf") return perfCommand(args);
  if (command === "reviews") return reviewsCommand(args, invoked);
  if (command === "skills") {
    const action = args.shift();
    if (action === "list") { usage(args.length === 0, "Usage: agent-tool skills list"); output(Object.keys(BUNDLED_SKILLS)); return 0; }
    usage(action === "install" || action === "check", "Usage: agent-tool skills <list|install|check>");
    let target = "all", apply = false;
    while (args.length) {
      const flag = args.shift();
      if (flag === "--apply") { usage(action === "install", "skills check is read-only; --apply is not allowed."); usage(!apply, "Duplicate --apply."); apply = true; }
      else if (flag === "--harness") { const value = args.shift(); usage(!!value, "--harness requires a name."); target = value!; }
      else throw new Error(`Unknown skills ${action} argument '${flag}'.`);
    }
    if (action === "check") {
      const changes = checkSkills(process.cwd(), target);
      const ok = changes.every(change => change.status === "unchanged");
      output({ ok, changes }); return ok ? 0 : 1;
    }
    output({ applied: apply, changes: installSkills(process.cwd(), target, apply) }); return 0;
  }
  if (command === "bun") return bunCommand(args);
  // The hook body needs no checkout, and `run` must resolve the root before clearing Git's hook environment.
  if (command === "push-gate") return pushGateCommand(args);
  if (command === "permissions") {
    const action = args.shift();
    usage(action === "show" || action === "install" || action === "check", "Usage: agent-tool permissions <show|install|check> [--harness <all|claude|codex>] [--apply]");
    let target: string | undefined, apply = false;
    while (args.length) {
      const flag = args.shift();
      if (flag === "--apply") { usage(action === "install" && !apply, "--apply applies once, to permissions install."); apply = true; }
      else if (flag === "--harness") { const value = args.shift(); usage(!!value, "--harness requires a name."); target = value!; }
      else throw new Error(`Unknown permissions ${action} argument '${flag}'.`);
    }
    if (action === "show") { writeSync(1, showPermissions(process.cwd(), target ?? "all")); return 0; }
    // Bare check and install follow the recorded scope, as the push gate does; show defaults to all.
    if (action === "check") {
      const { harnesses, changes } = checkPermissions(process.cwd(), target);
      const ok = changes.every(change => change.status === "unchanged");
      output({ ok, harnesses, changes }); return ok ? 0 : 1;
    }
    output({ applied: apply, changes: installPermissions(process.cwd(), target, apply) }); return 0;
  }
  const root = gitRoot();
  process.chdir(root);
  loadConfig(root); // Validate policy before running a reviewer or mutating GitHub.
  if (command === "branch") return branchCommand(args, invoked);
  if (command === "commits") return commitsCommand(args, invoked);
  if (command === "hooks") return hooksCommand(args);
  if (command === "repo") return repoCommand(args);
  if (command === "policy") return policyCommand(args);
  if (command === "toolchain") return toolchainCommand(args);
  if (command === "run-group") return runGroup(args);
  if (command === "runs") return listRuns(args);
  if (command === "checks") { usage(args.shift() === "binaries", "Usage: checks binaries [--staged|--all|--range range|--from-upstream]"); return binariesCommand(args); }
  if (command === "review" && args[0] === "carry") return carryReviewCommand(root, args.slice(1));
  if (command === "review") {
    const parsed = parseReviewArgs(args);
    const contextFile = parsed.contextFile === undefined ? undefined : path.resolve(invoked, parsed.contextFile);
    return review(root, parsed.name, parsed.effort, parsed.base, parsed.model, {
      fallback: parsed.fallback,
      exclude: parsed.exclude,
      ignoreCooldown: parsed.ignoreCooldown,
      contextFile,
      sinceReview: parsed.sinceReview,
    });
  }
  if (command === "issue") {
    const action = args.shift();
    usage(action === "open", "Usage: agent-tool issue open <title> [--body-file <file>] [--allow-duplicate]");
    let bodyFile: string | undefined;
    let allowDuplicate = false;
    const positional: string[] = [];
    while (args.length) {
      const arg = args.shift()!;
      if (arg === "--body-file") {
        const value = args.shift();
        usage(bodyFile === undefined && !!value && !value.startsWith("--"), "--body-file requires one path.");
        bodyFile = path.resolve(invoked, value!);
      } else if (arg === "--allow-duplicate") {
        usage(!allowDuplicate, "Duplicate --allow-duplicate.");
        allowDuplicate = true;
      } else {
        usage(!arg.startsWith("--"), `Unknown issue open argument '${arg}'.`);
        positional.push(arg);
      }
    }
    usage(positional.length === 1, "Usage: agent-tool issue open <title> [--body-file <file>] [--allow-duplicate]");
    return openIssue(root, positional[0]!, { bodyFile, allowDuplicate });
  }
  if (command === "pr") {
    if (["context", "checks", "cancel-runs", "logs", "preflight", "reviews", "threads"].includes(args[0]!)) return prWorkflowCommand(args, invoked);
    const action = args.shift();
    if (action === "open") {
      const index = args.indexOf("--body-file");
      const given = index === -1 ? undefined : args.splice(index, 2)[1];
      const bodyFile = given === undefined ? undefined : path.resolve(invoked, given);
      usage((index === -1 || !!given) && args.length <= 1 && !args.includes("--body-file"), "Usage: agent-tool pr open [title] [--body-file <file>]");
      return openPr(root, args[0], bodyFile);
    }
    usage(action === "merge" && args.length === 3, "Usage: agent-tool pr merge <subject-or-empty> <reviewed-head-oid> <base-branch>");
    usage(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(args[1]!), "Merge requires a full reviewed HEAD OID.");
    return mergeReviewedHead(root, args[0], args[1], args[2], invoked);
  }
  if (command === "versions") {
    const action = args.shift();
    if (action === "resolve-conflicts") { usage(args.length === 0, "resolve-conflicts takes no arguments."); return resolveVersionConflicts(root); }
    usage(args.length === 1, "Usage: agent-tool versions <plan|bump|check|prepare> <base-oid>");
    if (action === "plan") { output(planVersions(root, args[0])); return 0; }
    if (action === "bump") return bumpVersions(root, args[0]);
    if (action === "check") return checkVersions(root, args[0]);
    if (action === "prepare") return prepareVersions(root, args[0]);
    throw new Error(`Unknown version action '${action}'.`);
  }
  return runAgentToolAction(root, [command, ...args]);
}
