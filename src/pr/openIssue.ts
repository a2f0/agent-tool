import { spawnSync } from "node:child_process";
import { readFileSync, writeSync } from "node:fs";
import { loadConfig } from "../config";
import { gitEnvironment } from "../git/environment";
import { runRead, spawnExitCode } from "../git/prContext";
import { output, repository } from "../workflows/core";
import { assertNoClaudeBranding } from "./assertNoClaudeBranding";
import { singleLineSubject } from "./subjectLine";

export interface OpenIssueOptions {
  bodyFile?: string;
  allowDuplicate?: boolean;
}

function readBody(file?: string): string {
  if (file !== undefined) return readFileSync(file, "utf8");
  if (process.stdin.isTTY) return "";
  return readFileSync(0, "utf8");
}

/** Quote the title as a literal title phrase so qualifiers, quotes, and leading `-` stay plain text. */
export function buildIssueSearchQuery(title: string): string {
  const sanitized = title.replaceAll('"', " ").replace(/\s+/g, " ").trim();
  return `"${sanitized}" in:title`;
}

interface ListedIssue {
  number: number;
  title: string;
  url: string;
}

function findDuplicateIssue(repo: string, title: string): ListedIssue | undefined {
  const raw = runRead("gh", [
    "issue",
    "list",
    "-R",
    repo,
    "--state",
    "open",
    "--search",
    buildIssueSearchQuery(title),
    "--json",
    "number,title,url",
    "--limit",
    "20",
  ]);
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) throw new Error(`Unexpected response from gh issue list for '${repo}'.`);
  const normalized = title.trim().toLowerCase();
  return parsed.find(
    (item): item is ListedIssue =>
      typeof item === "object"
      && item !== null
      && typeof (item as { number?: unknown }).number === "number"
      && typeof (item as { title?: unknown }).title === "string"
      && typeof (item as { url?: unknown }).url === "string"
      && (item as { title: string }).title.trim().toLowerCase() === normalized,
  );
}

/**
 * Open a GitHub issue in the resolved repository, assigned to `@me`, refusing
 * exact case-insensitive duplicate open titles unless `--allow-duplicate` is set,
 * and verifying assignment after creation.
 */
export function openIssue(
  rootDir: string,
  titleArg: string | undefined,
  options: OpenIssueOptions = {},
): number {
  const title = singleLineSubject(titleArg, "", "Issue title");
  const body = readBody(options.bodyFile);
  if (!body.trim()) {
    throw new Error("Issue body is required; pass --body-file <file> or pipe the body on stdin.");
  }
  if (loadConfig(rootDir).pr.rejectClaudeBranding) assertNoClaudeBranding(body);

  const repo = repository().nameWithOwner;

  if (!options.allowDuplicate) {
    const duplicate = findDuplicateIssue(repo, title);
    if (duplicate) {
      throw new Error(
        `An open issue with this title already exists in ${repo}: #${duplicate.number} (${duplicate.url}). Reuse it or pass --allow-duplicate.`,
      );
    }
  }

  const created = spawnSync(
    "gh",
    [
      "issue",
      "create",
      "-R",
      repo,
      "--title",
      title,
      "--body-file",
      "-",
      "--assignee",
      "@me",
    ],
    {
      input: body,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
      env: gitEnvironment(),
    },
  );
  const exitCode = spawnExitCode("gh issue create", created);
  if (exitCode !== 0) {
    if (created.stderr) writeSync(2, created.stderr);
    return exitCode;
  }

  const url = (created.stdout ?? "")
    .trim()
    .split(/\r?\n/)
    .findLast(line => line.trim().length > 0)
    ?.trim() ?? "";
  if (!url) throw new Error("gh issue create succeeded without returning an issue URL.");

  const viewed = JSON.parse(
    runRead("gh", ["issue", "view", url, "-R", repo, "--json", "url,number,assignees"]),
  ) as { url?: unknown; number?: unknown; assignees?: unknown };
  const assignees = Array.isArray(viewed.assignees)
    ? viewed.assignees
      .map(entry => (typeof entry === "object" && entry !== null ? (entry as { login?: unknown }).login : undefined))
      .filter((login): login is string => typeof login === "string" && login.length > 0)
    : [];
  if (assignees.length === 0) {
    throw new Error(
      `Created issue ${url} has no assignees; assign it with \`gh issue edit ${url} -R ${repo} --add-assignee @me\`.`,
    );
  }

  output({
    repo,
    number: typeof viewed.number === "number" ? viewed.number : null,
    url: typeof viewed.url === "string" && viewed.url.length > 0 ? viewed.url : url,
    title,
    assignees,
  });
  return 0;
}
