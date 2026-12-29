import { expect, test } from "bun:test";
import path from "node:path";
import { BUNDLED_SKILLS } from "./bundled";
import { KNOWN_SKILLS } from "./config";
import { bundledSkillFiles } from "./manifest";

const MAX_DESCRIPTION_CHARS = 160;
const MAX_SKILL_LINES = 160;

// An installed skill has only the files the bundle ships, so a relative link to
// anything else (a script, a repository doc) would be broken in every consumer.
const shipped = new Map<string, string>(bundledSkillFiles().flatMap(([name, files]) => files.map(([inside, source]): [string, string] => [`${name}/${inside}`, source])));
const slug = (heading: string) => heading.toLowerCase().replace(/[^\w\s-]/g, "").replace(/\s/g, "-");

test("bundled skills match KNOWN_SKILLS and stay within description and body budgets", () => {
  expect(Object.keys(BUNDLED_SKILLS).sort()).toEqual([...KNOWN_SKILLS]);
  for (const [name, source] of Object.entries(BUNDLED_SKILLS)) {
    const match = /^---\n([\s\S]*?)\n---\n/.exec(source);
    expect({ name, hasFrontmatter: match !== null }).toEqual({ name, hasFrontmatter: true });
    const parsed = Bun.YAML.parse(match![1]!) as Record<string, unknown>;
    expect(parsed.name).toBe(name);
    expect(typeof parsed.description).toBe("string");
    const description = (parsed.description as string).trim();
    expect({ name, descriptionLength: description.length, ok: description.length > 0 && description.length <= MAX_DESCRIPTION_CHARS }).toEqual({
      name,
      descriptionLength: description.length,
      ok: true,
    });
    const lines = source.trimEnd().split("\n").length;
    expect({ name, lines, ok: lines <= MAX_SKILL_LINES }).toEqual({
      name,
      lines,
      ok: true,
    });
  }
});

// Claude Code substitutes a skill's arguments into $0-$9 and $ARGUMENTS (braced
// or not) in the text the agent reads, so a shell or awk snippet using one
// reaches the agent rewritten whenever the skill is invoked with arguments.
test("no bundled skill document holds an argument placeholder", () => {
  const found: string[] = [];
  for (const [file, source] of shipped) {
    if (!file.endsWith(".md")) continue;
    for (const [index, line] of source.split("\n").entries()) {
      for (const match of line.matchAll(/\$\{?(?:[0-9]|ARGUMENTS)\}?/g)) found.push(`${file}:${index + 1}: ${match[0]}`);
    }
  }
  expect(found).toEqual([]);
  expect("awk '{ print $1 }'".match(/\$\{?(?:[0-9]|ARGUMENTS)\}?/)?.[0]).toBe("$1");
});

test("every relative link in a bundled skill names a shipped file and heading", () => {
  const links: string[] = [];
  for (const [file, source] of shipped) {
    if (!file.endsWith(".md")) continue;
    for (const match of source.matchAll(/\]\(([^)\s]+)\)/g)) {
      const target = match[1]!;
      if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
      const [relative = "", fragment] = target.split("#");
      const resolved = relative ? path.posix.normalize(path.posix.join(path.posix.dirname(file), relative)) : file;
      const linked = shipped.get(resolved);
      links.push(`${file} -> ${target}`);
      expect({ link: `${file} -> ${target}`, shipped: linked !== undefined }).toEqual({ link: `${file} -> ${target}`, shipped: true });
      if (fragment && linked !== undefined) {
        const headings = [...linked.matchAll(/^#+ (.+)$/gm)].map(heading => slug(heading[1]!));
        expect({ link: `${file} -> ${target}`, headings }).toEqual({ link: `${file} -> ${target}`, headings: expect.arrayContaining([fragment]) });
      }
    }
  }
  // The check found the links it guards, across skills and within one.
  expect(links).toContain("update-dependencies/SKILL.md -> ../ship-pr/SKILL.md");
  expect(links).toContain("update-dependencies/SKILL.md -> references/infrastructure.md");
  expect(links).toContain("reset/SKILL.md -> references/ephemeral-checkouts.md");
  expect(links).toContain("seo-optimization/SKILL.md -> references/standard.md");
  expect(links).toContain("capture-artifacts/SKILL.md -> references/adding-screenshots.md");
  expect(links).toContain("capture-artifacts/SKILL.md -> references/adding-videos.md");
});
