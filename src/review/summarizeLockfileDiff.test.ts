import { describe, expect, test } from "bun:test";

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
    expect(result).toContain("Resolved package changes (4 total: 2 added, 1 removed, 1 updated):");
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
});
