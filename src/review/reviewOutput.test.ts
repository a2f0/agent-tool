import { describe, expect, test } from "bun:test";

import {
  extractReviewVerdict,
  REVIEW_VERDICTS,
  reviewOutputProblem,
  type ReviewVerdict,
} from "./reviewOutput";

describe("extractReviewVerdict", () => {
  test("extracts every plain verdict word", () => {
    for (const verdict of REVIEW_VERDICTS) {
      expect(extractReviewVerdict(`## Review\n\nVERDICT: ${verdict}\n`)).toBe(
        verdict,
      );
    }
  });

  test("tolerates basic Markdown bold, italic, backtick wrapping and trailing period", () => {
    const cases: [string, ReviewVerdict][] = [
      ["**VERDICT: CLEAN**", "CLEAN"],
      ["__VERDICT: CLEAN__", "CLEAN"],
      ["*VERDICT: MINOR*", "MINOR"],
      ["_VERDICT: MAJOR_", "MAJOR"],
      ["***VERDICT: BLOCKER***", "BLOCKER"],
      ["`VERDICT: CLEAN`", "CLEAN"],
      ["VERDICT: **CLEAN**", "CLEAN"],
      ["VERDICT: *MINOR*", "MINOR"],
      ["VERDICT: `SUGGESTION`", "SUGGESTION"],
      ["**VERDICT:** CLEAN", "CLEAN"],
      ["**VERDICT**: CLEAN", "CLEAN"],
      ["**VERDICT:** **MAJOR**", "MAJOR"],
      ["**VERDICT: `CLEAN`**", "CLEAN"],
      ["VERDICT: CLEAN.", "CLEAN"],
      ["**VERDICT: CLEAN.**", "CLEAN"],
      ["**VERDICT: CLEAN**.", "CLEAN"],
      ["VERDICT: **CLEAN**.", "CLEAN"],
      ["VERDICT: **CLEAN.**", "CLEAN"],
      ["`VERDICT: CLEAN`.", "CLEAN"],
      ["`VERDICT: CLEAN.`", "CLEAN"],
      ["VERDICT: `CLEAN`.", "CLEAN"],
      ["  **VERDICT: CLEAN**  \r\n", "CLEAN"],
    ];
    for (const [line, expected] of cases) {
      expect(extractReviewVerdict(`## Review\n\n${line}`)).toBe(expected);
      expect(reviewOutputProblem(`## Review\n\n${line}`)).toBeNull();
    }
  });

  test("uses the last standalone verdict line when more than one appears", () => {
    const output = [
      "## Review",
      "The example showed:",
      "VERDICT: CLEAN",
      "",
      "- **Major** `src/a.ts:1` — real bug.",
      "",
      "**VERDICT: MAJOR**",
    ].join("\n");
    expect(extractReviewVerdict(output)).toBe("MAJOR");
  });

  test("rejects inline prose, unknown words, malformed wrappers, and extra trailing text", () => {
    const invalid = [
      "",
      "   \n  ",
      "The VERDICT: BLOCKER would apply if I had finished.",
      "I'll review this and end with VERDICT: CLEAN",
      "VERDICT: MAYBE",
      "VERDICT: CLEAN (looks good)",
      "VERDICT: CLEAN..",
      "**VERDICT: CLEAN.**.",
      "*VERDICT: CLEAN**",
      "**VERDICT: CLEAN",
      "VERDICT: **CLEAN",
      "VERDICT: *CLEAN**",
      "VERDICT: clean",
      "- VERDICT: CLEAN",
      "## VERDICT: CLEAN",
    ];
    for (const sample of invalid) {
      expect(extractReviewVerdict(sample)).toBeNull();
    }
  });
});

describe("reviewOutputProblem", () => {
  test("accepts a review that signs off with a verdict", () => {
    const output = [
      "## Review: fix/example (#42)",
      "",
      "- **Blocker** `src/a.ts:10` — unchecked cast.",
      "",
      "VERDICT: BLOCKER",
    ].join("\n");

    expect(reviewOutputProblem(output)).toBeNull();
  });

  test("accepts a clean review with no findings", () => {
    expect(
      reviewOutputProblem("No issues found.\n\nVERDICT: CLEAN"),
    ).toBeNull();
  });

  test("tolerates surrounding whitespace and indentation", () => {
    expect(reviewOutputProblem("  VERDICT: MINOR  \n")).toBeNull();
  });

  test("accepts every severity the prompt asks the reviewer to use", () => {
    // A review is told to name the highest severity it found. Any severity it
    // can find, it must be able to sign off with — otherwise a review whose
    // worst finding is that severity gets discarded for reporting it honestly.
    for (const verdict of REVIEW_VERDICTS) {
      expect(
        reviewOutputProblem(`## Review\n\nVERDICT: ${verdict}`),
      ).toBeNull();
    }
  });

  test("lets a suggestion-only review sign off without inflating or denying it", () => {
    const output = [
      "## Review",
      "",
      "- **Suggestion** `src/a.ts:1` — consider a clearer name.",
      "",
      "VERDICT: SUGGESTION",
    ].join("\n");

    expect(reviewOutputProblem(output)).toBeNull();
  });

  test("rejects a bare intent sentence", () => {
    const problem = reviewOutputProblem(
      "I'll review this PR diff using the project's review guidelines.",
    );

    expect(problem).toContain("VERDICT");
    expect(problem).toContain("I'll review this PR diff");
  });

  test("rejects empty output", () => {
    expect(reviewOutputProblem("")).toContain("wrote nothing");
    expect(reviewOutputProblem("   \n  ")).toContain("wrote nothing");
  });

  test("rejects prose that merely mentions a verdict inline", () => {
    expect(
      reviewOutputProblem(
        "The VERDICT: BLOCKER would apply if I had finished.",
      ),
    ).toContain("VERDICT");
  });

  test("rejects an unknown verdict word", () => {
    expect(reviewOutputProblem("VERDICT: MAYBE")).toContain("VERDICT");
  });

  test("clips a long first line in the reported preview", () => {
    const problem = reviewOutputProblem("x".repeat(400));

    expect(problem).toContain("...");
    expect(problem?.length).toBeLessThan(260);
  });
});
