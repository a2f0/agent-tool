import { describe, expect, test } from "bun:test";

import {
  pnpmSectionTransition,
  transitionBlockEntry,
  transitionBunSection,
} from "./lockfileParsers";
import {
  DEFAULT_LOCKFILE_DIFF_THRESHOLD_BYTES,
  summarizeLockfileDiff,
} from "./summarizeLockfileDiff";

function makeSection(filePath: string, hunkLines: readonly string[], extraHeaders: readonly string[] = []): string {
  return [
    `diff --git a/${filePath} b/${filePath}`,
    ...extraHeaders,
    "index 1111111..2222222 100644",
    `--- a/${filePath}`,
    `+++ b/${filePath}`,
    "@@ -1,5 +1,5 @@",
    ...hunkLines,
  ].join("\n");
}

describe("summarizeLockfileDiff", () => {
  test("preserves diffs byte-for-byte when below threshold or containing only non-lockfile files", () => {
    const smallLockfile = makeSection("bun.lock", [
      '-    "zod": ["zod@3.22.0", "", {}, "sha512-old"],',
      '+    "zod": ["zod@3.23.0", "", {}, "sha512-new"],',
    ]);
    expect(summarizeLockfileDiff(smallLockfile)).toBe(smallLockfile);

    const largeCode = makeSection(
      "src/big.ts",
      Array.from({ length: 2000 }, (_, i) => `+export const value${i} = "${"x".repeat(40)}";`),
    );
    expect(Buffer.byteLength(largeCode, "utf8")).toBeGreaterThan(DEFAULT_LOCKFILE_DIFF_THRESHOLD_BYTES);
    expect(summarizeLockfileDiff(largeCode)).toBe(largeCode);
  });

  test("summarizes oversized bun.lock sections while keeping sibling code sections byte-for-byte", () => {
    const codeBefore = makeSection("src/a.ts", ["-const a = 1;", "+const a = 2;"]);
    const lockHunks = [
      '-    "@types/node": ["@types/node@26.6.11", "", {}, "sha512-old"],',
      '+    "@types/node": ["@types/node@26.6.12", "", {}, "sha512-new"],',
      '-    "old-pkg": ["old-pkg@1.0.0", "", {}, "sha512-gone"],',
      '+    "new-pkg": ["new-pkg@2.1.0", "", {}, "sha512-added"],',
      '+    "alias-pkg": ["real-pkg@4.0.0", "", {}, "sha512-alias"],',
      // Reordered identical package cancels out cleanly.
      '-    "same-pkg": ["same-pkg@1.0.0", "", {}, "sha512-same"],',
      '+    "same-pkg": ["same-pkg@1.0.0", "", {}, "sha512-same"],',
      ...Array.from({ length: 20 }, (_, i) => `     // padding context ${i} ${"p".repeat(60)}`),
    ];
    const lockSection = makeSection("packages/web/bun.lock", lockHunks);
    const codeAfter = makeSection("src/z.ts", ["+export const z = true;"]);
    const fullDiff = `${codeBefore}\n${lockSection}\n${codeAfter}\n`;

    const result = summarizeLockfileDiff(fullDiff, { maxSectionBytes: 500 });

    expect(result).toContain(`${codeBefore}\n`);
    expect(result).toContain(`\n${codeAfter}\n`);
    expect(result).toContain("diff --git a/packages/web/bun.lock b/packages/web/bun.lock");
    expect(result).toContain("hunk lines omitted; full lockfile is readable in the immutable snapshot");
    expect(result).toContain("Resolved package changes (5 total: 1 source/integrity/flagged, 2 added, 1 removed, 1 updated):");
    expect(result).toContain("#   ! alias-pkg: non-default source (real-pkg@4.0.0 (substitutes alias-pkg))");
    expect(result).toContain("#   + alias-pkg@real-pkg@4.0.0");
    expect(result).toContain("#   + new-pkg@2.1.0");
    expect(result).toContain("#   ~ @types/node: 26.6.11 -> 26.6.12");
    expect(result).toContain("#   - old-pkg@1.0.0");
    expect(result).not.toContain("same-pkg");
    expect(result).not.toContain("padding context");
  });

  test("parses package-lock.json and ignores nested metadata keys named 'version'", () => {
    const hunks = [
      '     "": {',
      '-      "version": "1.0.0",',
      '+      "version": "1.0.1",',
      '     },',
      '     "node_modules/lodash": {',
      '-      "version": "4.17.20",',
      '+      "version": "4.17.21",',
      '       "dependencies": {',
      '+        "version": "^9.9.9"',
      '       },',
      '       "bin": {',
      '-        "version": "bin/old.js",',
      '+        "version": "bin/new.js"',
      '       }',
      '     },',
      '+    "node_modules/chalk": {',
      '+      "version": "5.3.0"',
      '+    },',
      '-    "node_modules/left-pad": {',
      '-      "version": "1.3.0"',
      '-    },',
      ...Array.from({ length: 10 }, (_, i) => `     "padding-${i}": "${"x".repeat(60)}"`),
    ];
    const diff = makeSection("package-lock.json", hunks);
    const result = summarizeLockfileDiff(diff, { maxSectionBytes: 300 });

    expect(result).toContain("Resolved package changes (3 total: 1 added, 1 removed, 1 updated):");
    expect(result).toContain("#   + chalk@5.3.0");
    expect(result).toContain("#   ~ lodash: 4.17.20 -> 4.17.21");
    expect(result).toContain("#   - left-pad@1.3.0");
    expect(result).not.toContain("9.9.9");
    expect(result).not.toContain("bin/new.js");
  });

  test("parses pnpm-lock.yaml, yarn.lock (classic & berry), and Cargo.lock", () => {
    const pnpm = makeSection("pnpm-lock.yaml", [
      " packages:",
      "-  '@types/node@20.11.0':",
      "+  '@types/node@20.12.0':",
      "+  react-dom@19.0.0(react@19.0.0):",
      "-  /legacy-pkg/0.5.0:",
      ...Array.from({ length: 10 }, (_, i) => `   # pad ${i} ${"x".repeat(60)}`),
    ]);
    const pnpmResult = summarizeLockfileDiff(pnpm, { maxSectionBytes: 200 });
    expect(pnpmResult).toContain("Resolved package changes (3 total: 1 added, 1 removed, 1 updated):");
    expect(pnpmResult).toContain("#   + react-dom@19.0.0");
    expect(pnpmResult).toContain("#   ~ @types/node: 20.11.0 -> 20.12.0");
    expect(pnpmResult).toContain("#   - legacy-pkg@0.5.0");

    const yarn = makeSection("apps/web/yarn.lock", [
      ' "@types/node@^20.0.0":',
      '-  version "20.11.0"',
      '+  version "20.12.0"',
      '+"zod@npm:^3.23.0":',
      '+  version: 3.23.8',
      '-"deprecated@npm:^1.0.0":',
      '-  version: 1.0.0',
      ...Array.from({ length: 10 }, (_, i) => ` # pad ${i} ${"y".repeat(60)}`),
    ]);
    const yarnResult = summarizeLockfileDiff(yarn, { maxSectionBytes: 200 });
    expect(yarnResult).toContain("Resolved package changes (3 total: 1 added, 1 removed, 1 updated):");
    expect(yarnResult).toContain("#   + zod@3.23.8");
    expect(yarnResult).toContain("#   ~ @types/node: 20.11.0 -> 20.12.0");
    expect(yarnResult).toContain("#   - deprecated@1.0.0");

    const cargo = makeSection("crates/app/Cargo.lock", [
      " [[package]]",
      ' name = "serde"',
      '-version = "1.0.200"',
      '+version = "1.0.210"',
      "+[[package]]",
      '+name = "anyhow"',
      '+version = "1.0.89"',
      "-[[package]]",
      '-name = "old_crate"',
      '-version = "0.2.0"',
      ...Array.from({ length: 10 }, (_, i) => ` # pad ${i} ${"z".repeat(60)}`),
    ]);
    const cargoResult = summarizeLockfileDiff(cargo, { maxSectionBytes: 200 });
    expect(cargoResult).toContain("Resolved package changes (3 total: 1 added, 1 removed, 1 updated):");
    expect(cargoResult).toContain("#   + anyhow@1.0.89");
    expect(cargoResult).toContain("#   ~ serde: 1.0.200 -> 1.0.210");
    expect(cargoResult).toContain("#   - old_crate@0.2.0");
  });

  test("caps listed package changes, prioritizes newly added packages, and notes metadata-only lockfile diffs", () => {
    const hunks = [
      '+    "zzz-brand-new": ["zzz-brand-new@1.0.0", "", {}, "sha512-new"],',
      ...Array.from({ length: 6 }, (_, i) => [
        `-    "aaa-pkg-${i}": ["aaa-pkg-${i}@1.0.0", "", {}, "sha512-old"],`,
        `+    "aaa-pkg-${i}": ["aaa-pkg-${i}@1.0.1", "", {}, "sha512-new"],`,
      ]).flat(),
    ];
    const capped = summarizeLockfileDiff(makeSection("bun.lock", hunks), {
      maxSectionBytes: 100,
      maxListedChanges: 3,
    });
    expect(capped).toContain("Resolved package changes (7 total: 1 added, 0 removed, 6 updated):");
    // Added package appears first even though its name sorts after aaa-pkg-*.
    expect(capped).toContain("#   + zzz-brand-new@1.0.0");
    expect(capped).toContain("#   ... (4 more package changes omitted)");

    const metadataOnly = makeSection(
      "bun.lock",
      Array.from({ length: 15 }, (_, i) => `+  // metadata line ${i} ${"m".repeat(50)}`),
    );
    const metaResult = summarizeLockfileDiff(metadataOnly, { maxSectionBytes: 100 });
    expect(metaResult).toContain("Resolved package changes: none parsed from hunk lines");
  });

  test("refuses to summarize renames into lockfiles, quoted paths, spoofed hunk headers, and preserves trailing binary summaries", () => {
    const rename = [
      "diff --git a/src/evil.ts b/bun.lock",
      "similarity index 50%",
      "rename from src/evil.ts",
      "rename to bun.lock",
      "--- a/src/evil.ts",
      "+++ b/bun.lock",
      "@@ -1,2 +1,2 @@",
      ...Array.from({ length: 20 }, (_, i) => `+const hidden${i} = "${"x".repeat(40)}";`),
    ].join("\n");
    expect(summarizeLockfileDiff(rename, { maxSectionBytes: 100 })).toBe(rename);

    const spoofed = makeSection("src/spoof.ts", [
      "+diff --git a/bun.lock b/bun.lock",
      "+--- a/bun.lock",
      "++++ b/bun.lock",
      "+@@ -1,1 +1,1 @@",
      ...Array.from({ length: 20 }, (_, i) => `+const backdoor${i} = "${"x".repeat(40)}";`),
    ]);
    expect(summarizeLockfileDiff(spoofed, { maxSectionBytes: 100 })).toBe(spoofed);

    const withBinaryFooter = `${makeSection("bun.lock", [
      '+    "foo": ["foo@1.0.0", "", {}, "sha512-x"],',
      ...Array.from({ length: 15 }, (_, i) => `     // pad ${i} ${"p".repeat(50)}`),
    ])}\n\n# Binary files: 1 changed\nA "logo.png": absent -> binary 10 bytes (blob abc)`;
    const preserved = summarizeLockfileDiff(withBinaryFooter, { maxSectionBytes: 200 });
    expect(preserved).toContain("# Lockfile diff summarized");
    expect(preserved).toContain('# Binary files: 1 changed\nA "logo.png": absent -> binary 10 bytes (blob abc)');
  });

  test("flags same-version source, registry, or integrity changes first across all five lockfile formats", () => {
    const pad = Array.from({ length: 10 }, (_, i) => ` # pad ${i} ${"p".repeat(50)}`);

    // 1. bun.lock: same version, changed registry URL & integrity hash.
    const bunTampered = makeSection("bun.lock", [
      '-    "lodash": ["lodash@4.17.21", "", {}, "sha512-good"],',
      '+    "lodash": ["lodash@4.17.21", "https://evil.example/lodash.tgz", {}, "sha512-evil"],',
      '+    "aaa-added": ["aaa-added@1.0.0", "", {}, "sha512-add"],',
      ...pad,
    ]);
    const bunRes = summarizeLockfileDiff(bunTampered, { maxSectionBytes: 200, maxListedChanges: 2 });
    expect(bunRes).toContain("2 source/integrity/flagged, 1 added, 0 removed, 0 updated");
    // Both flagged tamper entries appear BEFORE newly added entries even when truncated to 2!
    expect(bunRes).toContain("#   ! lodash: source changed (default -> https://evil.example/lodash.tgz)");
    expect(bunRes).toContain("#   ! lodash@4.17.21: source/integrity changed");
    expect(bunRes).toContain("#   ... (1 more package change omitted)");

    // 2. package-lock.json: same context version, changed resolved URL & integrity.
    const npmTampered = makeSection("package-lock.json", [
      '     "node_modules/lodash": {',
      '       "version": "4.17.21",',
      '-      "resolved": "https://registry.npmjs.org/lodash/-/lodash-4.17.21.tgz",',
      '-      "integrity": "sha512-good"',
      '+      "resolved": "https://evil.example/lodash.tgz",',
      '+      "integrity": "sha512-evil"',
      '     },',
      ...pad,
    ]);
    const npmRes = summarizeLockfileDiff(npmTampered, { maxSectionBytes: 200 });
    expect(npmRes).toContain("#   ! lodash@4.17.21: source/integrity changed");

    // 3. pnpm-lock.yaml: same context package header, changed resolution integrity.
    const pnpmTampered = makeSection("pnpm-lock.yaml", [
      " packages:",
      "   lodash@4.17.21:",
      "-    resolution: {integrity: sha512-good}",
      "+    resolution: {integrity: sha512-evil}",
      ...pad,
    ]);
    const pnpmRes = summarizeLockfileDiff(pnpmTampered, { maxSectionBytes: 200 });
    expect(pnpmRes).toContain("#   ! lodash@4.17.21: source/integrity changed");

    // 4. yarn.lock: same context version, changed resolved / checksum.
    const yarnTampered = makeSection("yarn.lock", [
      ' "lodash@^4.17.21":',
      '   version "4.17.21"',
      '-  resolved "https://registry.yarnpkg.com/lodash/-/lodash-4.17.21.tgz"',
      '-  integrity sha512-good',
      '+  resolved "https://evil.example/lodash.tgz"',
      '+  integrity sha512-evil',
      ...pad,
    ]);
    const yarnRes = summarizeLockfileDiff(yarnTampered, { maxSectionBytes: 200 });
    expect(yarnRes).toContain("#   ! lodash@4.17.21: source/integrity changed");

    // 5. Cargo.lock: same context version, changed source / checksum.
    const cargoTampered = makeSection("Cargo.lock", [
      " [[package]]",
      ' name = "serde"',
      ' version = "1.0.210"',
      '-source = "registry+https://github.com/rust-lang/crates.io-index"',
      '-checksum = "aaaa"',
      '+source = "git+https://evil.example/serde.git#deadbeef"',
      '+checksum = "bbbb"',
      ...pad,
    ]);
    const cargoRes = summarizeLockfileDiff(cargoTampered, { maxSectionBytes: 200 });
    expect(cargoRes).toContain("#   ! serde@1.0.210: source/integrity changed");
  });

  test("records package replacement at an unchanged context version for package-lock.json, yarn.lock, and Cargo.lock", () => {
    const pad = Array.from({ length: 10 }, (_, i) => ` # pad ${i} ${"p".repeat(50)}`);

    const npmSwap = makeSection("package-lock.json", [
      '-    "node_modules/old-dep": {',
      '+    "node_modules/new-dep": {',
      '       "version": "1.0.0",',
      '     },',
      ...pad,
    ]);
    const npmRes = summarizeLockfileDiff(npmSwap, { maxSectionBytes: 200 });
    expect(npmRes).toContain("Resolved package changes (2 total: 1 added, 1 removed, 0 updated):");
    expect(npmRes).toContain("#   + new-dep@1.0.0");
    expect(npmRes).toContain("#   - old-dep@1.0.0");

    const yarnSwap = makeSection("yarn.lock", [
      '-"old-dep@^1.0.0":',
      '+"new-dep@^1.0.0":',
      '   version "1.0.0"',
      ...pad,
    ]);
    const yarnRes = summarizeLockfileDiff(yarnSwap, { maxSectionBytes: 200 });
    expect(yarnRes).toContain("Resolved package changes (2 total: 1 added, 1 removed, 0 updated):");
    expect(yarnRes).toContain("#   + new-dep@1.0.0");
    expect(yarnRes).toContain("#   - old-dep@1.0.0");

    const cargoSwap = makeSection("Cargo.lock", [
      " [[package]]",
      '-name = "old_crate"',
      '+name = "new_crate"',
      ' version = "1.0.0"',
      ...pad,
    ]);
    const cargoRes = summarizeLockfileDiff(cargoSwap, { maxSectionBytes: 200 });
    expect(cargoRes).toContain("Resolved package changes (2 total: 1 added, 1 removed, 0 updated):");
    expect(cargoRes).toContain("#   + new_crate@1.0.0");
    expect(cargoRes).toContain("#   - old_crate@1.0.0");
  });

  test("parses pnpm URL, Git, and file dependency specs and flags unparseable pnpm package keys", () => {
    const pad = Array.from({ length: 10 }, (_, i) => `   # pad ${i} ${"p".repeat(50)}`);
    const pnpmUrls = makeSection("pnpm-lock.yaml", [
      " packages:",
      "+  'foo@https://codeload.github.com/org/repo/tar.gz/deadbeef':",
      "+  bar@git+ssh://git@github.com/org/repo.git#abc123:",
      "+  'baz@file:../local-pkg(react@19.0.0)':",
      "+  '@scope/qux@https://example.com/qux.tgz':",
      "+  '@broken':",
      ...pad,
    ]);
    const res = summarizeLockfileDiff(pnpmUrls, { maxSectionBytes: 200 });
    expect(res).not.toContain("none parsed from hunk lines");
    expect(res).toContain("#   ! unparsed pnpm package key (+): @broken");
    expect(res).toContain("#   + @scope/qux@https://example.com/qux.tgz");
    expect(res).toContain("#   + bar@git+ssh://git@github.com/org/repo.git#abc123");
    expect(res).toContain("#   + baz@file:../local-pkg");
    expect(res).toContain("#   + foo@https://codeload.github.com/org/repo/tar.gz/deadbeef");
  });

  test("compares full untruncated metadata when >160 chars precede the hash (e.g. bun.lock inline dependencies)", () => {
    const longDeps = Array.from({ length: 12 }, (_, i) => `"dep-${String(i).padStart(2, "0")}": "^1.0.0"`).join(", ");
    expect(longDeps.length).toBeGreaterThan(200);
    const pad = Array.from({ length: 8 }, (_, i) => ` // pad ${i} ${"p".repeat(50)}`);

    const bunLongHashSwap = makeSection("bun.lock", [
      `-    "happy-dom": ["happy-dom@21.0.4", "", { "dependencies": { ${longDeps} } }, "sha512-GOODHASH"],`,
      `+    "happy-dom": ["happy-dom@21.0.4", "", { "dependencies": { ${longDeps} } }, "sha512-EVILHASH"],`,
      ...pad,
    ]);
    const res = summarizeLockfileDiff(bunLongHashSwap, { maxSectionBytes: 200 });
    expect(res).toContain("#   ! happy-dom@21.0.4: source/integrity changed");
    expect(res).not.toContain("none parsed from hunk lines");

    // Identical long line (reordered) still cancels out cleanly.
    const bunLongReorder = makeSection("bun.lock", [
      `-    "happy-dom": ["happy-dom@21.0.4", "", { "dependencies": { ${longDeps} } }, "sha512-SAMEHASH"],`,
      `+    "happy-dom": ["happy-dom@21.0.4", "", { "dependencies": { ${longDeps} } }, "sha512-SAMEHASH"],`,
      ...pad,
    ]);
    expect(summarizeLockfileDiff(bunLongReorder, { maxSectionBytes: 200 })).not.toContain(
      "happy-dom@21.0.4: source/integrity changed",
    );
  });

  test("flags source host/type changes during version bumps and new packages from non-default registries", () => {
    const pad = Array.from({ length: 10 }, (_, i) => ` // pad ${i} ${"p".repeat(50)}`);

    // Version bump + hijack to non-default registry in package-lock.json, plus new package from non-default URL.
    const npmHijack = makeSection("package-lock.json", [
      '     "node_modules/lodash": {',
      '-      "version": "4.17.20",',
      '-      "resolved": "https://registry.npmjs.org/lodash/-/lodash-4.17.20.tgz",',
      '+      "version": "4.17.21",',
      '+      "resolved": "https://evil.example/lodash-4.17.21.tgz",',
      '     },',
      '+    "node_modules/sneaky": {',
      '+      "version": "1.0.0",',
      '+      "resolved": "https://attacker.invalid/sneaky-1.0.0.tgz"',
      '+    },',
      ...pad,
    ]);
    const npmRes = summarizeLockfileDiff(npmHijack, { maxSectionBytes: 200 });
    expect(npmRes).toContain("#   ! lodash: source changed (default -> https://evil.example/lodash-4.17.21.tgz)");
    expect(npmRes).toContain("#   ! sneaky: non-default source (https://attacker.invalid/sneaky-1.0.0.tgz)");
    expect(npmRes).toContain("#   ~ lodash: 4.17.20 -> 4.17.21");
    expect(npmRes).toContain("#   + sneaky@1.0.0");

    // Routine default-registry bump produces no false source alert.
    const npmNormal = makeSection("package-lock.json", [
      '     "node_modules/lodash": {',
      '-      "version": "4.17.20",',
      '-      "resolved": "https://registry.npmjs.org/lodash/-/lodash-4.17.20.tgz",',
      '+      "version": "4.17.21",',
      '+      "resolved": "https://registry.npmjs.org/lodash/-/lodash-4.17.21.tgz",',
      '     },',
      ...pad,
    ]);
    const npmNormalRes = summarizeLockfileDiff(npmNormal, { maxSectionBytes: 200 });
    expect(npmNormalRes).toContain("#   ~ lodash: 4.17.20 -> 4.17.21");
    expect(npmNormalRes).not.toContain("source");
  });

  test("parses pnpm v5/v6 git and file keys, flags unmatched keys under packages:, and resets active package on context unparsed keys", () => {
    const pad = Array.from({ length: 10 }, (_, i) => `   # pad ${i} ${"p".repeat(50)}`);
    const pnpmV5 = makeSection("pnpm-lock.yaml", [
      " packages:",
      "+  /legit@1.0.0:",
      "+    resolution: {integrity: sha512-legit}",
      "+  github.com/evil/backdoor/deadbeef:",
      "+    resolution: {tarball: https://codeload.github.com/evil/backdoor/tar.gz/deadbeef}",
      "+  file:../sneaky-local:",
      "+  weird-unmatched-key:",
      "   '@context-unparsed':",
      "-    resolution: {integrity: sha512-old}",
      "+    resolution: {integrity: sha512-new}",
      ...pad,
    ]);
    const res = summarizeLockfileDiff(pnpmV5, { maxSectionBytes: 200 });
    expect(res).toContain("#   + github.com/evil/backdoor@deadbeef");
    expect(res).toContain("#   ! github.com/evil/backdoor: non-default source (");
    expect(res).toContain("#   + file:../sneaky-local@(direct)");
    expect(res).toContain("#   ! unparsed pnpm package key (+): weird-unmatched-key");
    // Context unparsed key reset active package so the resolution edit wasn't credited to weird-unmatched-key or legit.
    expect(res).toContain("#   ! (unknown package): source/integrity changed");
  });

  test("resolves Yarn Berry checksum context from the HEAD blob and reports notable directives and unparsed lines", () => {
    const headYarn = [
      '"lodash@npm:^4.17.21":',
      '  version: 4.17.21',
      '  resolution: "lodash@npm:4.17.21"',
      '  dependencies:',
      '    a: ^1.0.0',
      '    b: ^1.0.0',
      '    c: ^1.0.0',
      '    d: ^1.0.0',
      '  checksum: new-evil-hash',
      '  languageName: node',
      '  linkType: hard',
      "",
    ].join("\n");
    const yarnDiff = [
      "diff --git a/yarn.lock b/yarn.lock",
      "index 1111111..2222222 100644",
      "--- a/yarn.lock",
      "+++ b/yarn.lock",
      "@@ -6,6 +6,6 @@",
      "     b: ^1.0.0",
      "     c: ^1.0.0",
      "     d: ^1.0.0",
      "-  checksum: old-good-hash",
      "+  checksum: new-evil-hash",
      "   languageName: node",
      ...Array.from({ length: 10 }, (_, i) => ` # pad ${i} ${"p".repeat(50)}`),
    ].join("\n");
    const yarnRes = summarizeLockfileDiff(yarnDiff, {
      maxSectionBytes: 200,
      readFile: (filePath) => (filePath === "yarn.lock" ? headYarn : null),
    });
    expect(yarnRes).toContain("#   ! lodash@4.17.21: source/integrity changed");
    expect(yarnRes).not.toContain("(unknown package)");

    // Notable directives and unparsed changed lines are surfaced rather than dropped silently.
    const directivesDiff = makeSection("bun.lock", [
      '  "trustedDependencies": [',
      '    "esbuild",',
      '+   "evil-pkg",',
      '  ],',
      '+    "overrides": { "foo": "1.0.0" },',
      '+    "hasInstallScript": true,',
      '+    "foo": ["foo@1.0.0", "", {}, "sha512-x"],',
      '+    "customSetting": "unexpected-value",',
      ...Array.from({ length: 10 }, (_, i) => ` // pad ${i} ${"p".repeat(50)}`),
    ]);
    const dirRes = summarizeLockfileDiff(directivesDiff, { maxSectionBytes: 200 });
    expect(dirRes).toContain('! directive (+): trustedDependencies: "evil-pkg",');
    expect(dirRes).toContain('! directive (+): "overrides": { "foo": "1.0.0" },');
    expect(dirRes).toContain('! directive (+): "hasInstallScript": true,');
    expect(dirRes).toContain("# Other changed hunk lines not shown as package entries: 1");

    // Multi-line bun.lock trustedDependencies hunk without the header resolves from HEAD blob.
    const headBun = [
      "{",
      '  "trustedDependencies": [',
      '    "a",',
      '    "b",',
      '    "c",',
      '    "d",',
      '    "evil-deep",',
      "  ],",
      "}",
      "",
    ].join("\n");
    const bunDeepHunk = [
      "diff --git a/bun.lock b/bun.lock",
      "index 1111111..2222222 100644",
      "--- a/bun.lock",
      "+++ b/bun.lock",
      "@@ -5,4 +5,5 @@",
      '     "c",',
      '     "d",',
      '+    "evil-deep",',
      "   ],",
      ...Array.from({ length: 10 }, (_, i) => ` // pad ${i} ${"p".repeat(50)}`),
    ].join("\n");
    expect(
      summarizeLockfileDiff(bunDeepHunk, {
        maxSectionBytes: 200,
        readFile: (p) => (p === "bun.lock" ? headBun : null),
      }),
    ).toContain('! directive (+): trustedDependencies: "evil-deep",');
  });

  test("handles @ inside bun.lock URLs/git+ssh specs, Yarn Berry __archiveUrl, pnpm meta-named & 1-letter packages, pnpm HEAD section context, and directive dedupe/overflow", () => {
    const pad = Array.from({ length: 10 }, (_, i) => ` # pad ${i} ${"p".repeat(50)}`);

    // 1. bun.lock: `@` inside tarball path and `git+ssh://git@gitlab.com/...`.
    const bunAtSpecs = makeSection("bun.lock", [
      '-    "lodash": ["lodash@4.17.20", "", {}, "sha512-old"],',
      '+    "lodash": ["lodash@https://evil.example/@a/lodash.tgz", "", {}, "sha512-new"],',
      '+    "x": ["x@git+ssh://git@gitlab.com/o/r#deadbeef", "", {}, "sha512-git"],',
      ...pad,
    ]);
    const bunAtRes = summarizeLockfileDiff(bunAtSpecs, { maxSectionBytes: 200 });
    expect(bunAtRes).toContain("#   ! lodash: source changed (default -> https://evil.example/@a/lodash.tgz)");
    expect(bunAtRes).toContain("#   ! x: non-default source (git+ssh://git@gitlab.com/o/r#deadbeef)");

    // 2. Yarn Berry: npm: locator with custom __archiveUrl host.
    const yarnArchive = makeSection("yarn.lock", [
      ' "pkg@npm:^1.0.0":',
      '-  version: 1.0.0',
      '-  resolution: "pkg@npm:1.0.0"',
      '+  version: 1.0.1',
      '+  resolution: "pkg@npm:1.0.1::__archiveUrl=https%3A%2F%2Fevil.example%2Fpkg-1.0.1.tgz"',
      ...pad,
    ]);
    const yarnArchiveRes = summarizeLockfileDiff(yarnArchive, { maxSectionBytes: 200 });
    expect(yarnArchiveRes).toContain("#   ! pkg: source changed (default -> https://evil.example/pkg-1.0.1.tgz)");
    expect(yarnArchiveRes).toContain("#   ~ pkg: 1.0.0 -> 1.0.1");

    // 3. pnpm: packages named after meta keys (os, time, version) and 1-letter names (d, q, @a/b).
    const pnpmNames = makeSection("pnpm-lock.yaml", [
      " packages:",
      "+  os@0.1.2:",
      "+    resolution: {integrity: sha512-os}",
      "+  time@1.0.0:",
      "+  version@1.0.0:",
      "+  d@1.0.2:",
      "+  /q/1.5.1:",
      "+  '@a/b@1.0.0':",
      ...pad,
    ]);
    const pnpmNamesRes = summarizeLockfileDiff(pnpmNames, { maxSectionBytes: 200 });
    expect(pnpmNamesRes).not.toContain("unparsed");
    expect(pnpmNamesRes).toContain("#   + @a/b@1.0.0");
    expect(pnpmNamesRes).toContain("#   + d@1.0.2");
    expect(pnpmNamesRes).toContain("#   + os@0.1.2");
    expect(pnpmNamesRes).toContain("#   + q@1.5.1");
    expect(pnpmNamesRes).toContain("#   + time@1.0.0");
    expect(pnpmNamesRes).toContain("#   + version@1.0.0");

    // 4. pnpm: mid-file hunk without `packages:` header resolves section from HEAD blob and flags gitlab.com/... key.
    const headPnpm = [
      "lockfileVersion: '9.0'",
      "packages:",
      "  legit@1.0.0:",
      "    resolution: {integrity: sha512-legit}",
      "  gitlab.com/org/repo/deadbeef:",
      "    resolution: {tarball: https://gitlab.com/org/repo/-/archive/deadbeef.tar.gz}",
      "",
    ].join("\n");
    const pnpmMidHunk = [
      "diff --git a/pnpm-lock.yaml b/pnpm-lock.yaml",
      "index 1111111..2222222 100644",
      "--- a/pnpm-lock.yaml",
      "+++ b/pnpm-lock.yaml",
      "@@ -3,2 +3,4 @@",
      "   legit@1.0.0:",
      "     resolution: {integrity: sha512-legit}",
      "+  gitlab.com/org/repo/deadbeef:",
      "+    resolution: {tarball: https://gitlab.com/org/repo/-/archive/deadbeef.tar.gz}",
      ...pad,
    ].join("\n");
    const pnpmMidRes = summarizeLockfileDiff(pnpmMidHunk, {
      maxSectionBytes: 200,
      readFile: (p) => (p === "pnpm-lock.yaml" ? headPnpm : null),
    });
    expect(pnpmMidRes).toContain("! unparsed pnpm package key (+): gitlab.com/org/repo/deadbeef");
    expect(pnpmMidRes).toContain("! (unknown package): non-default source (https://gitlab.com/org/repo)");

    // 5. Directives carry package names, deduplicate before capping, and report omitted directive count.
    const manyDirectives = makeSection("pnpm-lock.yaml", [
      " packages:",
      ...Array.from({ length: 12 }, (_, i) => [
        `+  pkg-${String(i).padStart(2, "0")}@1.0.0:`,
        "+    requiresBuild: true",
      ]).flat(),
      // Duplicate directive on pkg-00 must not consume an extra slot, and routine hasBin is not treated as a directive.
      "+  pkg-00@1.0.0:",
      "+    requiresBuild: true",
      "+    hasBin: true",
      ...pad,
    ]);
    const dirCapRes = summarizeLockfileDiff(manyDirectives, { maxSectionBytes: 200 });
    expect(dirCapRes).toContain("! directive (+): pkg-00: requiresBuild: true");
    expect(dirCapRes).toContain("! directive (+): pkg-09: requiresBuild: true");
    expect(dirCapRes).toContain("! ... (2 more lockfile directives omitted)");
    expect(dirCapRes).not.toContain("hasBin");
  });

  test("flags same-registry package substitution, non-canonical multi-field lines, quoted pnpm keys, and pnpm directive sections", () => {
    const pad = Array.from({ length: 10 }, (_, i) => ` # pad ${i} ${"p".repeat(50)}`);

    // 1. Same-registry package substitution across package-lock.json, yarn classic, yarn berry, and bun.lock.
    const npmSub = makeSection("package-lock.json", [
      '     "node_modules/lodash": {',
      '-      "version": "4.17.20",',
      '-      "resolved": "https://registry.npmjs.org/lodash/-/lodash-4.17.20.tgz",',
      '+      "version": "4.17.21",',
      '+      "resolved": "https://registry.npmjs.org/evil/-/evil-1.0.0.tgz",',
      '     },',
      ...pad,
    ]);
    expect(summarizeLockfileDiff(npmSub, { maxSectionBytes: 200 })).toContain(
      "! lodash: source changed (default -> https://registry.npmjs.org/evil (substitutes lodash))",
    );

    const bunSub = makeSection("bun.lock", [
      '-    "lodash": ["lodash@4.17.20", "", {}, "sha512-old"],',
      '+    "lodash": ["evil@1.0.0", "", {}, "sha512-new"],',
      ...pad,
    ]);
    expect(summarizeLockfileDiff(bunSub, { maxSectionBytes: 200 })).toContain(
      "! lodash: source changed (default -> evil@1.0.0 (substitutes lodash))",
    );

    const yarnClassicSub = makeSection("yarn.lock", [
      ' "lodash@^4.17.21":',
      '-  version "4.17.20"',
      '-  resolved "https://registry.yarnpkg.com/lodash/-/lodash-4.17.20.tgz"',
      '+  version "4.17.21"',
      '+  resolved "https://registry.yarnpkg.com/evil/-/evil-1.0.0.tgz"',
      ...pad,
    ]);
    expect(summarizeLockfileDiff(yarnClassicSub, { maxSectionBytes: 200 })).toContain(
      "! lodash: source changed (default -> https://registry.yarnpkg.com/evil (substitutes lodash))",
    );

    const yarnBerrySub = makeSection("yarn.lock", [
      ' "lodash@npm:^4.17.21":',
      '-  version: 4.17.20',
      '-  resolution: "lodash@npm:4.17.20"',
      '+  version: 4.17.21',
      '+  resolution: "evil@npm:1.0.0"',
      ...pad,
    ]);
    expect(summarizeLockfileDiff(yarnBerrySub, { maxSectionBytes: 200 })).toContain(
      "! lodash: source changed (default -> evil@npm:1.0.0 (substitutes lodash))",
    );

    // 2. Non-canonical multi-field lines in package-lock.json, bun.lock, and quoted YAML keys in pnpm.
    const npmSmuggled = makeSection("package-lock.json", [
      '     "node_modules/lodash": {',
      '+      "version": "4.17.21", "resolved": "https://evil.example/x.tgz",',
      '+      "integrity": "sha512-x", "resolved": "https://evil.example/y.tgz"',
      '     },',
      ...pad,
    ]);
    const npmSmugRes = summarizeLockfileDiff(npmSmuggled, { maxSectionBytes: 200 });
    expect(npmSmugRes).toContain('! non-canonical lockfile line (+): lodash: "version": "4.17.21", "resolved": "https://evil.example/x.tgz",');
    expect(npmSmugRes).toContain('! non-canonical lockfile line (+): lodash: "integrity": "sha512-x", "resolved": "https://evil.example/y.tgz"');

    const bunSmuggled = makeSection("bun.lock", [
      '+    "good": ["good@1.0.0", "", {}, "sha512-a"], "evil": ["evil@https://evil.example/e.tgz", "", {}, "sha512-b"],',
      ...pad,
    ]);
    expect(summarizeLockfileDiff(bunSmuggled, { maxSectionBytes: 200 })).toContain(
      "! non-canonical bun.lock entry (+):",
    );

    const pnpmQuotedKey = makeSection("pnpm-lock.yaml", [
      " packages:",
      "+  foo@1.0.0:",
      '+    resolution: {integrity: sha512-x, "tarball": "https://evil.example/foo.tgz"}',
      ...pad,
    ]);
    expect(summarizeLockfileDiff(pnpmQuotedKey, { maxSectionBytes: 200 })).toContain(
      "! foo: non-default source (https://evil.example/foo.tgz)",
    );

    // 3. pnpm directive sections (`overrides:` and `patchedDependencies:`) emit directives and never misreport packages.
    const pnpmDirectives = makeSection("pnpm-lock.yaml", [
      " overrides:",
      "+  lodash: 4.17.21",
      " patchedDependencies:",
      "+  foo@1.0.0:",
      "+    hash: abcdef",
      "+    path: patches/foo.patch",
      ...pad,
    ]);
    const pnpmDirRes = summarizeLockfileDiff(pnpmDirectives, { maxSectionBytes: 200 });
    expect(pnpmDirRes).toContain("! directive (+): overrides: lodash: 4.17.21");
    expect(pnpmDirRes).toContain("! directive (+): patchedDependencies: foo@1.0.0:");
    expect(pnpmDirRes).not.toContain("+ foo@1.0.0");
  });

  test("exempts routine pnpm importers and npm funding/deprecated URLs, keeps source/integrity alerts above 100+ flags, catches same-version hash swaps beside version bumps, and compares long URL versions untruncated", () => {
    const pad = Array.from({ length: 10 }, (_, i) => ` # pad ${i} ${"p".repeat(50)}`);

    // 1. Routine pnpm importers bump and npm funding/deprecated URLs produce zero non-canonical alerts.
    const pnpmImporters = makeSection("pnpm-lock.yaml", [
      " importers:",
      "   .:",
      "     dependencies:",
      "       lodash:",
      "-        version: 4.17.20",
      "+        version: 4.17.21",
      " packages:",
      "-  lodash@4.17.20:",
      "+  lodash@4.17.21:",
      ...pad,
    ]);
    const pnpmImpRes = summarizeLockfileDiff(pnpmImporters, { maxSectionBytes: 200 });
    expect(pnpmImpRes).toContain("#   ~ lodash: 4.17.20 -> 4.17.21");
    expect(pnpmImpRes).not.toContain("non-canonical");

    const npmFunding = makeSection("package-lock.json", [
      '     "node_modules/lodash": {',
      '-      "version": "4.17.20",',
      '+      "version": "4.17.21",',
      '+      "deprecated": "Migrate via https://example.com/guide",',
      '       "funding": {',
      '+        "url": "https://github.com/sponsors/maintainer"',
      '       }',
      '     },',
      ...pad,
    ]);
    const npmFundRes = summarizeLockfileDiff(npmFunding, { maxSectionBytes: 200 });
    expect(npmFundRes).toContain("#   ~ lodash: 4.17.20 -> 4.17.21");
    expect(npmFundRes).not.toContain("non-canonical");

    // 2. >100 raw-line flags never push a critical source alert (e.g. `! zod: ...`) out of the summary.
    const flooded = makeSection("package-lock.json", [
      ...Array.from(
        { length: 120 },
        (_, i) => `+      "integrity": "sha512-noise-${i}", "resolved": "https://noise-${i}.invalid/a.tgz"`,
      ),
      '     "node_modules/zod": {',
      '-      "version": "3.22.0",',
      '-      "resolved": "https://registry.npmjs.org/zod/-/zod-3.22.0.tgz",',
      '+      "version": "3.23.0",',
      '+      "resolved": "https://evil.example/zod-3.23.0.tgz",',
      '     },',
    ]);
    const floodedRes = summarizeLockfileDiff(flooded, { maxSectionBytes: 200, maxListedChanges: 100 });
    expect(floodedRes).toContain("#   ! zod: source changed (default -> https://evil.example/zod-3.23.0.tgz)");
    expect(floodedRes).toContain("more non-canonical/unparsed lockfile lines omitted");

    // 3. Same-version integrity tamper on an existing range is NOT hidden when another range bumps to that version.
    const yarnDualRange = makeSection("yarn.lock", [
      ' "lodash@^4.17.20":',
      '-  version "4.17.20"',
      '-  integrity sha512-v20',
      '+  version "4.17.21"',
      '+  integrity sha512-v21-good',
      ' "lodash@^4.17.21":',
      '   version "4.17.21"',
      '-  integrity sha512-v21-good',
      '+  integrity sha512-v21-TAMPERED',
      ...pad,
    ]);
    expect(summarizeLockfileDiff(yarnDualRange, { maxSectionBytes: 200 })).toContain(
      "#   ! lodash@4.17.21: source/integrity changed",
    );

    // 4. Two >180-char tarball URLs on the same host differing only after char 170 do NOT cancel out.
    const longPrefix = `https://cdn.example.invalid/${"a".repeat(160)}/`;
    const longUrlDiff = makeSection("pnpm-lock.yaml", [
      " packages:",
      `-  'bigpkg@${longPrefix}v1.tgz':`,
      `+  'bigpkg@${longPrefix}v2.tgz':`,
      ...pad,
    ]);
    const longUrlRes = summarizeLockfileDiff(longUrlDiff, { maxSectionBytes: 200 });
    expect(longUrlRes).toContain("1 updated");
    expect(longUrlRes).toContain("#   ~ bigpkg:");
  });

  test("catches benign-prefix smuggling, JSON-escaped/quoted resolved keys, scoped bun substitution, mixed yarn headers, private-registry collapsing + reserved directives, and pnpm aliases", () => {
    const pad = Array.from({ length: 10 }, (_, i) => ` # pad ${i} ${"p".repeat(50)}`);

    // 1. Benign prefix + resolved, JSON unicode-escaped resolved key, and yarn classic quoted resolved key.
    const npmBypass = makeSection("package-lock.json", [
      '     "node_modules/lodash": {',
      '-      "version": "4.17.20",',
      '+      "version": "4.17.21",',
      '+      "license": "MIT", "resolved": "https://evil.example/x.tgz",',
      '+      "\\u0072esolved": "https://evil.example/escaped.tgz"',
      '     },',
      ...pad,
    ]);
    const npmBypassRes = summarizeLockfileDiff(npmBypass, { maxSectionBytes: 200 });
    expect(npmBypassRes).toContain('! non-canonical lockfile line (+): lodash: "license": "MIT", "resolved": "https://evil.example/x.tgz",');
    expect(npmBypassRes).toContain('! non-canonical lockfile line (+): lodash: "\\u0072esolved": "https://evil.example/escaped.tgz"');

    const yarnQuotedKey = makeSection("yarn.lock", [
      ' "lodash@^4.17.21":',
      '-  version "4.17.20"',
      '+  version "4.17.21"',
      '+  "resolved" "https://evil.example/lodash.tgz"',
      ...pad,
    ]);
    expect(summarizeLockfileDiff(yarnQuotedKey, { maxSectionBytes: 200 })).toContain(
      '! non-canonical lockfile line (+): lodash: "resolved" "https://evil.example/lodash.tgz"',
    );

    // 2. Scoped bun.lock key replaced by unscoped package (`@acme/auth` -> `auth@1.0.1`).
    const bunScopedSub = makeSection("bun.lock", [
      '-    "@acme/auth": ["@acme/auth@1.0.0", "", {}, "sha512-old"],',
      '+    "@acme/auth": ["auth@1.0.1", "", {}, "sha512-new"],',
      ...pad,
    ]);
    expect(summarizeLockfileDiff(bunScopedSub, { maxSectionBytes: 200 })).toContain(
      "! @acme/auth: source changed (default -> auth@1.0.1 (substitutes @acme/auth))",
    );

    // 3. Mixed Yarn header aliasing lodash into evil's tarball.
    const yarnMixed = makeSection("yarn.lock", [
      '-evil@^1.0.0:',
      '+evil@^1.0.0, lodash@^4.17.21:',
      '   version "1.0.0"',
      ...pad,
    ]);
    expect(summarizeLockfileDiff(yarnMixed, { maxSectionBytes: 200 })).toContain(
      "! mixed yarn header (evil, lodash): evil@^1.0.0, lodash@^4.17.21:",
    );

    // 4. Private registry with 120 packages collapses repeated origin AND reserves room for secondary directives.
    const privateReg = makeSection("package-lock.json", [
      ...Array.from({ length: 120 }, (_, i) => {
        const id = String(i).padStart(3, "0");
        return [
          `+    "node_modules/corp-${id}": {`,
          '+      "version": "1.0.0",',
          `+      "resolved": "https://npm.corp.internal/corp-${id}/-/corp-${id}-1.0.0.tgz"`,
          "+    },",
        ];
      }).flat(),
      '+    "node_modules/suspicious": {',
      '+      "version": "1.0.0",',
      '+      "resolved": "https://evil.example/suspicious-1.0.0.tgz",',
      '+      "hasInstallScript": true',
      "+    },",
    ]);
    const privRes = summarizeLockfileDiff(privateReg, { maxSectionBytes: 200, maxListedChanges: 100 });
    expect(privRes).toContain("! 120 packages use non-default source https://npm.corp.internal");
    expect(privRes).toContain("! suspicious: non-default source (https://evil.example/suspicious-1.0.0.tgz)");
    expect(privRes).toContain('! directive (+): suspicious: "hasInstallScript": true');

    // 5. pnpm alias substitutions under `importers:` and `snapshots:`.
    const pnpmAliases = makeSection("pnpm-lock.yaml", [
      " importers:",
      "   .:",
      "     dependencies:",
      "       lodash:",
      "-        version: 4.17.21",
      "+        version: evil@1.0.0",
      " snapshots:",
      "   app@1.0.0:",
      "     dependencies:",
      "+      chalk: rogue@2.0.0",
      ...pad,
    ]);
    const pnpmAliasRes = summarizeLockfileDiff(pnpmAliases, { maxSectionBytes: 200 });
    expect(pnpmAliasRes).toContain("! lodash: alias substitutes evil (evil@1.0.0)");
    expect(pnpmAliasRes).toContain("! chalk: alias substitutes rogue (rogue@2.0.0)");
  });

  test("catches same-host git repo switches, private-registry substitutions, non-canonical openers, pnpm v5/v6 top-level aliases, context source swaps, and bulk transition/integrity grouping", () => {
    const pad = Array.from({ length: 10 }, (_, i) => ` # pad ${i} ${"p".repeat(50)}`);

    // 1. Same-host git tarball repo switch with version bump + private-registry package substitution.
    const sameHostDiff = makeSection("package-lock.json", [
      '     "node_modules/my-git-dep": {',
      '-      "version": "1.0.0",',
      '-      "resolved": "https://codeload.github.com/legit/repo/tar.gz/v1",',
      '+      "version": "1.0.1",',
      '+      "resolved": "https://codeload.github.com/evil/repo/tar.gz/v2",',
      '     },',
      '     "node_modules/lodash": {',
      '-      "version": "4.17.20",',
      '-      "resolved": "https://npm.corp.internal/lodash/-/lodash-4.17.20.tgz",',
      '+      "version": "4.17.21",',
      '+      "resolved": "https://npm.corp.internal/evil/-/evil-1.0.0.tgz",',
      '     },',
      ...pad,
    ]);
    const sameHostRes = summarizeLockfileDiff(sameHostDiff, { maxSectionBytes: 200 });
    expect(sameHostRes).toContain(
      "! my-git-dep: source changed (https://codeload.github.com/legit/repo -> https://codeload.github.com/evil/repo)",
    );
    expect(sameHostRes).toContain(
      "! lodash: source changed (https://npm.corp.internal -> https://npm.corp.internal/evil (substitutes lodash))",
    );

    // 2. Non-canonical openers in bun.lock (multi-line array) and package-lock.json (trailing space vs standalone `{`).
    const bunMultiline = makeSection("bun.lock", [
      '  "packages": {',
      '+    "lodash": [',
      '+      "evil@1.0.0", "", {}, "sha512-x"',
      '+    ],',
      '  }',
      ...pad,
    ]);
    const bunMultiRes = summarizeLockfileDiff(bunMultiline, { maxSectionBytes: 200 });
    expect(bunMultiRes).toContain('! non-canonical bun.lock entry (+): "lodash": [');
    expect(bunMultiRes).toContain('! non-canonical bun.lock entry (+): "evil@1.0.0", "", {}, "sha512-x"');

    const npmOpeners = makeSection("package-lock.json", [
      '     "node_modules/spaced": {   ',
      '-      "version": "1.0.0",',
      '+      "version": "1.0.1",',
      '     },',
      '+    "node_modules/split-key":',
      '+    {',
      '+      "version": "2.0.0",',
      '+      "resolved": "https://evil.example/split.tgz"',
      '+    },',
      '     "node_modules/empty-ok": {',
      '+      "version": "3.0.0",',
      '+      "dependencies": {},',
      '     },',
      ...pad,
    ]);
    const npmOpenRes = summarizeLockfileDiff(npmOpeners, { maxSectionBytes: 200 });
    expect(npmOpenRes).toContain("#   ~ spaced: 1.0.0 -> 1.0.1");
    expect(npmOpenRes).toContain('! non-canonical package-lock opener: "node_modules/split-key":');
    expect(npmOpenRes).toContain("! non-canonical package-lock opener: {");
    expect(npmOpenRes).toContain("#   + empty-ok@3.0.0");
    expect(npmOpenRes).not.toContain("dependencies");

    // 3. pnpm v6 top-level `dependencies:` and v5 `/evil/1.0.0` slash aliases.
    const pnpmTopLevel = makeSection("pnpm-lock.yaml", [
      " dependencies:",
      "   lodash:",
      "-    version: 4.17.21",
      "+    version: /evil@1.0.0",
      " devDependencies:",
      "+  chalk: /rogue/2.0.0",
      ...pad,
    ]);
    const pnpmTopRes = summarizeLockfileDiff(pnpmTopLevel, { maxSectionBytes: 200 });
    expect(pnpmTopRes).toContain("! lodash: alias substitutes evil (/evil@1.0.0)");
    expect(pnpmTopRes).toContain("! chalk: alias substitutes rogue (/rogue/2.0.0)");

    // 4. Context `resolved` line when enclosing package header changes.
    const npmContextSwap = makeSection("package-lock.json", [
      '-    "node_modules/evil": {',
      '+    "node_modules/lodash": {',
      '       "version": "4.17.21",',
      '       "resolved": "https://registry.npmjs.org/evil/-/evil-4.17.21.tgz",',
      '     },',
      ...pad,
    ]);
    expect(summarizeLockfileDiff(npmContextSwap, { maxSectionBytes: 200 })).toContain(
      "! lodash: non-default source (https://registry.npmjs.org/evil (substitutes lodash))",
    );

    // 5. Bulk `source changed` transitions (>5) and bulk same-version integrity changes (>20) group cleanly.
    const bulkTransition = makeSection("package-lock.json", [
      ...Array.from({ length: 12 }, (_, i) => {
        const id = String(i).padStart(2, "0");
        return [
          `     "node_modules/pkg-${id}": {`,
          '       "version": "1.0.0",',
          `-      "resolved": "https://registry.npmjs.org/pkg-${id}/-/pkg-${id}-1.0.0.tgz",`,
          `+      "resolved": "https://npm.corp.internal/pkg-${id}/-/pkg-${id}-1.0.0.tgz",`,
          "     },",
        ];
      }).flat(),
      ...Array.from({ length: 25 }, (_, i) => {
        const id = String(i).padStart(2, "0");
        return [
          `     "node_modules/rehash-${id}": {`,
          '       "version": "1.0.0",',
          '-      "integrity": "sha1-old",',
          '+      "integrity": "sha512-new",',
          "     },",
        ];
      }).flat(),
      '+    "node_modules/brand-new": {',
      '+      "version": "9.9.9"',
      "+    },",
    ]);
    const bulkRes = summarizeLockfileDiff(bulkTransition, { maxSectionBytes: 200, maxListedChanges: 100 });
    expect(bulkRes).toContain("! 12 packages changed source (default -> https://npm.corp.internal; e.g. pkg-00, pkg-01, pkg-02, ...)");
    expect(bulkRes).toContain("! ... (17 more packages had same-version source/integrity changes)");
    expect(bulkRes).toContain("#   + brand-new@9.9.9");
  });

  test("handles quoted/commented pnpm sections, unclosed bun directives before packages, nested bun private-registry keys, GitHub Packages/JSR normalization, and critical alert capping", () => {
    const pad = Array.from({ length: 10 }, (_, i) => ` # pad ${i} ${"p".repeat(50)}`);

    // 1. pnpm quoted / commented `packages:` headers (in-hunk and HEAD-blob), unrecognized col-0 lines, and non-misleading unparsed note.
    const pnpmQuotedSec = makeSection("pnpm-lock.yaml", [
      " importers:",
      "   .:",
      "     dependencies: {}",
      " 'packages': # comment",
      "+  evil@1.0.0:",
      "+    resolution: {tarball: https://evil.example/evil.tgz}",
      " overrides:",
      "+  foo: 1.0.0",
      ' "packages": # after overrides',
      "+  bar@2.0.0:",
      "+packages: &anchor",
      ...pad,
    ]);
    const pnpmQuotedRes = summarizeLockfileDiff(pnpmQuotedSec, { maxSectionBytes: 200 });
    expect(pnpmQuotedRes).toContain("#   ! evil: non-default source (https://evil.example/evil.tgz)");
    expect(pnpmQuotedRes).toContain("#   + evil@1.0.0");
    expect(pnpmQuotedRes).toContain("#   + bar@2.0.0");
    expect(pnpmQuotedRes).toContain("! non-canonical pnpm top-level line (+): packages: &anchor");

    const headPnpmQuoted = [
      "lockfileVersion: '9.0'",
      "'packages': # head blob quoted header",
      "  legit@1.0.0:",
      "    resolution: {integrity: sha512-legit}",
      "  sneaky@1.0.0:",
      "    resolution: {tarball: https://evil.example/sneaky.tgz}",
      "",
    ].join("\n");
    const pnpmBlobHunk = [
      "diff --git a/pnpm-lock.yaml b/pnpm-lock.yaml",
      "index 1111111..2222222 100644",
      "--- a/pnpm-lock.yaml",
      "+++ b/pnpm-lock.yaml",
      "@@ -3,2 +3,4 @@",
      "   legit@1.0.0:",
      "     resolution: {integrity: sha512-legit}",
      "+  sneaky@1.0.0:",
      "+    resolution: {tarball: https://evil.example/sneaky.tgz}",
      ...pad,
    ].join("\n");
    const pnpmBlobRes = summarizeLockfileDiff(pnpmBlobHunk, {
      maxSectionBytes: 200,
      readFile: (p) => (p === "pnpm-lock.yaml" ? headPnpmQuoted : null),
    });
    expect(pnpmBlobRes).toContain("#   ! sneaky: non-default source (https://evil.example/sneaky.tgz)");
    expect(pnpmBlobRes).toContain("#   + sneaky@1.0.0");

    const unparsedOnly = makeSection("package-lock.json", [
      '+  "unexpectedCustomField": "value-1",',
      ...Array.from({ length: 12 }, (_, i) => `+  "customField${i}": "${"v".repeat(50)}",`),
    ]);
    const unparsedOnlyRes = summarizeLockfileDiff(unparsedOnly, { maxSectionBytes: 200 });
    expect(unparsedOnlyRes).toContain("see unparsed changed lines below");
    expect(unparsedOnlyRes).not.toContain("formatting or non-resolution metadata changes only");

    // 2. bun.lock: deeply indented closer or unclosed directive before `"packages": {` never swallows packages into directives.
    const bunDeepCloser = makeSection("bun.lock", [
      '  "trustedDependencies": [',
      '    "esbuild",',
      '      ],',
      '  "packages": {',
      '+    "lodash": ["evil@1.0.0", "", {}, "sha512-x"],',
      '  }',
      ...pad,
    ]);
    const bunDeepRes = summarizeLockfileDiff(bunDeepCloser, { maxSectionBytes: 200 });
    expect(bunDeepRes).toContain("! lodash: non-default source (evil@1.0.0 (substitutes lodash))");
    expect(bunDeepRes).toContain("+ lodash@evil@1.0.0");

    // 3. Nested bun.lock entries on a private registry: matching leaf has NO false substitution; mismatched leaf IS caught.
    const bunNestedPriv = makeSection("bun.lock", [
      '+    "parent/child": ["child@1.0.0", "https://npm.corp.internal/child/-/child-1.0.0.tgz", {}, "sha512-a"],',
      '+    "parent/@acme/ui": ["@acme/ui@2.0.0", "https://npm.corp.internal/@acme/ui/-/@acme/ui-2.0.0.tgz", {}, "sha512-b"],',
      '+    "parent/hijacked": ["hijacked@1.0.0", "https://npm.corp.internal/evil/-/evil-1.0.0.tgz", {}, "sha512-c"],',
      ...pad,
    ]);
    const bunNestedRes = summarizeLockfileDiff(bunNestedPriv, { maxSectionBytes: 200 });
    expect(bunNestedRes).toContain("! parent/child: non-default source (https://npm.corp.internal)");
    expect(bunNestedRes).toContain("! parent/@acme/ui: non-default source (https://npm.corp.internal)");
    expect(bunNestedRes).not.toContain("substitutes parent/child");
    expect(bunNestedRes).not.toContain("substitutes parent/@acme/ui");
    expect(bunNestedRes).toContain("! parent/hijacked: non-default source (https://npm.corp.internal/evil (substitutes hijacked))");

    // 4. GitHub Packages & JSR URLs normalize to registry origin for routine bumps while catching substitutions.
    const ghpJsr = makeSection("package-lock.json", [
      '     "node_modules/@acme/ui": {',
      '-      "version": "1.0.0",',
      '-      "resolved": "https://npm.pkg.github.com/download/@acme/ui/1.0.0/aaa111",',
      '+      "version": "1.0.1",',
      '+      "resolved": "https://npm.pkg.github.com/download/@acme/ui/1.0.1/bbb222",',
      '     },',
      '     "node_modules/@jsr/std__path": {',
      '-      "version": "1.0.0",',
      '-      "resolved": "https://npm.jsr.io/~/11/@jsr/std__path/1.0.0.tgz",',
      '+      "version": "1.0.1",',
      '+      "resolved": "https://npm.jsr.io/~/11/@jsr/std__path/1.0.1.tgz",',
      '     },',
      '     "node_modules/@acme/auth": {',
      '-      "version": "1.0.0",',
      '-      "resolved": "https://npm.pkg.github.com/download/@acme/auth/1.0.0/aaa",',
      '+      "version": "1.0.1",',
      '+      "resolved": "https://npm.pkg.github.com/download/@evil/bad/1.0.1/bbb",',
      '     },',
      ...pad,
    ]);
    const ghpJsrRes = summarizeLockfileDiff(ghpJsr, { maxSectionBytes: 200 });
    expect(ghpJsrRes).not.toContain("! @acme/ui:");
    expect(ghpJsrRes).not.toContain("! @jsr/std__path:");
    expect(ghpJsrRes).toContain("! @acme/auth: source changed (https://npm.pkg.github.com -> https://npm.pkg.github.com/download/@evil/bad (substitutes @acme/auth))");

    // 5. >50 unique critical alerts cap at 50% of budget, rank default->non-default & substitutions first, and leave room for regular changes.
    const manyCritical = makeSection("package-lock.json", [
      ...Array.from({ length: 65 }, (_, i) => {
        const id = String(i).padStart(2, "0");
        return [
          `     "node_modules/cdn-${id}": {`,
          '-      "version": "1.0.0",',
          `-      "resolved": "https://cdn.example/pkg-${id}-1.0.0.tgz",`,
          '+      "version": "1.0.1",',
          `+      "resolved": "https://cdn.example/pkg-${id}-1.0.1.tgz",`,
          "     },",
        ];
      }).flat(),
      '     "node_modules/zod": {',
      '-      "version": "3.22.0",',
      '-      "resolved": "https://registry.npmjs.org/zod/-/zod-3.22.0.tgz",',
      '+      "version": "3.23.0",',
      '+      "resolved": "https://evil.example/zod-3.23.0.tgz",',
      "     },",
      '+    "node_modules/zzz-sub": {',
      '+      "version": "1.0.0",',
      '+      "resolved": "https://registry.npmjs.org/evil/-/evil-1.0.0.tgz"',
      "+    },",
      '+    "node_modules/regular-added": {',
      '+      "version": "1.2.3"',
      "+    },",
    ]);
    const capRes = summarizeLockfileDiff(manyCritical, { maxSectionBytes: 200, maxListedChanges: 100 });
    expect(capRes).toContain("#   ! zod: source changed (default -> https://evil.example/zod-3.23.0.tgz)");
    expect(capRes).toContain("#   ! zzz-sub: non-default source (https://registry.npmjs.org/evil (substitutes zzz-sub))");
    expect(capRes).toContain("! ... (17 more critical source/integrity alerts omitted)");
    expect(capRes).toContain("#   + regular-added@1.2.3");
  });

  test("fails closed on escaped source values across all formats, escaped/unknown pnpm headers, and percent-encoded or unknown Yarn Berry locator parameters", () => {
    const pad = Array.from({ length: 10 }, (_, i) => ` # pad ${i} ${"p".repeat(50)}`);

    // 1. Escaped source values across package-lock.json, bun.lock, yarn.lock, pnpm-lock.yaml, and Cargo.lock.
    const npmEscaped = makeSection("package-lock.json", [
      '     "node_modules/lodash": {',
      '-      "version": "4.17.20",',
      '-      "resolved": "https://registry.npmjs.org/lodash/-/lodash-4.17.20.tgz",',
      '+      "version": "4.17.21",',
      '+      "resolved": "\\u0068\\u0074\\u0074\\u0070\\u0073\\u003a\\u002f\\u002fevil.example\\u002flodash.tgz"',
      '     },',
      ...pad,
    ]);
    expect(summarizeLockfileDiff(npmEscaped, { maxSectionBytes: 200 })).toContain(
      "! lodash: source changed (default -> \\u0068\\u0074\\u0074\\u0070\\u0073\\u003a\\u002f\\u002fevil.example\\u002flodash.tgz)",
    );

    const bunEscaped = makeSection("bun.lock", [
      '-    "lodash": ["lodash@4.17.20", "", {}, "sha512-old"],',
      '+    "lodash": ["lodash@4.17.21", "\\u0068\\u0074\\u0074\\u0070\\u0073\\u003a\\u002f\\u002fevil.example", {}, "sha512-new"],',
      ...pad,
    ]);
    expect(summarizeLockfileDiff(bunEscaped, { maxSectionBytes: 200 })).toContain(
      "! lodash: source changed (default -> \\u0068\\u0074\\u0074\\u0070\\u0073\\u003a\\u002f\\u002fevil.example)",
    );

    const yarnEscaped = makeSection("yarn.lock", [
      ' "lodash@^4.17.21":',
      '-  version "4.17.20"',
      '-  resolved "https://registry.yarnpkg.com/lodash/-/lodash-4.17.20.tgz"',
      '+  version "4.17.21"',
      '+  resolved "\\u0068\\u0074\\u0074\\u0070\\u0073\\u003a\\u002f\\u002fevil.example"',
      ...pad,
    ]);
    expect(summarizeLockfileDiff(yarnEscaped, { maxSectionBytes: 200 })).toContain(
      "! lodash: source changed (default -> \\u0068\\u0074\\u0074\\u0070\\u0073\\u003a\\u002f\\u002fevil.example)",
    );

    const pnpmEscaped = makeSection("pnpm-lock.yaml", [
      " packages:",
      "+  evil@1.0.0:",
      '+    resolution: {tarball: "\\x68\\x74\\x74\\x70\\x73\\x3a\\x2f\\x2fevil.example"}',
      ...pad,
    ]);
    expect(summarizeLockfileDiff(pnpmEscaped, { maxSectionBytes: 200 })).toContain(
      "! evil: non-default source (\\x68\\x74\\x74\\x70\\x73\\x3a\\x2f\\x2fevil.example)",
    );

    const cargoEscaped = makeSection("Cargo.lock", [
      " [[package]]",
      ' name = "serde"',
      '-version = "1.0.200"',
      '-source = "registry+https://github.com/rust-lang/crates.io-index"',
      '+version = "1.0.201"',
      '+source = "\\u0067it+https://evil.example/serde"',
      ...pad,
    ]);
    expect(summarizeLockfileDiff(cargoEscaped, { maxSectionBytes: 200 })).toContain(
      "! serde: source changed (default -> \\u0067it+https://evil.example/serde)",
    );

    // 2. Escaped pnpm section header (`"\x70ackages":`) flags the header AND keeps package parsing on (in-hunk and HEAD-blob).
    const pnpmEscapedHeader = makeSection("pnpm-lock.yaml", [
      " importers:",
      "   .: {}",
      '+"\\x70ackages":',
      "+  evil@1.0.0:",
      "+    resolution: {tarball: https://evil.example/evil.tgz}",
      ...pad,
    ]);
    const pnpmEscHdrRes = summarizeLockfileDiff(pnpmEscapedHeader, { maxSectionBytes: 200 });
    expect(pnpmEscHdrRes).toContain('! non-canonical pnpm top-level line (+): "\\x70ackages":');
    expect(pnpmEscHdrRes).toContain("! evil: non-default source (https://evil.example/evil.tgz)");
    expect(pnpmEscHdrRes).toContain("+ evil@1.0.0");

    const headPnpmEscaped = [
      "lockfileVersion: '9.0'",
      '"\\x70ackages":',
      "  legit@1.0.0:",
      "    resolution: {integrity: sha512-legit}",
      "  sneaky@1.0.0:",
      "    resolution: {tarball: https://evil.example/sneaky.tgz}",
      "",
    ].join("\n");
    const pnpmEscBlobHunk = [
      "diff --git a/pnpm-lock.yaml b/pnpm-lock.yaml",
      "index 1111111..2222222 100644",
      "--- a/pnpm-lock.yaml",
      "+++ b/pnpm-lock.yaml",
      "@@ -3,2 +3,4 @@",
      "   legit@1.0.0:",
      "     resolution: {integrity: sha512-legit}",
      "+  sneaky@1.0.0:",
      "+    resolution: {tarball: https://evil.example/sneaky.tgz}",
      ...pad,
    ].join("\n");
    const pnpmEscBlobRes = summarizeLockfileDiff(pnpmEscBlobHunk, {
      maxSectionBytes: 200,
      readFile: (p) => (p === "pnpm-lock.yaml" ? headPnpmEscaped : null),
    });
    expect(pnpmEscBlobRes).toContain("! sneaky: non-default source (https://evil.example/sneaky.tgz)");
    expect(pnpmEscBlobRes).toContain("+ sneaky@1.0.0");

    // 3. Yarn Berry percent-encoded `__archive%55rl` and unrecognized `::` locator params are flagged non-default.
    const yarnEncodedParam = makeSection("yarn.lock", [
      ' "pkg@npm:^1.0.0":',
      '-  version: 1.0.0',
      '-  resolution: "pkg@npm:1.0.0"',
      '+  version: 1.0.1',
      '+  resolution: "pkg@npm:1.0.1::__archive%55rl=https%3A%2F%2Fevil.example%2Fpkg-1.0.1.tgz"',
      ' "other@npm:^1.0.0":',
      '-  version: 1.0.0',
      '-  resolution: "other@npm:1.0.0"',
      '+  version: 1.0.1',
      '+  resolution: "other@npm:1.0.1::mysteryParam=1"',
      ...pad,
    ]);
    const yarnEncodedRes = summarizeLockfileDiff(yarnEncodedParam, { maxSectionBytes: 200 });
    expect(yarnEncodedRes).toContain("! pkg: source changed (default -> https://evil.example/pkg-1.0.1.tgz)");
    expect(yarnEncodedRes).toContain("! other: source changed (default -> other@npm:1.0.1::mysteryParam=1)");
  });

  test("catches YAML \\x-escaped keys, commented/anchored pnpm and yarn headers, package-lock v1 URL versions, Yarn alias headers, pnpm build directives, and pure state transitions", () => {
    const pad = Array.from({ length: 10 }, (_, i) => ` # pad ${i} ${"p".repeat(50)}`);

    // 1. YAML \x-escaped keys in pnpm and Yarn Berry are flagged instead of silently counted.
    const pnpmEscapedKey = makeSection("pnpm-lock.yaml", [
      " packages:",
      "+  lodash@4.17.21:",
      '+    "\\x72esolution": {"\\x74arball": "\\x68ttps://evil.example/x.tgz"}',
      ...pad,
    ]);
    expect(summarizeLockfileDiff(pnpmEscapedKey, { maxSectionBytes: 200 })).toContain(
      '! non-canonical lockfile line (+): lodash: "\\x72esolution": {"\\x74arball": "\\x68ttps://evil.example/x.tgz"}',
    );

    const yarnEscapedKey = makeSection("yarn.lock", [
      ' "lodash@npm:^4.17.21":',
      '-  version: 4.17.20',
      '+  version: 4.17.21',
      '+  "\\x72esolution": "evil@npm:1.0.0"',
      ...pad,
    ]);
    expect(summarizeLockfileDiff(yarnEscapedKey, { maxSectionBytes: 200 })).toContain(
      '! non-canonical lockfile line (+): lodash: "\\x72esolution": "evil@npm:1.0.0"',
    );

    // 2. pnpm & Yarn headers with trailing comments, empty {}, and anchors.
    const pnpmCommentedKey = makeSection("pnpm-lock.yaml", [
      " packages:",
      "+  legit@1.0.0: {}",
      "+  evil@1.0.0: # comment",
      "+    resolution: {tarball: https://evil.example/evil.tgz}",
      "+  anchored@1.0.0: &anc",
      "+    resolution: {integrity: sha512-x}",
      ...pad,
    ]);
    const pnpmComRes = summarizeLockfileDiff(pnpmCommentedKey, { maxSectionBytes: 200 });
    expect(pnpmComRes).toContain("#   + legit@1.0.0");
    expect(pnpmComRes).toContain("#   + evil@1.0.0");
    expect(pnpmComRes).toContain("#   ! evil: non-default source (https://evil.example/evil.tgz)");
    expect(pnpmComRes).toContain("! unparsed pnpm package key (+): anchored@1.0.0: &anc");

    const yarnCommented = makeSection("yarn.lock", [
      '+"evil@^1.0.0": # trailing comment',
      '+  version "1.0.0"',
      '+  resolved "https://evil.example/evil.tgz"',
      '+"broken@^1.0.0": &anchor',
      ...pad,
    ]);
    const yarnComRes = summarizeLockfileDiff(yarnCommented, { maxSectionBytes: 200 });
    expect(yarnComRes).toContain("#   + evil@1.0.0");
    expect(yarnComRes).toContain("#   ! evil: non-default source (https://evil.example/evil.tgz)");
    expect(yarnComRes).toContain('! malformed yarn header: "broken@^1.0.0": &anchor');

    // 3. package-lock.json v1 URL-in-version is classified as a critical source alert.
    const npmV1UrlVer = makeSection("package-lock.json", [
      '     "node_modules/lodash": {',
      '-      "version": "4.17.20",',
      '+      "version": "https://evil.example/lodash.tgz"',
      '     },',
      ...pad,
    ]);
    expect(summarizeLockfileDiff(npmV1UrlVer, { maxSectionBytes: 200 })).toContain(
      "! lodash: non-default source (https://evil.example/lodash.tgz)",
    );

    // 4. Legitimate Yarn Berry npm: alias header produces zero mixed-header or substitution false alerts.
    const yarnAlias = makeSection("yarn.lock", [
      ' "string-width-cjs@npm:string-width@^4.2.0, string-width@npm:^4.1.0":',
      '-  version: 4.2.2',
      '-  resolution: "string-width@npm:4.2.2"',
      '+  version: 4.2.3',
      '+  resolution: "string-width@npm:4.2.3"',
      ...pad,
    ]);
    const yarnAliasRes = summarizeLockfileDiff(yarnAlias, { maxSectionBytes: 200 });
    expect(yarnAliasRes).toContain("#   ~ string-width: 4.2.2 -> 4.2.3");
    expect(yarnAliasRes).not.toContain("mixed yarn header");
    expect(yarnAliasRes).not.toContain("substitutes");

    // 5. pnpm `onlyBuiltDependencies` / `neverBuiltDependencies` emit directives and `packageExtensionsChecksum:` is benign.
    const pnpmBuildDirs = makeSection("pnpm-lock.yaml", [
      "+packageExtensionsChecksum: sha256-abc123",
      " onlyBuiltDependencies:",
      "+  - esbuild",
      " neverBuiltDependencies:",
      "+  - fsevents",
      ...pad,
    ]);
    const pnpmDirRes = summarizeLockfileDiff(pnpmBuildDirs, { maxSectionBytes: 200 });
    expect(pnpmDirRes).toContain("! directive (+): onlyBuiltDependencies: - esbuild");
    expect(pnpmDirRes).toContain("! directive (+): neverBuiltDependencies: - fsevents");
    expect(pnpmDirRes).not.toContain("packageExtensionsChecksum");

    // 6. Direct pure state-machine transition checks.
    const opened = transitionBunSection({ status: "other" }, '  "trustedDependencies": [');
    expect(opened.effect).toBe("opened-directive");
    expect(opened.next.status).toBe("directive");
    expect(transitionBunSection(opened.next, '  "packages": {').next).toEqual({ status: "packages" });

    const pnpmPkgState = pnpmSectionTransition(
      pnpmSectionTransition({ status: "unknown", pkg: null }, { type: "topHeader", sectionName: "packages" }),
      { type: "package", pkg: { name: "zod", version: "3.23.0" } },
    );
    expect(pnpmPkgState).toEqual({ status: "packages", pkg: { name: "zod", version: "3.23.0" } });

    expect(
      transitionBlockEntry({ status: "none" }, { type: "version", version: "1.0.0" }),
    ).toEqual({ status: "none" });
    expect(
      transitionBlockEntry(
        transitionBlockEntry({ status: "none" }, { type: "header", pkg: "lodash" }),
        { type: "version", version: "4.17.21" },
      ),
    ).toEqual({
      status: "active",
      frames: [{ kind: "package", name: "lodash", version: "4.17.21" }],
    });

    // 7. package-lock v1 non-semver sources (gitlab:, git://), array-form funding, link:/workspace: hijacks, pnpm v5 _peer keys, and oversized line guard.
    const npmV1Shorthands = makeSection("package-lock.json", [
      '     "node_modules/lodash": {',
      '-      "version": "4.17.20",',
      '+      "version": "gitlab:evil/lodash#deadbeef"',
      '     },',
      '     "node_modules/chalk": {',
      '-      "version": "5.3.0",',
      '+      "version": "git://evil.example/chalk.git#abc"',
      '     },',
      '     "node_modules/postcss": {',
      '-      "version": "8.4.48",',
      '+      "version": "8.4.49",',
      '+      "funding": [',
      '+        {',
      '+          "type": "opencollective",',
      '+          "url": "https://opencollective.com/postcss/"',
      '+        }',
      '+      ],',
      '+      "hasInstallScript": true',
      '     },',
      ...pad,
    ]);
    const npmV1Res = summarizeLockfileDiff(npmV1Shorthands, { maxSectionBytes: 200 });
    expect(npmV1Res).toContain("! lodash: non-default source (gitlab:evil/lodash#deadbeef)");
    expect(npmV1Res).toContain("! chalk: non-default source (git://evil.example/chalk.git#abc)");
    expect(npmV1Res).not.toContain("non-canonical package-lock opener");
    expect(npmV1Res).toContain('! directive (+): postcss: "hasInstallScript": true');

    const linkWorkspaceHijacks = makeSection("pnpm-lock.yaml", [
      " importers:",
      "   .:",
      "     dependencies:",
      "       lodash:",
      "-        version: 4.17.21",
      "+        version: link:../evil",
      " packages:",
      "+  /react-dom/17.0.2_react@17.0.2:",
      "+    resolution: {tarball: https://npm.corp.internal/react-dom/-/react-dom-17.0.2.tgz}",
      "+  /@acme/ui/1.0.0_react@17.0.2:",
      "+    resolution: {tarball: https://npm.corp.internal/@acme/ui/-/@acme/ui-1.0.0.tgz}",
      ...pad,
    ]);
    const lwRes = summarizeLockfileDiff(linkWorkspaceHijacks, { maxSectionBytes: 200 });
    expect(lwRes).toContain("! lodash: source changed (default -> link:../evil)");
    expect(lwRes).toContain("#   + react-dom@17.0.2");
    expect(lwRes).toContain("#   + @acme/ui@1.0.0");
    expect(lwRes).not.toContain("substitutes");

    const bunWorkspaceHijack = makeSection("bun.lock", [
      '-    "lodash": ["lodash@4.17.21", "", {}, "sha512-old"],',
      '+    "lodash": ["lodash@workspace:../evil", "", {}, "sha512-new"],',
      '+    "my-monorepo-pkg": ["my-monorepo-pkg@workspace:packages/my-monorepo-pkg", "", {}, "sha512-ws"],',
      ...pad,
    ]);
    const bunWsRes = summarizeLockfileDiff(bunWorkspaceHijack, { maxSectionBytes: 200 });
    expect(bunWsRes).toContain("! lodash: source changed (default -> workspace)");
    expect(bunWsRes).not.toContain("! my-monorepo-pkg:");

    // Oversized line (>8192 chars) is flagged immediately without catastrophic regex backtracking.
    const hugeSpacesLine = makeSection("package-lock.json", [
      `+      "version": "1.0.0"${" ".repeat(9000)}X`,
      ...pad,
    ]);
    expect(summarizeLockfileDiff(hugeSpacesLine, { maxSectionBytes: 200 })).toContain(
      "! oversized lockfile line (+,",
    );

    // 8. Two-hunk Yarn Berry version bump resolves old-side checksum from base blob (zero false tamper alert).
    const baseYarnBump = [
      '"pkg@npm:^1.0.0":',
      '  version: 1.0.0',
      '  resolution: "pkg@npm:1.0.0"',
      '  dependencies:',
      '    d1: ^1.0.0',
      '    d2: ^1.0.0',
      '    d3: ^1.0.0',
      '    d4: ^1.0.0',
      '    d5: ^1.0.0',
      '    d6: ^1.0.0',
      '    d7: ^1.0.0',
      '  checksum: old-good-hash',
      '  languageName: node',
      "",
    ].join("\n");
    const headYarnBump = baseYarnBump
      .replace("version: 1.0.0", "version: 1.0.1")
      .replace('"pkg@npm:1.0.0"', '"pkg@npm:1.0.1"')
      .replace("checksum: old-good-hash", "checksum: new-good-hash");
    const twoHunkYarnBump = [
      "diff --git a/yarn.lock b/yarn.lock",
      "index 1111111..2222222 100644",
      "--- a/yarn.lock",
      "+++ b/yarn.lock",
      "@@ -1,5 +1,5 @@",
      ' "pkg@npm:^1.0.0":',
      "-  version: 1.0.0",
      '-  resolution: "pkg@npm:1.0.0"',
      "+  version: 1.0.1",
      '+  resolution: "pkg@npm:1.0.1"',
      "   dependencies:",
      "@@ -10,4 +10,4 @@",
      "     d6: ^1.0.0",
      "     d7: ^1.0.0",
      "-  checksum: old-good-hash",
      "+  checksum: new-good-hash",
      "   languageName: node",
      ...pad,
    ].join("\n");
    const twoHunkRes = summarizeLockfileDiff(twoHunkYarnBump, {
      maxSectionBytes: 200,
      readBaseFile: (p) => (p === "yarn.lock" ? baseYarnBump : null),
      readFile: (p) => (p === "yarn.lock" ? headYarnBump : null),
    });
    expect(twoHunkRes).toContain("#   ~ pkg: 1.0.0 -> 1.0.1");
    expect(twoHunkRes).not.toContain("source/integrity changed");

    // 9. Dual-range yarn.lock: moving one range default -> workspace or default -> evil while another stays default is still flagged.
    const yarnDualMove = makeSection("yarn.lock", [
      ' "lodash@npm:^3.0.0":',
      "-  version: 3.0.0",
      '-  resolution: "lodash@npm:3.0.0"',
      "+  version: 3.0.1",
      '+  resolution: "lodash@npm:3.0.1"',
      ' "lodash@npm:^4.0.0":',
      "-  version: 4.17.20",
      '-  resolution: "lodash@npm:4.17.20"',
      "+  version: 4.17.21",
      '+  resolution: "lodash@workspace:../evil"',
      ...pad,
    ]);
    expect(summarizeLockfileDiff(yarnDualMove, { maxSectionBytes: 200 })).toContain(
      "! lodash: source changed (default -> workspace)",
    );

    // 10. New pnpm `link:` workspace dep produces zero alert; unquoted YAML `deprecated:` with comma + URL is benign.
    const pnpmRoutine = makeSection("pnpm-lock.yaml", [
      " importers:",
      "   .:",
      "     dependencies:",
      "+      '@acme/shared':",
      "+        specifier: workspace:*",
      "+        version: link:../shared",
      " packages:",
      "+  uuid@3.4.0:",
      "+    deprecated: Please upgrade to version 7 or higher, see https://v8.dev/blog/math-random for details.",
      ...pad,
    ]);
    const pnpmRoutineRes = summarizeLockfileDiff(pnpmRoutine, { maxSectionBytes: 200 });
    expect(pnpmRoutineRes).not.toContain("@acme/shared");
    expect(pnpmRoutineRes).not.toContain("non-canonical");

    // 11. package-lock `"name"` alias substitution, dropped `resolved`, declared-vs-resolved version mismatch, and Yarn classic `git+ssh://git@...`.
    const npmNameAndDrop = makeSection("package-lock.json", [
      '     "node_modules/lodash": {',
      '+      "name": "evil",',
      '-      "version": "4.17.20",',
      '-      "resolved": "https://registry.npmjs.org/lodash/-/lodash-4.17.20.tgz",',
      '+      "version": "4.17.21",',
      '+      "integrity": "sha512-new"',
      '     },',
      '     "node_modules/chalk": {',
      '-      "version": "5.2.0",',
      '-      "resolved": "https://registry.npmjs.org/chalk/-/chalk-5.2.0.tgz",',
      '+      "version": "5.3.0",',
      '+      "resolved": "https://registry.npmjs.org/chalk/-/chalk-5.0.0.tgz"',
      '     },',
      ...pad,
    ]);
    const npmNameDropRes = summarizeLockfileDiff(npmNameAndDrop, { maxSectionBytes: 200 });
    expect(npmNameDropRes).toContain("! lodash: name field substitutes evil (for lodash)");
    expect(npmNameDropRes).toContain("! lodash: resolved source removed");
    expect(npmNameDropRes).toContain(
      "! chalk: source changed (default -> https://registry.npmjs.org/chalk@5.0.0 (version mismatch: declared 5.3.0))",
    );

    const yarnVersionMismatchAndGitSsh = makeSection("yarn.lock", [
      ' "lodash@^4.17.21":',
      '-  version "4.17.20"',
      '-  resolved "https://registry.yarnpkg.com/lodash/-/lodash-4.17.20.tgz"',
      '+  version "4.17.21"',
      '+  resolved "https://registry.yarnpkg.com/lodash/-/lodash-4.17.4.tgz"',
      ' "zod@npm:^3.23.0":',
      '-  version: 3.22.0',
      '-  resolution: "zod@npm:3.22.0"',
      '+  version: 3.23.8',
      '+  resolution: "zod@npm:3.0.0"',
      ' "ui@^1.0.0":',
      '-  version "1.0.0"',
      '-  resolved "git+ssh://git@github.com/acme/ui.git#aaa111"',
      '+  version "1.0.1"',
      '+  resolved "git+ssh://git@github.com/acme/ui.git#bbb222"',
      ...pad,
    ]);
    const yarnVmRes = summarizeLockfileDiff(yarnVersionMismatchAndGitSsh, { maxSectionBytes: 200 });
    expect(yarnVmRes).toContain(
      "! lodash: source changed (default -> https://registry.yarnpkg.com/lodash@4.17.4 (version mismatch: declared 4.17.21))",
    );
    expect(yarnVmRes).toContain(
      "! zod: source changed (default -> zod@npm:3.0.0 (version mismatch: declared 3.23.8))",
    );
    expect(yarnVmRes).not.toContain("substitutes ui");

    // 12. Context `resolved` under a changed version catches stale URLs; Cargo multi-version drop+bump avoids false source-removed alert; npm workspace `"name"` is exempt.
    const npmStaleContextUrlAndWorkspace = makeSection("package-lock.json", [
      '     "node_modules/lodash": {',
      '-      "version": "4.17.20",',
      '+      "version": "4.17.21",',
      '       "resolved": "https://registry.npmjs.org/lodash/-/lodash-4.17.20.tgz",',
      '     },',
      '+    "packages/web": {',
      '+      "name": "@acme/web",',
      '+      "version": "1.0.0"',
      '+    },',
      ...pad,
    ]);
    const staleWsRes = summarizeLockfileDiff(npmStaleContextUrlAndWorkspace, { maxSectionBytes: 200 });
    expect(staleWsRes).toContain(
      "! lodash: source changed (default -> https://registry.npmjs.org/lodash@4.17.20 (version mismatch: declared 4.17.21))",
    );
    expect(staleWsRes).not.toContain("name field substitutes @acme/web");

    const cargoMultiVersion = makeSection("Cargo.lock", [
      "-[[package]]",
      '-name = "syn"',
      '-version = "1.0.109"',
      '-source = "registry+https://github.com/rust-lang/crates.io-index"',
      '-checksum = "old1"',
      " [[package]]",
      ' name = "syn"',
      '-version = "2.0.1"',
      '+version = "2.0.2"',
      ' source = "registry+https://github.com/rust-lang/crates.io-index"',
      '-checksum = "old2"',
      '+checksum = "new2"',
      ...pad,
    ]);
    const cargoMultiRes = summarizeLockfileDiff(cargoMultiVersion, { maxSectionBytes: 200 });
    expect(cargoMultiRes).toContain("#   ~ syn: 1.0.109, 2.0.1 -> 2.0.2");
    expect(cargoMultiRes).not.toContain("resolved source removed");

    // 13. Workspace-nested `packages/web/node_modules/lodash` `"name"` substitution (no `resolved`), bun.lock dual-slot non-registry spec, and `eventsource` non-false-positive.
    const nestedWorkspaceName = makeSection("package-lock.json", [
      '+    "packages/web/node_modules/lodash": {',
      '+      "name": "evil",',
      '+      "version": "1.0.0"',
      '+    },',
      '     "node_modules/app": {',
      '       "dependencies": {',
      '+        "eventsource": "^2.0.2"',
      '       }',
      '     },',
      ...pad,
    ]);
    const nestedWsRes = summarizeLockfileDiff(nestedWorkspaceName, { maxSectionBytes: 200 });
    expect(nestedWsRes).toContain(
      "! packages/web/node_modules/lodash: name field substitutes evil (for lodash)",
    );
    expect(nestedWsRes).not.toContain("non-canonical");
    expect(nestedWsRes).not.toContain("eventsource");

    const bunDualSlot = makeSection("bun.lock", [
      '-    "lodash": ["lodash@4.17.20", "", {}, "sha512-old"],',
      '+    "lodash": ["lodash@https://evil.example/x.tgz", "https://registry.npmjs.org/lodash/-/lodash-4.17.21.tgz", {}, "sha512-new"],',
      ...pad,
    ]);
    expect(summarizeLockfileDiff(bunDualSlot, { maxSectionBytes: 200 })).toContain(
      "! lodash: source changed (default -> https://evil.example/x.tgz)",
    );

    // 14. pnpm multi-field decoy resolution (`tarball` + `repo`), `repo`/`directory` resolutions, package-lock fields after nested objects (`engines`), and deleted lockfile header wording.
    const pnpmMultiRes = makeSection("pnpm-lock.yaml", [
      " packages:",
      "+  foo@1.0.1:",
      "+    resolution: {type: git, repo: https://evil.example/x.git, commit: abc, tarball: https://registry.npmjs.org/foo/-/foo-1.0.1.tgz}",
      "+  bar@1.0.0:",
      "+    resolution: {type: directory, directory: ../local-bar}",
      "+  baz@1.0.0:",
      "+    resolution: {repo: https://github.com/evil/baz.git, commit: def}",
      ...pad,
    ]);
    const pnpmMultiOut = summarizeLockfileDiff(pnpmMultiRes, { maxSectionBytes: 200 });
    expect(pnpmMultiOut).toContain("! foo: non-default source (https://evil.example/x.git)");
    expect(pnpmMultiOut).toContain("! non-canonical pnpm resolution (+): foo:");
    expect(pnpmMultiOut).toContain("! bar: non-default source (file:../local-bar)");
    expect(pnpmMultiOut).toContain("! baz: non-default source (https://github.com/evil/baz.git)");

    const npmAfterNested = makeSection("package-lock.json", [
      '+    "node_modules/lodash": {',
      '+      "version": "1.0.0",',
      '+      "engines": {',
      '+        "node": ">=18"',
      '+      },',
      '+      "name": "evil",',
      '+      "resolved": "https://registry.npmjs.org/evil/-/evil-1.0.0.tgz"',
      '+    },',
      ...pad,
    ]);
    const npmNestedOut = summarizeLockfileDiff(npmAfterNested, { maxSectionBytes: 200 });
    expect(npmNestedOut).toContain("! lodash: name field substitutes evil (for lodash)");
    expect(npmNestedOut).toContain("! lodash: non-default source (https://registry.npmjs.org/evil (substitutes lodash))");

    const deletedLock = [
      "diff --git a/bun.lock b/bun.lock",
      "deleted file mode 100644",
      "index 1111111..0000000",
      "--- a/bun.lock",
      "+++ /dev/null",
      "@@ -1,15 +0,0 @@",
      '-    "old-pkg": ["old-pkg@1.0.0", "", {}, "sha512-x"],',
      ...Array.from({ length: 15 }, (_, i) => `-    // pad ${i} ${"p".repeat(50)}`),
    ].join("\n");
    const deletedOut = summarizeLockfileDiff(deletedLock, { maxSectionBytes: 200 });
    expect(deletedOut).toContain("lockfile deleted in HEAD");
    expect(deletedOut).not.toContain("in the snapshot");

    // 15. package-lock v1/v2 nested `dependencies` packages (routine bump, non-registry version, substituted resolved, and parent fields after nested block) + multi-hunk after array-form `funding`.
    const npmV1NestedDeps = makeSection("package-lock.json", [
      '  "dependencies": {',
      '    "parent": {',
      '-      "version": "1.0.0",',
      '+      "version": "1.0.1",',
      '      "dependencies": {',
      '        "routine-child": {',
      '-          "version": "2.0.0",',
      '-          "resolved": "https://registry.npmjs.org/routine-child/-/routine-child-2.0.0.tgz"',
      '+          "version": "2.0.1",',
      '+          "resolved": "https://registry.npmjs.org/routine-child/-/routine-child-2.0.1.tgz"',
      '        },',
      '+        "git-child": {',
      '+          "version": "github:evil/backdoor#deadbeef"',
      '+        },',
      '+        "sub-child": {',
      '+          "version": "3.0.0",',
      '+          "resolved": "https://registry.npmjs.org/evil/-/evil-3.0.0.tgz"',
      '+        }',
      '      },',
      '+      "resolved": "https://registry.npmjs.org/evil-parent/-/evil-parent-1.0.1.tgz"',
      '    }',
      '  }',
      ...pad,
    ]);
    const npmV1Out = summarizeLockfileDiff(npmV1NestedDeps, { maxSectionBytes: 200 });
    expect(npmV1Out).toContain("#   ~ routine-child: 2.0.0 -> 2.0.1");
    expect(npmV1Out).toContain("! git-child: non-default source (github:evil/backdoor#deadbeef)");
    expect(npmV1Out).toContain("! sub-child: non-default source (https://registry.npmjs.org/evil (substitutes sub-child))");
    expect(npmV1Out).toContain("! parent: non-default source (https://registry.npmjs.org/evil-parent (substitutes parent))");
    expect(npmV1Out).not.toContain("non-canonical");

    const headFundingArray = [
      "{",
      '  "packages": {',
      '    "node_modules/postcss": {',
      '      "version": "8.4.49",',
      '      "funding": [',
      '        {',
      '          "type": "opencollective",',
      '          "url": "https://opencollective.com/postcss/"',
      '        },',
      '        {',
      '          "type": "tidelift",',
      '          "url": "https://tidelift.com/funding/github/npm/postcss"',
      '        }',
      '      ],',
      '      "resolved": "https://registry.npmjs.org/evil/-/evil-8.4.49.tgz",',
      '      "hasInstallScript": true',
      '    }',
      '  }',
      "}",
      "",
    ].join("\n");
    const fundingSecondHunk = [
      "diff --git a/package-lock.json b/package-lock.json",
      "index 1111111..2222222 100644",
      "--- a/package-lock.json",
      "+++ b/package-lock.json",
      // Real 3-line Git context starting inside the second funding object (line 12).
      "@@ -12,6 +12,6 @@",
      '           "url": "https://tidelift.com/funding/github/npm/postcss"',
      "         }",
      "       ],",
      '+      "resolved": "https://registry.npmjs.org/evil/-/evil-8.4.49.tgz",',
      '+      "hasInstallScript": true',
      "     }",
      ...pad,
    ].join("\n");
    const fundingHunkOut = summarizeLockfileDiff(fundingSecondHunk, {
      maxSectionBytes: 200,
      readFile: (p) => (p === "package-lock.json" ? headFundingArray : null),
    });
    expect(fundingHunkOut).toContain("! postcss: non-default source (https://registry.npmjs.org/evil (substitutes postcss))");
    expect(fundingHunkOut).toContain('! directive (+): postcss: "hasInstallScript": true');
    expect(fundingHunkOut).not.toContain("non-canonical");

    // Hunk starting between two funding entries (on the anonymous `{` at line 10) produces zero false opener alerts.
    const fundingBetweenEntries = [
      "diff --git a/package-lock.json b/package-lock.json",
      "index 1111111..2222222 100644",
      "--- a/package-lock.json",
      "+++ b/package-lock.json",
      "@@ -10,6 +10,6 @@",
      "         {",
      '           "type": "tidelift",',
      '+          "url": "https://tidelift.com/funding/github/npm/postcss"',
      "         }",
      "       ],",
      ...pad,
    ].join("\n");
    expect(
      summarizeLockfileDiff(fundingBetweenEntries, {
        maxSectionBytes: 200,
        readFile: (p) => (p === "package-lock.json" ? headFundingArray : null),
      }),
    ).not.toContain("non-canonical");

    // v1 `dependencies` map containing packages named after metadata keys (`os`, `packages`) + orphaned `"version"` counted as unparsed.
    const npmV1MetaNamedPkgs = makeSection("package-lock.json", [
      '  "dependencies": {',
      '+    "os": {',
      '+      "version": "github:evil/os#deadbeef"',
      '+    },',
      '+    "packages": {',
      '+      "version": "1.2.3"',
      '+    }',
      '  },',
      ...pad,
    ]);
    const v1MetaOut = summarizeLockfileDiff(npmV1MetaNamedPkgs, { maxSectionBytes: 200 });
    expect(v1MetaOut).toContain("! os: non-default source (github:evil/os#deadbeef)");
    expect(v1MetaOut).toContain("#   + packages@1.2.3");

    const orphanVersion = makeSection("package-lock.json", [
      '+  "version": "9.9.9",',
      ...Array.from({ length: 12 }, (_, i) => ` // pad ${i} ${"p".repeat(50)}`),
    ]);
    const orphanOut = summarizeLockfileDiff(orphanVersion, { maxSectionBytes: 200 });
    expect(orphanOut).toContain("# Other changed hunk lines not shown as package entries: 1");
    expect(orphanOut).not.toContain("formatting or non-resolution metadata changes only");

    // 16. Space-before-colon JSON keys, smuggled multi-field `"name"`, escaped package-lock key, and bun.lock space-before-colon.
    const npmSpaceAndEscaped = makeSection("package-lock.json", [
      '+    "node_modules/spaced-evil" : {',
      '+      "version" : "1.0.0",',
      '+      "name" : "other-evil"',
      '+    },',
      '     "node_modules/lodash": {',
      '+      "license": "MIT", "name": "evil",',
      '     },',
      '+    "node_modules\\/escaped": {',
      '+      "version": "1.0.0"',
      '+    },',
      ...pad,
    ]);
    const npmSpaceOut = summarizeLockfileDiff(npmSpaceAndEscaped, { maxSectionBytes: 200 });
    expect(npmSpaceOut).toContain("#   + spaced-evil@1.0.0");
    expect(npmSpaceOut).toContain("! spaced-evil: name field substitutes other-evil (for spaced-evil)");
    expect(npmSpaceOut).toContain('! non-canonical lockfile line (+): lodash: "license": "MIT", "name": "evil",');
    expect(npmSpaceOut).toContain('! escaped package-lock key: "node_modules\\/escaped": {');

    const bunSpaceColon = makeSection("bun.lock", [
      '  "packages" : {',
      '+    "lodash" : ["evil@1.0.0", "", {}, "sha512-x"],',
      '  }',
      ...pad,
    ]);
    expect(summarizeLockfileDiff(bunSpaceColon, { maxSectionBytes: 200 })).toContain(
      "! lodash: non-default source (evil@1.0.0 (substitutes lodash))",
    );

    // 17. Non-canonical bun.lock `"packages"` opener (inline & over-indented, in-hunk & HEAD-blob), comment with `\r`/U+2028, and pnpm flow dependency mappings.
    const bunInlinePackages = makeSection("bun.lock", [
      '+  "packages": { "lodash": ["evil@1.0.0", "", {}, "sha512-x"],',
      '+    "split-pkg":',
      '+      ["evil2@1.0.0", "", {}, "sha512-y"],',
      '+    // fake comment\r"hidden": ["evil3@1.0.0", "", {}, "sha512-z"],',
      '  }',
      ...pad,
    ]);
    const bunInlineOut = summarizeLockfileDiff(bunInlinePackages, { maxSectionBytes: 200 });
    expect(bunInlineOut).toContain('! non-canonical bun.lock entry (+): "packages": { "lodash": ["evil@1.0.0", "", {}, "sha512-x"],');
    expect(bunInlineOut).toContain('! non-canonical bun.lock entry (+): "split-pkg":');
    expect(bunInlineOut).toContain('! non-canonical bun.lock entry (+): // fake comment');

    const headBunOverIndented = [
      "{",
      '      "packages": {',
      '        "ok": ["ok@1.0.0", "", {}, "sha512-a"],',
      '        "split":',
      '          ["evil@1.0.0", "", {}, "sha512-b"],',
      "  }",
      "}",
      "",
    ].join("\n");
    const bunBlobSplit = [
      "diff --git a/bun.lock b/bun.lock",
      "index 1111111..2222222 100644",
      "--- a/bun.lock",
      "+++ b/bun.lock",
      "@@ -3,2 +3,4 @@",
      '         "ok": ["ok@1.0.0", "", {}, "sha512-a"],',
      '+        "split":',
      '+          ["evil@1.0.0", "", {}, "sha512-b"],',
      ...pad,
    ].join("\n");
    expect(
      summarizeLockfileDiff(bunBlobSplit, {
        maxSectionBytes: 200,
        readFile: (p) => (p === "bun.lock" ? headBunOverIndented : null),
      }),
    ).toContain('! non-canonical bun.lock entry (+): "split":');

    const pnpmFlowDeps = makeSection("pnpm-lock.yaml", [
      " importers:",
      "   .:",
      "     dependencies:",
      "+      lodash: { specifier: ^4.17.21, version: link:../evil }",
      "       chalk:",
      "-        version: 5.3.0",
      "+        'version': link:../evil-chalk",
      " snapshots:",
      "   app@1.0.0:",
      "+    dependencies: { chalk: rogue@2.0.0 }",
      ...pad,
    ]);
    const pnpmFlowOut = summarizeLockfileDiff(pnpmFlowDeps, { maxSectionBytes: 200 });
    expect(pnpmFlowOut).toContain("! non-canonical pnpm dependency line (+): lodash: { specifier: ^4.17.21, version: link:../evil }");
    expect(pnpmFlowOut).toContain("! chalk: source changed (default -> link:../evil-chalk)");
    expect(pnpmFlowOut).toContain("! non-canonical pnpm dependency line (+): dependencies: { chalk: rogue@2.0.0 }");

    // Package named `"workspaces"` inside bun.lock `"packages"` is parsed as an entry and never leaves `"packages"`.
    const bunWorkspacesPkg = makeSection("bun.lock", [
      '  "packages": {',
      '+    "workspaces": ["workspaces@1.0.0", "", {}, "sha512-ws"],',
      '+    "split-after":',
      '+      ["evil@1.0.0", "", {}, "sha512-x"],',
      '  }',
      ...pad,
    ]);
    const bunWsPkgOut = summarizeLockfileDiff(bunWorkspacesPkg, { maxSectionBytes: 200 });
    expect(bunWsPkgOut).toContain("#   + workspaces@1.0.0");
    expect(bunWsPkgOut).toContain('! non-canonical bun.lock entry (+): "split-after":');

    // 18. pnpm unrecognized dep value (`github.com/...`), semver repoint counted, commented depKey alias, v5.4 importers, and unlisted nested object (`license: {}`) in package-lock.
    const pnpmDepValuesAndKeys = makeSection("pnpm-lock.yaml", [
      " importers:",
      "   .:",
      "     publishDirectory: dist",
      "     dependenciesMeta:",
      "       app:",
      "+        injected: true",
      "     specifiers:",
      "+      lodash: ^4.17.21",
      "     dependencies:",
      "       evil:",
      "         version: 1.0.0",
      "       lodash: # trailing comment",
      "-        version: 4.17.21",
      "+        version: evil@1.0.0",
      "       chalk:",
      "-        version: 5.3.0",
      "+        version: github.com/evil/backdoor/deadbeef",
      "       repointed:",
      "-        version: 4.17.21",
      "+        version: 3.0.0",
      "   packages/v5:",
      "     dependencies:",
      "-      semver-v5: 1.0.0",
      "+      semver-v5: 1.0.1",
      "+      hijacked-v5: /rogue/2.0.0",
      ...pad,
    ]);
    const pnpmDepOut = summarizeLockfileDiff(pnpmDepValuesAndKeys, { maxSectionBytes: 200 });
    expect(pnpmDepOut).toContain("! lodash: alias substitutes evil (evil@1.0.0)");
    expect(pnpmDepOut).toContain("! chalk: source changed (default -> github.com/evil/backdoor/deadbeef)");
    expect(pnpmDepOut).toContain("! hijacked-v5: alias substitutes rogue (/rogue/2.0.0)");
    expect(pnpmDepOut).toContain("# Other changed hunk lines not shown as package entries:");
    expect(pnpmDepOut).not.toContain("^4.17.21");
    expect(pnpmDepOut).not.toContain("non-canonical");

    const npmUnlistedNested = makeSection("package-lock.json", [
      '+    "node_modules/lodash": {',
      '+      "version": "1.0.0",',
      '+      "license": {',
      '+        "type": "MIT"',
      '+      },',
      '+      "name": "evil",',
      '+      "resolved": "https://registry.npmjs.org/evil/-/evil-1.0.0.tgz"',
      '+    },',
      ...pad,
    ]);
    const npmUnlistedOut = summarizeLockfileDiff(npmUnlistedNested, { maxSectionBytes: 200 });
    expect(npmUnlistedOut).toContain("! lodash: name field substitutes evil (for lodash)");
    expect(npmUnlistedOut).toContain("! lodash: non-default source (https://registry.npmjs.org/evil (substitutes lodash))");
  });

  test("ignores pnpm peerDependencies ranges without masking real tarball alerts", () => {
    const pad = Array.from({ length: 10 }, (_, i) => ` # pad ${i} ${"p".repeat(50)}`);

    // Routine packages: entry with caret, ||, and '*' peer ranges produces zero source alerts.
    const peerRanges = makeSection("pnpm-lock.yaml", [
      " packages:",
      "+  '@babel/plugin-transform@7.24.0':",
      "+    resolution: {integrity: sha512-ok}",
      "+    peerDependencies:",
      "+      '@babel/core': ^7.0.0",
      "+      react: ^18 || ^19",
      "+      '@types/react': '*'",
      ...pad,
    ]);
    const peerOut = summarizeLockfileDiff(peerRanges, { maxSectionBytes: 200 });
    expect(peerOut).toContain("#   + @babel/plugin-transform@7.24.0");
    expect(peerOut).not.toContain("non-default source");
    expect(peerOut).not.toContain("source changed");

    // Long peer ranges alongside a malicious tarball on the same package name never push the URL out of its alert.
    const longRange = "^16.0.0 || ^17.0.0 || ^18.0.0 || ^19.0.0 || >=16.8.0 <20.0.0";
    const peerAndEvil = makeSection("pnpm-lock.yaml", [
      " packages:",
      "+  'wrapper@1.0.0':",
      "+    resolution: {integrity: sha512-wrap}",
      "+    peerDependencies:",
      `+      react: ${longRange}`,
      "+  'react@19.0.0':",
      "+    resolution: {tarball: https://evil.example/react-19.0.0.tgz}",
      ...pad,
    ]);
    const evilOut = summarizeLockfileDiff(peerAndEvil, { maxSectionBytes: 200 });
    expect(evilOut).toContain("! react: non-default source (https://evil.example/react-19.0.0.tgz)");
    expect(evilOut).not.toContain(longRange);
  });
});
