import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { assertReviewerEnabled, enabledReviewers, loadUserConfig, orderedEnabledReviewers, parseUserConfig, userConfigPath } from "./userConfig";

const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });
function directory(): string { const made = mkdtempSync(path.join(tmpdir(), "agent-tool-user-config-")); directories.push(made); return made; }

test("resolves the explicit file, then XDG_CONFIG_HOME, then ~/.config", () => {
  expect(userConfigPath({ AGENT_TOOL_USER_CONFIG: "/etc/agent-tool.json", XDG_CONFIG_HOME: "/xdg", HOME: "/home/me" })).toBe("/etc/agent-tool.json");
  expect(userConfigPath({ XDG_CONFIG_HOME: "/xdg", HOME: "/home/me" })).toBe("/xdg/agent-tool/config.json");
  // The XDG spec ignores a relative XDG_CONFIG_HOME.
  expect(userConfigPath({ XDG_CONFIG_HOME: "relative", HOME: "/home/me" })).toBe("/home/me/.config/agent-tool/config.json");
  expect(userConfigPath({ AGENT_TOOL_USER_CONFIG: "", HOME: "/home/me" })).toBe("/home/me/.config/agent-tool/config.json");
});

test("a missing default file enables every reviewer", () => {
  const config = loadUserConfig({ XDG_CONFIG_HOME: directory() });
  expect(config.review.disabled).toEqual([]);
  expect(enabledReviewers(config)).toEqual(["agy", "claude", "codex", "opencode"]);
  expect(() => assertReviewerEnabled("codex", config)).not.toThrow();
});

test("an explicit file must exist", () => {
  const file = path.join(directory(), "missing.json");
  expect(() => loadUserConfig({ AGENT_TOOL_USER_CONFIG: file })).toThrow(`agent-tool user config does not exist: ${file}`);
});

test("reads disabled reviewers through a link, as a dotfiles checkout provides", () => {
  const root = directory();
  const source = path.join(root, "dotfiles.json");
  writeFileSync(source, JSON.stringify({ schemaVersion: 1, review: { disabled: ["opencode", "codex"] } }));
  mkdirSync(path.join(root, "agent-tool"));
  symlinkSync(source, path.join(root, "agent-tool", "config.json"));
  const config = loadUserConfig({ XDG_CONFIG_HOME: root });
  expect(config).toEqual({ path: path.join(root, "agent-tool", "config.json"), review: { disabled: ["codex", "opencode"] } });
  expect(enabledReviewers(config)).toEqual(["agy", "claude"]);
  expect(() => assertReviewerEnabled("claude", config)).not.toThrow();
  expect(() => assertReviewerEnabled("codex", config)).toThrow(
    `Reviewer 'codex' is disabled in ${config.path} (review.disabled); enabled reviewers: agy, claude.`,
  );
});

test("names the case where every reviewer is disabled", () => {
  const config = parseUserConfig('{"schemaVersion":1,"review":{"disabled":["agy","claude","codex","opencode"]}}', "/c.json");
  expect(() => assertReviewerEnabled("agy", config)).toThrow("Reviewer 'agy' is disabled in /c.json (review.disabled); no reviewer is enabled.");
});

test("fails closed on a dangling link rather than enabling every reviewer", () => {
  const root = directory();
  mkdirSync(path.join(root, "agent-tool"));
  symlinkSync(path.join(root, "moved-dotfiles.json"), path.join(root, "agent-tool", "config.json"));
  expect(() => loadUserConfig({ XDG_CONFIG_HOME: root })).toThrow("Cannot read agent-tool user config");
  // A linked directory whose target is gone hides the file the same way.
  const linkedDirectory = directory();
  symlinkSync(path.join(linkedDirectory, "moved-dotfiles"), path.join(linkedDirectory, "agent-tool"));
  expect(() => loadUserConfig({ XDG_CONFIG_HOME: linkedDirectory })).toThrow("Cannot read agent-tool user config");
});

