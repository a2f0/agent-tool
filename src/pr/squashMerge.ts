import { spawnSync } from "node:child_process";

import { loadConfig } from "../config";
import { prState, resolvePr, runRead, spawnExitCode, type PrIdentity } from "../git/prContext";
import { assertStrictBaseFreshness } from "./baseFreshness";
import { requirePassingMergeChecks } from "./mergeChecks";
import {
  appendPrNumberSuffix,
  assertPrNumberSuffix,
  stripPrNumberSuffix,
} from "./prNumberSuffix";
import { singleLineSubject } from "./subjectLine";
import { validateCommitSubject } from "./validateCommitSubject";

/**
 * Resolve the squash subject from the CLI argument, falling back to the PR
 * title. Rejects an empty subject and any embedded line break so the squash
 * commit stays a single subject line.
 */
export function resolveSubject(
  subjectArg: string | undefined,
  prTitle: string,
): string {
  return singleLineSubject(subjectArg, prTitle, "squash subject");
}

const PULL_REQUEST_MERGE_TARGET_QUERY = `
  query($owner: String!, $name: String!, $number: Int!) {
    repository(owner: $owner, name: $name) {
      pullRequest(number: $number) {
        autoMergeRequest { enabledAt }
        baseRefName
        headRefOid
        id
        isInMergeQueue
        state
      }
    }
  }
`;

const MERGE_PULL_REQUEST_MUTATION = `
  mutation(
    $pullRequestId: ID!
    $commitHeadline: String!
    $commitBody: String!
    $expectedHeadOid: GitObjectID!
    $mergeMethod: PullRequestMergeMethod!
  ) {
    mergePullRequest(input: {
      pullRequestId: $pullRequestId
      commitHeadline: $commitHeadline
      commitBody: $commitBody
      expectedHeadOid: $expectedHeadOid
      mergeMethod: $mergeMethod
    }) {
      pullRequest { state }
    }
  }
`;

export interface PullRequestMergeTarget {
  readonly baseRefName: string;
  readonly headOid: string;
  readonly id: string;
}

export interface VerifiedMergePreflight {
  readonly pr: PrIdentity;
  readonly mergeTarget: PullRequestMergeTarget;
  readonly expectedHeadOid: string;
  readonly strictBaseFreshness: boolean;
}

function recordField(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null
    ? Reflect.get(value, key)
    : undefined;
}

/** Parse the current target and reject unsafe asynchronous merge state. */
export function parsePullRequestMergeTarget(
  source: string,
  expectedBaseRef?: string,
): PullRequestMergeTarget {
  const parsed: unknown = JSON.parse(source);
  const data = recordField(parsed, "data");
  const repository = recordField(data, "repository");
  const pullRequest = recordField(repository, "pullRequest");
  const baseRefName = recordField(pullRequest, "baseRefName");
  const id = recordField(pullRequest, "id");
  const headOid = recordField(pullRequest, "headRefOid");
  const state = recordField(pullRequest, "state");
  if (
    state !== "OPEN" ||
    typeof baseRefName !== "string" ||
    typeof id !== "string" ||
    typeof headOid !== "string"
  ) {
    throw new Error("Could not resolve an open pull request merge target.");
  }
  if (
    recordField(pullRequest, "isInMergeQueue") === true ||
    recordField(pullRequest, "autoMergeRequest") !== null
  ) {
    throw new Error(
      "Pull request already has a queued or automatic merge; cancel it before running pr merge.",
    );
  }
  if (expectedBaseRef !== undefined && baseRefName !== expectedBaseRef) {
    throw new Error(
      `Pull request base changed from '${expectedBaseRef}' to '${baseRefName}'; revalidate and re-review before merging.`,
    );
  }
  return { baseRefName, headOid, id };
}

export function resolvePullRequestMergeTarget(
  pr: {
    prNumber: string;
    repo: string;
  },
  expectedBaseRef?: string,
): PullRequestMergeTarget {
  const repoParts = pr.repo.split("/");
  if (repoParts.length !== 2 || repoParts.some((part) => part.length === 0)) {
    throw new Error(`Invalid repository slug '${pr.repo}'.`);
  }
  const [owner, name] = repoParts;
  const source = runRead("gh", [
    "api",
    "graphql",
    "-f",
    `query=${PULL_REQUEST_MERGE_TARGET_QUERY}`,
    "-f",
    `owner=${owner}`,
    "-f",
    `name=${name}`,
    "-F",
    `number=${pr.prNumber}`,
  ]);
  return parsePullRequestMergeTarget(source, expectedBaseRef);
}

/**
 * Build a direct GraphQL merge mutation for a subject-only squash. Unlike
 * `gh pr merge`, this cannot silently enable auto-merge or enqueue the PR.
 */
