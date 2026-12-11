import { describe, expect, test } from "bun:test";
import { readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { gitIn, gitInit, tempDir, useCheckoutFixtures, write } from "../system/checkouts.testUtils";
import { deslopCommand, parseOptions } from "./command";
import {
  compareBaseline,
  DUPLICATION_COUNT_VERSION,
  duplicatedLinesByDirectory,
  formatBaseline,
  parseBaseline,
  recordBaseline,
  recordedChanges,
  renderCheck,
  renderRecord,
  startsOver,
} from "./ratchet";
import { type DeslopDirectoryReport, scanSources } from "./scan";

useCheckoutFixtures();

const BLOCK = [
  "export function settleInvoiceLedger(ledger: Ledger, payment: Payment) {",
  "  const outstandingCents = ledger.totalCents - ledger.settledCents - payment.amountCents;",
  "  if (outstandingCents < 0) throw new Error('Payment exceeds the outstanding ledger balance');",
  "  const settlementKey = `${ledger.accountId}:${ledger.periodStart}:${payment.reference}`;",
  "  const receipt = issueSettlementReceipt(settlementKey, payment.amountCents, ledger.currency);",
  "  if (!receipt.accepted) throw new Error('Settlement receipt was rejected by the clearing house');",
  "  return { settlementKey, outstandingCents, receiptId: receipt.id };",
  "}",
].join("\n");

/** Long enough for a parametric clone, which needs eight lines that differ only in names. */
const MANIFEST = [
  "export function reconcileShipmentManifest(manifest: Manifest, carrier: Carrier) {",
  "  const declaredWeightGrams = manifest.parcels.reduce((sum, parcel) => sum + parcel.weightGrams, 0);",
  "  if (declaredWeightGrams > carrier.maxWeightGrams) throw new Error('Manifest exceeds the carrier weight limit');",
  "  const routingKey = `${manifest.originDepot}:${manifest.destinationDepot}:${carrier.serviceLevel}`;",
  "  const quote = requestCarrierQuote(routingKey, declaredWeightGrams, manifest.insuredValueCents);",
  "  if (!quote.available) throw new Error('Carrier cannot service the requested route today');",
  "  const pickupWindow = scheduleDepotPickup(manifest.originDepot, quote.earliestPickupAt);",
  "  if (pickupWindow.closed) throw new Error('Origin depot has no pickup window before the cutoff');",
  "  return { routingKey, declaredWeightGrams, quoteId: quote.id, pickupAt: pickupWindow.startsAt };",
  "}",
].join("\n");

function baseline(directories: Record<string, number>, threshold = 10, countVersion = DUPLICATION_COUNT_VERSION) {
  return { schemaVersion: 1 as const, countVersion, threshold, directories };
}

function counts(entries: Record<string, number>): Map<string, number> {
  return new Map(Object.entries(entries));
}

function run(argv: string[], cwd: string): { code: number; text: string } {
  const output: string[] = [];
  const code = deslopCommand(argv, cwd, text => output.push(text), cwd);
  return { code, text: output.join("\n") };
}

function repository(files: Record<string, string>): string {
  const root = realpathSync(tempDir("agent-tool-ratchet"));
  gitInit(root);
  write(root, files);
  gitIn(root, "add", ".");
  return root;
}

describe("duplication ratchet", () => {
  test("parses baselines and refuses unknown fields and malformed entries", () => {
    const text = formatBaseline(baseline({ "src/b": 20, "src/a": 30 }));
    expect(text).toBe(`{\n  "schemaVersion": 1,\n  "countVersion": ${DUPLICATION_COUNT_VERSION},\n  "threshold": 10,\n  "directories": {\n    "src/a": 30,\n    "src/b": 20\n  }\n}\n`);
    expect(parseBaseline(text)).toEqual(baseline({ "src/a": 30, "src/b": 20 }));
    expect(parseBaseline(formatBaseline(baseline({ ".": 12 })))).toEqual(baseline({ ".": 12 }));
    expect(() => parseBaseline("{")).toThrow("not valid JSON");
    expect(() => parseBaseline("[]")).toThrow("must be a JSON object");
    expect(() => parseBaseline(JSON.stringify({ ...baseline({}), extra: 1 }))).toThrow("unknown field extra");
    expect(() => parseBaseline(JSON.stringify({ ...baseline({}), schemaVersion: 2 }))).toThrow("schemaVersion must be 1");
    expect(() => parseBaseline(JSON.stringify(baseline({}, 1.5)))).toThrow("threshold must be an integer of at least 0");
    expect(() => parseBaseline(JSON.stringify(baseline({}, 10, 0)))).toThrow("countVersion must be an integer of at least 1");
    expect(() => parseBaseline(JSON.stringify({ ...baseline({}), directories: [] }))).toThrow("directories must be an object");
    expect(() => parseBaseline(JSON.stringify(baseline({ "src/a": -1 })))).toThrow('directories["src/a"] must be an integer');
    expect(parseBaseline(formatBaseline(recordBaseline(counts({ "src/a\\b": 12 }), 10)))).toEqual(baseline({ "src/a\\b": 12 }));
    const proto = parseBaseline(formatBaseline(recordBaseline(new Map([["__proto__", 12]]), 10)));
    expect(Object.hasOwn(proto.directories, "__proto__")).toBe(true);
    expect(compareBaseline(proto, new Map([["__proto__", 12]])).status).toBe("pass");
    for (const key of ["", "/src", "src/../x", "src//a", "./src", "src/\0"]) {
      expect(() => parseBaseline(JSON.stringify(baseline({ [key]: 1 })))).toThrow("not a repository-relative directory");
    }
  });

  test("keeps the counting rules that DUPLICATION_COUNT_VERSION names", () => {
    // Recorded baselines compare only under the same rules: when a scanner change
    // moves these counts, raise DUPLICATION_COUNT_VERSION and update them together.
    const sources = [
      { path: "src/a/one.ts", text: BLOCK, syntax: "c" as const },
      { path: "src/a/one.test.ts", text: BLOCK, syntax: "c" as const },
      { path: "src/b/two.ts", text: MANIFEST, syntax: "c" as const },
      { path: "src/c/three.ts", text: MANIFEST.replaceAll("Manifest", "Booking").replaceAll("manifest", "booking").replaceAll("carrier", "hauler"), syntax: "c" as const },
    ];
    expect(DUPLICATION_COUNT_VERSION).toBe(1);
    expect([...duplicatedLinesByDirectory(scanSources(sources, 0, true).directories)]).toEqual([["src/a", 14], ["src/b", 9], ["src/c", 9]]);
  });

  test("keeps the file selection that DUPLICATION_COUNT_VERSION names", () => {
    // Generated, vendored, agent-config, and unsupported files never count; a
    // change to that selection moves counts too, so it also raises the version.
    const root = repository({
      "src/a/one.ts": BLOCK,
      "src/b/two.test.ts": BLOCK,
      "src/gen/out.ts": `// @generated by a tool\n${BLOCK}`,
      "vendor/lib/copy.ts": BLOCK,
      ".claude/tools/copy.ts": BLOCK,
      "docs/copy.md": BLOCK,
      "src/c/types.d.ts": BLOCK,
    });
    expect(run(["--baseline", "dup.json", "--apply"], root).code).toBe(0);
    writeFileSync(path.join(root, "dup.json"), formatBaseline(baseline({}, 0)));
    expect(run(["--baseline", "dup.json", "--apply"], root).code).toBe(0);
    expect(parseBaseline(readFileSync(path.join(root, "dup.json"), "utf8"))).toEqual(baseline({ "src/a": 7, "src/b": 7 }, 0));
  }, 20_000);

  test("counts duplicate and parametric lines per directory and records those over the threshold", () => {
    const dir = (directory: string, duplicateLines: number, parametricLines: number) =>
      ({ directory, duplicateLines, parametricLines }) as DeslopDirectoryReport;
    const found = duplicatedLinesByDirectory([dir("src/b", 8, 4), dir("src/a", 0, 11), dir("src/c", 0, 0), dir("src/d", 10, 0)]);
    expect([...found]).toEqual([["src/b", 12], ["src/a", 11], ["src/d", 10]]);
    expect(recordBaseline(found, 10)).toEqual(baseline({ "src/a": 11, "src/b": 12 }));
    expect(Object.keys(recordBaseline(counts({ "src/é": 20, "src/z": 20, "src/Z": 20 }), 0).directories)).toEqual(["src/Z", "src/z", "src/é"]);
  });

  test("fails on growth past an entry or past the threshold, and lists slack without failing", () => {
    const recorded = baseline({ "src/a": 30, "src/b": 20, "src/c": 15, "src/gone": 40, "src/even": 10 });
    expect(compareBaseline(recorded, counts({ "src/a": 30, "src/b": 20, "src/c": 15, "src/gone": 40, "src/even": 9 }))).toEqual({
      status: "pass",
      slack: [{ directory: "src/even", entry: 10, current: 9 }],
    });
    expect(compareBaseline(recorded, counts({ "src/a": 31, "src/b": 12, "src/c": 4, "src/even": 10, "src/new": 11, "src/small": 10 }))).toEqual({
      status: "grew",
      grew: [{ directory: "src/a", entry: 30, allowed: 30, current: 31 }, { directory: "src/new", entry: null, allowed: 10, current: 11 }],
      slack: [
        { directory: "src/b", entry: 20, current: 12 },
        { directory: "src/c", entry: 15, current: 4 },
        { directory: "src/even", entry: 10, current: 10 },
        { directory: "src/gone", entry: 40, current: 0 },
      ],
    });
    // An entry only raises an allowance: one under the threshold allows the threshold, and can go.
    const unneeded = compareBaseline(baseline({ "src/a": 5 }), counts({ "src/a": 6 }));
    expect(unneeded).toEqual({ status: "pass", slack: [{ directory: "src/a", entry: 5, current: 6 }] });
    expect(renderCheck("dup.json", baseline({ "src/a": 5 }), unneeded, [], "apply")).toBe([
      "No directory's duplicated lines grew (1 recorded over the 10-line threshold in dup.json).",
      "1 recorded directory needs a lower entry or none; `apply` records the current counts:",
      "  src/a: 6 duplicated lines, at or under the 10-line threshold; its entry of 5 can go",
    ].join("\n"));
    expect(compareBaseline(baseline({ "src/a": 5 }), counts({ "src/a": 11 }))).toEqual({
      status: "grew",
      grew: [{ directory: "src/a", entry: 5, allowed: 10, current: 11 }],
      slack: [],
    });
    expect(compareBaseline(baseline({ "src/a": 30 }, 10, DUPLICATION_COUNT_VERSION + 1), counts({}))).toEqual({
      status: "recount",
      recordedVersion: DUPLICATION_COUNT_VERSION + 1,
      countVersion: DUPLICATION_COUNT_VERSION,
    });
  });

  test("reports entries a recording adds, raises, lowers, and removes", () => {
    const before = baseline({ "src/a": 30, "src/b": 20, "src/c": 15, "src/same": 12 });
    const after = baseline({ "src/a": 35, "src/b": 18, "src/d": 11, "src/same": 12 });
    expect(recordedChanges(before, after)).toEqual([
      { directory: "src/a", before: 30, after: 35 },
      { directory: "src/b", before: 20, after: 18 },
      { directory: "src/c", before: 15, after: null },
      { directory: "src/d", before: null, after: 11 },
    ]);
    expect(recordedChanges(baseline({ "src/a": 30 }, 10, DUPLICATION_COUNT_VERSION + 1), after)).toHaveLength(4);
    expect(recordedChanges(undefined, after).map(change => change.before)).toEqual([null, null, null, null]);
    expect(renderRecord("dup.json", after, recordedChanges(before, after), false)).toBe([
      "Recorded 4 directories over the 10-line threshold in dup.json.",
      "2 entries rose; give the reason in review:",
      "  src/a: 30 -> 35",
      "  src/d: new entry of 11",
      "2 entries fell or were removed.",
    ].join("\n"));
    expect(renderRecord("dup.json", after, [], true)).toBe(`Recorded 4 directories over the 10-line threshold in dup.json, a new baseline under count version ${DUPLICATION_COUNT_VERSION}.`);
  });

  test("parses --baseline and --apply and refuses them with ranking options or paths", () => {
    expect(parseOptions(["--baseline", "dup.json", "--apply", "--json"])).toMatchObject({ baseline: "dup.json", apply: true, json: true });
    expect(parseOptions([]).apply).toBe(false);
    expect(() => parseOptions(["--apply"])).toThrow("name it with --baseline");
    expect(() => parseOptions(["--baseline"])).toThrow("--baseline needs a file.");
    expect(() => parseOptions(["--baseline", "--json"])).toThrow("--baseline needs a file.");
    expect(() => parseOptions(["--baseline", "dup.json", "app"])).toThrow("drop the paths");
    expect(() => parseOptions(["--baseline", "dup.json", "--by-dir", "--limit", "3"])).toThrow("drop --by-dir, --limit.");
  });

  test("records, checks, and re-records a repository's baseline", () => {
    const root = repository({ "src/a/one.ts": BLOCK, "src/b/two.ts": BLOCK, "README.md": "# fixture\n" });
    const file = path.join(root, "dup.json");

    const missing = run(["--baseline", "dup.json"], root);
    expect(missing).toEqual({ code: 1, text: "No duplication baseline at dup.json; record one with `agent-tool deslop --baseline dup.json --apply`." });
    // The suggestion resolves from where the command ran, as --baseline does, and quotes what the shell would split.
    expect(run(["--baseline", "../../dup.json"], path.join(root, "src", "a")).text).toContain("No duplication baseline at dup.json; record one with `agent-tool deslop --baseline ../../dup.json --apply`.");
    expect(run(["--baseline", "my dup.json"], root).text).toContain("`agent-tool deslop --baseline 'my dup.json' --apply`");

    // The default threshold leaves this small fixture unrecorded; a lower one records both copies.
    expect(run(["--baseline", "dup.json", "--apply"], root)).toEqual({ code: 0, text: `Recorded 0 directories over the 100-line threshold in dup.json, a new baseline under count version ${DUPLICATION_COUNT_VERSION}.` });
    expect(parseBaseline(readFileSync(file, "utf8"))).toEqual(baseline({}, 100));
    writeFileSync(file, formatBaseline(baseline({}, 2)));
    const recorded = run(["--baseline", "dup.json", "--apply"], root);
    expect(recorded.code).toBe(0);
    expect(recorded.text).toContain("Recorded 2 directories over the 2-line threshold in dup.json.\n2 entries rose; give the reason in review:\n  src/a: new entry of ");
    const entries = parseBaseline(readFileSync(file, "utf8")).directories;
    expect(Object.keys(entries)).toEqual(["src/a", "src/b"]);
    expect(entries["src/a"]).toBeGreaterThan(2);
    expect(run(["--baseline", "dup.json"], root)).toEqual({ code: 0, text: "No directory's duplicated lines grew (2 recorded over the 2-line threshold in dup.json)." });

    // A third tracked copy grows src/a; an untracked one is not counted.
    write(root, { "src/a/three.ts": BLOCK.replace("settleInvoiceLedger", "settleRefundLedger"), "src/c/untracked.ts": BLOCK });
    gitIn(root, "add", "src/a/three.ts");
    const grew = run(["--baseline", "dup.json"], root);
    expect(grew.code).toBe(1);
    expect(grew.text).toContain(`Duplicated lines grew in 1 directory (dup.json):\n  src/a: ${entries["src/a"]} -> `);
    expect(grew.text).toContain("src/a/three.ts: duplicate-block");
    expect(grew.text).toContain("`agent-tool deslop --baseline dup.json --apply`");
    expect(grew.text).not.toContain("src/c");
    const json = JSON.parse(run(["--baseline", "dup.json", "--json"], root).text);
    expect(json).toMatchObject({ baseline: "dup.json", threshold: 2, status: "grew", grew: [{ directory: "src/a", entry: entries["src/a"], allowed: entries["src/a"] }] });
    expect(json.grew[0].files.some((line: string) => line.startsWith("src/a/three.ts: duplicate-block"))).toBe(true);

    // Removing the copies leaves slack, which passes and the next recording drops.
    gitIn(root, "rm", "-q", "--cached", "src/a/three.ts", "src/b/two.ts");
    const slack = run(["--baseline", "dup.json"], root);
    expect(slack.code).toBe(0);
    expect(slack.text).toContain(`2 recorded directories need lower entries or none (${entries["src/a"]! + entries["src/b"]!} lines under them in all)`);
    expect(slack.text).toContain("src/b: 0 duplicated lines, at or under the 2-line threshold; its entry of");
    expect(JSON.parse(run(["--baseline", "dup.json", "--apply", "--json"], root).text)).toEqual({
      baseline: "dup.json",
      status: "recorded",
      threshold: 2,
      directories: 0,
      fresh: false,
      changes: [
        { directory: "src/a", before: entries["src/a"], after: null },
        { directory: "src/b", before: entries["src/b"], after: null },
      ],
    });
    expect(run(["--baseline", "dup.json", "--apply"], root).text).toBe("Recorded 0 directories over the 2-line threshold in dup.json.\nNo entry changed.");
  }, 20_000);

  test("refuses a baseline outside the repository, through a link, malformed, or counted by another version", () => {
    const root = repository({ "src/a.ts": BLOCK });
    const outside = realpathSync(tempDir("agent-tool-ratchet-outside"));
    expect(run(["--baseline", path.join(outside, "dup.json"), "--apply"], root).code).toBe(2);
    expect(run(["--baseline", path.join(root, "missing", "dup.json")], root)).toEqual({
      code: 1,
      text: "No duplication baseline at missing/dup.json; create missing, then record one with `agent-tool deslop --baseline missing/dup.json --apply`.",
    });
    expect(run(["--baseline", "missing/dup.json", "--apply"], root)).toEqual({ code: 1, text: "missing is not a directory; create it before recording missing/dup.json." });
    // A parent that is a file is refused before the scan, like a missing one.
    expect(run(["--baseline", "src/a.ts/dup.json", "--apply"], root)).toEqual({ code: 1, text: "src/a.ts is not a directory; create it before recording src/a.ts/dup.json." });
    expect(run(["--baseline", path.join(outside, "missing", "dup.json")], root).code).toBe(2);
    expect(JSON.parse(run(["--baseline", "missing/dup.json", "--json"], root).text)).toMatchObject({ baseline: "missing/dup.json", status: "missing" });
    expect(JSON.parse(run(["--baseline", path.join(outside, "dup.json"), "--json"], root).text)).toMatchObject({ status: "usage" });
    expect(run(["--baseline", "dup.json"], outside)).toEqual({ code: 2, text: `${outside} is not inside a git repository.` });
    for (const target of [".git/info/exclude.json", ".GIT/dup.json", "sub/.git/dup.json", ".husky/pre-commit", "dup"]) {
      expect(run(["--baseline", target, "--apply"], root)).toEqual({ code: 2, text: `The baseline must be a .json file inside ${root}, outside .git.` });
    }
    for (const argv of [["--baseline", "dup.json", "--limit", "3", "--json"], ["--apply", "--json", "--baseline"]]) {
      expect(JSON.parse(run(argv, root).text)).toMatchObject({ status: "usage" });
    }
    // From another repository, the suggestion keeps --repo.
    const other = repository({ "x.ts": "export const x = 1;\n" });
    expect(run(["--baseline", path.join(root, "dup.json")], root).text).not.toContain("--repo");
    const output: string[] = [];
    expect(deslopCommand(["--baseline", path.join(root, "dup.json")], root, text => output.push(text), other)).toBe(1);
    expect(output.join("\n")).toContain(`\`agent-tool --repo ${path.relative(other, root)} deslop --baseline ${path.relative(other, path.join(root, "dup.json"))} --apply\``);

    symlinkSync(path.join(outside, "target.json"), path.join(root, "linked.json"));
    expect(run(["--baseline", "linked.json", "--apply"], root)).toEqual({ code: 1, text: "linked.json: Refusing to write through symbolic link linked.json." });
    expect(run(["--baseline", "linked.json"], root)).toEqual({ code: 1, text: "linked.json: linked.json is not a regular file." });

    expect(run(["--baseline", "..dotted.json", "--apply"], root).code).toBe(0);
    expect(run(["--baseline", "upper.JSON", "--apply"], root).code).toBe(0);
    writeFileSync(path.join(root, "bad.json"), "{}\n");
    expect(run(["--baseline", "bad.json", "--apply"], root)).toEqual({ code: 1, text: "bad.json: The baseline's schemaVersion must be 1." });
    expect(JSON.parse(run(["--baseline", "bad.json", "--json"], root).text)).toEqual({ baseline: "bad.json", status: "error", message: "bad.json: The baseline's schemaVersion must be 1." });

    writeFileSync(path.join(root, "old.json"), formatBaseline(baseline({ src: 50 }, 10, DUPLICATION_COUNT_VERSION + 1)));
    // Counts under other rules are never compared, so the check does not scan: a broken index cannot fail it.
    writeFileSync(path.join(root, ".git", "index"), "corrupt-index");
    const recount = run(["--baseline", "old.json"], root);
    expect(recount.code).toBe(1);
    expect(recount.text).toBe(`old.json was recorded by a newer agent-tool, with duplication count version ${DUPLICATION_COUNT_VERSION + 1}; this one counts with version ${DUPLICATION_COUNT_VERSION}. Run the agent-tool version the repository pins.`);
    // An older agent-tool never overwrites a count a newer one recorded.
    expect(run(["--baseline", "old.json", "--apply"], root)).toMatchObject({ code: 1 });
    expect(parseBaseline(readFileSync(path.join(root, "old.json"), "utf8")).countVersion).toBe(DUPLICATION_COUNT_VERSION + 1);
    // A count an older one recorded is compared under no rules but its own, and re-recorded.
    const older = baseline({ src: 50 }, 10, DUPLICATION_COUNT_VERSION - 1);
    const stale = compareBaseline(older, counts({}));
    expect(stale).toEqual({ status: "recount", recordedVersion: DUPLICATION_COUNT_VERSION - 1, countVersion: DUPLICATION_COUNT_VERSION });
    expect(renderCheck("dup.json", older, stale, [], "agent-tool deslop --baseline dup.json --apply")).toContain("Re-record it with `agent-tool deslop --baseline dup.json --apply`");
    expect(startsOver(older)).toBe(true);
  }, 20_000);
});