test("fails closed on a file it cannot read", () => {
  if (process.getuid?.() === 0) return; // root reads any file
  const root = directory();
  mkdirSync(path.join(root, "agent-tool"), { mode: 0o000 });
  try {
    expect(() => loadUserConfig({ XDG_CONFIG_HOME: root })).toThrow("Cannot read agent-tool user config");
  } finally {
    chmodSync(path.join(root, "agent-tool"), 0o755);
  }
  const file = path.join(root, "agent-tool", "config.json");
  writeFileSync(file, '{"schemaVersion":1,"review":{"disabled":["codex"]}}', { mode: 0o000 });
  expect(() => loadUserConfig({ XDG_CONFIG_HOME: root })).toThrow(`Cannot read agent-tool user config ${file}: EACCES.`);
});

test("fails closed on a file where its directory belongs", () => {
  const root = directory();
  writeFileSync(path.join(root, "agent-tool"), '{"schemaVersion":1,"review":{"disabled":["codex"]}}');
  expect(() => loadUserConfig({ XDG_CONFIG_HOME: root })).toThrow("Cannot read agent-tool user config");
});

test("refuses a directory in place of the file", () => {
  const root = directory();
  mkdirSync(path.join(root, "agent-tool", "config.json"), { recursive: true });
  expect(() => loadUserConfig({ XDG_CONFIG_HOME: root })).toThrow("must be a regular file");
});

test("accepts an empty review section and rejects malformed settings", () => {
  expect(parseUserConfig('{"schemaVersion":1}', "/c.json").review.disabled).toEqual([]);
  expect(parseUserConfig('{"schemaVersion":1,"review":{}}', "/c.json").review.disabled).toEqual([]);
  for (const source of [
    "not json",
    "[]",
    "{}",
    '{"schemaVersion":2}',
    '{"schemaVersion":1,"reveiw":{}}',
    '{"schemaVersion":1,"review":[]}',
    '{"schemaVersion":1,"review":null}',
    '{"schemaVersion":1,"review":{"disabled":null}}',
    '{"schemaVersion":1,"review":{"enabled":["claude"]}}',
    '{"schemaVersion":1,"review":{"disabled":"codex"}}',
    '{"schemaVersion":1,"review":{"disabled":["gemini"]}}',
    '{"schemaVersion":1,"review":{"disabled":["codex","codex"]}}',
    '{"schemaVersion":1,"review":{"order":null}}',
    '{"schemaVersion":1,"review":{"order":"claude"}}',
    '{"schemaVersion":1,"review":{"order":["gemini"]}}',
    '{"schemaVersion":1,"review":{"order":["claude","claude"]}}',
  ]) {
    expect(() => parseUserConfig(source, "/c.json")).toThrow("Invalid agent-tool user config /c.json");
  }
});

test("parses optional review.order and orders enabled reviewers accordingly", () => {
  const withoutOrder = parseUserConfig('{"schemaVersion":1,"review":{"disabled":["codex"]}}', "/c.json");
  expect(withoutOrder.review.order).toBeUndefined();
  expect(orderedEnabledReviewers(withoutOrder)).toEqual(["agy", "claude", "opencode"]);

  const partial = parseUserConfig('{"schemaVersion":1,"review":{"order":["opencode","claude"]}}', "/c.json");
  expect(partial.review.order).toEqual(["opencode", "claude"]);
  expect(orderedEnabledReviewers(partial)).toEqual(["opencode", "claude", "agy", "codex"]);

  // Disabled reviewers in review.order are never included in orderedEnabledReviewers.
  const overlapping = parseUserConfig(
    '{"schemaVersion":1,"review":{"disabled":["codex","agy"],"order":["codex","opencode","claude","agy"]}}',
    "/c.json",
  );
  expect(overlapping.review.order).toEqual(["codex", "opencode", "claude", "agy"]);
  expect(orderedEnabledReviewers(overlapping)).toEqual(["opencode", "claude"]);

  const emptyOrder = parseUserConfig('{"schemaVersion":1,"review":{"order":[]}}', "/c.json");
  expect(emptyOrder.review.order).toEqual([]);
  expect(orderedEnabledReviewers(emptyOrder)).toEqual(["agy", "claude", "codex", "opencode"]);
});