export function buildSquashMergeArgs(
  target: PullRequestMergeTarget,
  finalSubject: string,
  prNumber: string,
  expectedHeadSha?: string,
): string[] {
  // Keep the final assertion at the mutation boundary so no caller can build a
  // custom headline that accidentally suppresses GitHub's PR reference.
  assertPrNumberSuffix(finalSubject, prNumber);
  return [
    "api",
    "graphql",
    "-f",
    `query=${MERGE_PULL_REQUEST_MUTATION}`,
    "-f",
    `pullRequestId=${target.id}`,
    "-f",
    `commitHeadline=${finalSubject}`,
    // Empty body keeps the squash commit to the subject line only.
    "-f",
    "commitBody=",
    "-f",
    `expectedHeadOid=${expectedHeadSha || target.headOid}`,
    "-f",
    "mergeMethod=SQUASH",
  ];
}

/**
 * After a failed merge mutation, read the PR's state once more and say whether
 * the merge landed anyway, so nobody sends it again blindly. The mutation was
 * bound to the reviewed head through `expectedHeadOid`; repeating `pr merge`
 * reruns every gate first.
 */
function reportFailedMerge(prNumber: string, repo: string): void {
  let state: string;
  try {
    state = prState(prNumber, repo);
  } catch (error) {
    process.stderr.write(
      `The merge mutation for PR #${prNumber} failed, and its state could not be read again: ${(error as Error).message}\n` +
        "Check whether it merged before running pr merge again.\n",
    );
    return;
  }
  process.stderr.write(
    state === "MERGED"
      ? `The merge mutation for PR #${prNumber} reported a failure, but GitHub now reports the PR MERGED. ` +
          "Do not merge again; confirm its merge commit and head before cleanup.\n"
      : `The merge mutation for PR #${prNumber} failed and GitHub reports the PR ${state || "in an unknown state"}, so it did not merge. ` +
          "Read the error above; running pr merge again repeats every gate first.\n",
  );
}

/**
 * Squash-merge the open PR for the current branch with a subject-only commit
 * message — no auto-generated body or extended message. The subject defaults to
 * the PR title when one is not supplied, and is validated against the repo's
 * data-only subject policy before the merge runs. When `expectedHeadSha` is supplied the
 * merge is bound to that commit through GraphQL's `expectedHeadOid` input. An
 * expected base ref is checked immediately before the mutation, but GitHub has
 * no corresponding atomic merge precondition for the target branch; policy can
 * require a non-bypassable strict status rule that makes GitHub enforce it.
 */
export function squashMerge(
  rootDir: string,
  subjectArg: string | undefined,
  expectedHeadSha?: string,
  expectedBaseRef?: string,
  verified?: VerifiedMergePreflight,
): number {
  if (verified !== undefined) {
    if (
      expectedHeadSha !== undefined &&
      (verified.expectedHeadOid !== expectedHeadSha ||
        verified.mergeTarget.headOid !== expectedHeadSha)
    ) {
      throw new Error("Verified preflight head does not match the requested merge head.");
    }
    if (
      expectedBaseRef !== undefined &&
      verified.mergeTarget.baseRefName !== expectedBaseRef
    ) {
      throw new Error(
        `Pull request base changed from '${expectedBaseRef}' to '${verified.mergeTarget.baseRefName}'; revalidate and re-review before merging.`,
      );
    }
  }
  const pr = verified?.pr ?? resolvePr();
  const subject = resolveSubject(subjectArg, pr.title);

  // Validate the human-authored subject without the PR-number suffix: GitHub's
  // native squash appends `(#<n>)` server-side, past the commit-msg hook, so the
  // repo's existing history carries suffixes over its configured header limit. Keep
  // the suffix "free" here too by validating the base, then append it ourselves —
  // a custom GraphQL commit headline otherwise drops GitHub's automatic reference.
  const baseSubject = stripPrNumberSuffix(subject);
  validateCommitSubject(rootDir, baseSubject);
  const finalSubject = appendPrNumberSuffix(baseSubject, pr.prNumber);
  const mergeTarget =
    verified?.mergeTarget ?? resolvePullRequestMergeTarget(pr, expectedBaseRef);
  const requireStrict = loadConfig(rootDir).merge.requireStrictBaseFreshness;
  if (requireStrict && !verified?.strictBaseFreshness) {
    assertStrictBaseFreshness(pr.repo, mergeTarget.baseRefName);
  }
  if (verified === undefined) {
    requirePassingMergeChecks(pr, expectedHeadSha || mergeTarget.headOid);
  }

  const result = spawnSync(
    "gh",
    buildSquashMergeArgs(
      mergeTarget,
      finalSubject,
      pr.prNumber,
      expectedHeadSha,
    ),
    { stdio: "inherit" },
  );
  const exitCode = spawnExitCode("GitHub mergePullRequest mutation", result);
  if (exitCode !== 0) {
    // Never sent twice: a mutation that failed in transit may still have merged.
    reportFailedMerge(pr.prNumber, pr.repo);
    return exitCode;
  }

  // Confirm that GitHub committed the direct mutation before cleanup can run.
  const state = prState(pr.prNumber, pr.repo);
  if (state !== "MERGED") {
    process.stderr.write(
      `PR #${pr.prNumber} is not merged (state: ${state || "unknown"}). ` +
        "The synchronous subject-only squash did not land.\n",
    );
    return 1;
  }

  return 0;
}
