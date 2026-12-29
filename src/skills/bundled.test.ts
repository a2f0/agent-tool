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

// CommonMark §4.6 type-6 HTML block tag names: a line starting with one
// interrupts a paragraph (and breaks any open multi-line backtick code span).
const HTML_BLOCK_TAGS = new Set([
  "address", "article", "aside", "base", "basefont", "blockquote", "body", "caption", "center",
  "col", "colgroup", "dd", "details", "dialog", "dir", "div", "dl", "dt", "fieldset", "figcaption",
  "figure", "footer", "form", "frame", "frameset", "h1", "h2", "h3", "h4", "h5", "h6", "head",
  "header", "hr", "html", "iframe", "legend", "li", "link", "main", "menu", "menuitem", "nav",
  "noframes", "ol", "optgroup", "option", "p", "param", "pre", "script", "search", "section",
  "style", "summary", "table", "tbody", "td", "textarea", "tfoot", "th", "thead", "title", "tr",
  "track", "ul",
]);

function startsHtmlBlock(trimmed: string): boolean {
  const match = /^<\/?([A-Za-z][A-Za-z0-9-]*)(?:[\s/>]|$)/.exec(trimmed);
  return match !== null && HTML_BLOCK_TAGS.has(match[1]!.toLowerCase());
}

/** Check a paragraph (spanning multiple lines) for raw HTML tags outside backtick spans and autolinks. */
function checkParagraphHtml(file: string, paragraph: Array<{ lineNo: number; text: string }>, issues: string[]): void {
  if (!paragraph.length) return;
  const joined = paragraph.map(entry => entry.text).join("\n");
  // Replace inline code spans and autolinks with spaces while preserving newlines so line numbers stay exact.
  const blankPreservingLines = (match: string) => match.replace(/[^\n]/g, " ");
  const stripped = joined
    .replace(/(`+)[\s\S]*?\1/g, blankPreservingLines)
    .replace(/<(?:https?:\/\/|mailto:)[^>\s]+>/gi, blankPreservingLines);
  for (const [offset, text] of stripped.split("\n").entries()) {
    const lineNo = paragraph[offset]!.lineNo;
    for (const tag of text.matchAll(/<\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^>\n]*)?\/?>/g)) {
      issues.push(`${file}:${lineNo}: MD033 inline HTML or broken backtick placeholder '${tag[0]}'`);
    }
  }
}

function markdownStructureIssues(file: string, source: string): string[] {
  const issues: string[] = [];
  const lines = source.split("\n");
  let start = 0;
  if (lines[0] === "---") {
    const close = lines.indexOf("---", 1);
    if (close !== -1) start = close + 1;
  }
  let fence: { char: string; length: number } | null = null;
  let inList = false;
  let pendingBlank = false;
  let paragraph: Array<{ lineNo: number; text: string }> = [];
  const flushParagraph = () => {
    checkParagraphHtml(file, paragraph, issues);
    paragraph = [];
  };
  for (let index = start; index < lines.length; index++) {
    const line = lines[index]!;
    const trimmed = line.trim();
    if (fence) {
      const close = new RegExp(`^[ \\t]*${fence.char}{${fence.length},}[ \\t]*$`).test(line);
      if (close) {
        fence = null;
        if (index + 1 < lines.length && lines[index + 1]!.trim() !== "") {
          issues.push(`${file}:${index + 1}: MD031 missing blank line after fenced code block`);
        }
      }
      continue;
    }
    const open = /^[ \t]*(`{3,}|~{3,})/.exec(line);
    if (open) {
      flushParagraph();
      const marker = open[1]!;
      if (index > start && lines[index - 1]!.trim() !== "") {
        issues.push(`${file}:${index + 1}: MD031 missing blank line before fenced code block`);
      }
      fence = { char: marker[0]!, length: marker.length };
      pendingBlank = false;
      continue;
    }
    if (trimmed === "") {
      flushParagraph();
      if (inList) pendingBlank = true;
      continue;
    }
    const listItem = /^([ \t]*)(?:([-*+])|(\d+[.)]))[ \t]+\S/.exec(line);
    if (listItem) {
      flushParagraph();
      if (listItem[2] && listItem[2] !== "-") {
        issues.push(`${file}:${index + 1}: MD004 unordered list marker must be '-' (found '${listItem[2]}')`);
      }
      if (!inList && index > start && lines[index - 1]!.trim() !== "") {
        issues.push(`${file}:${index + 1}: MD032 missing blank line before list`);
      }
      inList = true;
      pendingBlank = false;
    } else if (inList) {
      if (/^[ \t]+/.test(line)) {
        pendingBlank = false;
      } else if (pendingBlank) {
        inList = false;
        pendingBlank = false;
      } else {
        issues.push(`${file}:${index + 1}: MD032 missing blank line after list`);
        inList = false;
      }
    }
    if (startsHtmlBlock(trimmed)) {
      // An HTML block tag at line start terminates the preceding paragraph before checking this line.
      flushParagraph();
      checkParagraphHtml(file, [{ lineNo: index + 1, text: line }], issues);
    } else {
      paragraph.push({ lineNo: index + 1, text: line });
    }
  }
  flushParagraph();
  return issues;
}

test("bundled skill markdown has clean fences, lists, dash bullets, and no raw HTML tags", () => {
  const issues: string[] = [];
  for (const [file, source] of shipped) {
    if (!file.endsWith(".md")) continue;
    issues.push(...markdownStructureIssues(file, source));
  }
  expect(issues).toEqual([]);
  // Prove the structural validator detects every guarded markdownlint class.
  expect(markdownStructureIssues("f.md", "Open:\n```sh\necho hi\n```\nAfter\n")).toEqual([
    "f.md:2: MD031 missing blank line before fenced code block",
    "f.md:4: MD031 missing blank line after fenced code block",
  ]);
  expect(markdownStructureIssues("f.md", "Items:\n- one\nNext\n")).toEqual([
    "f.md:2: MD032 missing blank line before list",
    "f.md:3: MD032 missing blank line after list",
  ]);
  expect(markdownStructureIssues("f.md", "- first\n  + second\n")).toEqual([
    "f.md:2: MD004 unordered list marker must be '-' (found '+')",
  ]);
  expect(markdownStructureIssues("f.md", "2. Build (`git archive\n   <base> | tar -x -C <dir>`).\n")).toEqual([
    "f.md:2: MD033 inline HTML or broken backtick placeholder '<base>'",
    "f.md:2: MD033 inline HTML or broken backtick placeholder '<dir>'",
  ]);
  expect(markdownStructureIssues("f.md", "Raw <div>html</div> here.\n")).toEqual([
    "f.md:1: MD033 inline HTML or broken backtick placeholder '<div>'",
    "f.md:1: MD033 inline HTML or broken backtick placeholder '</div>'",
  ]);
});
