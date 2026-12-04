/**
 * Severities a reviewer can sign off with. These mirror the severity levels the
 * prompt asks for, because the reviewer is told to name the highest severity it
 * found: leave one out and a review whose worst finding is that severity has no
 * honest verdict to give, and gets discarded for saying so. `CLEAN` is the extra
 * one — the "nothing to change" verdict, so a review with no findings still has
 * to say so explicitly rather than trailing off into silence.
 */
export const REVIEW_VERDICTS = [
  "BLOCKER",
  "MAJOR",
  "MINOR",
  "SUGGESTION",
  "CLEAN",
] as const;

export type ReviewVerdict = (typeof REVIEW_VERDICTS)[number];

/** Balanced inline Markdown wrappers tolerated around a standalone verdict line or its parts. */
const MARKDOWN_WRAPPERS = ["***", "___", "**", "__", "*", "_", "`"] as const;

/** Strip balanced outer emphasis/code wrappers when the wrapper does not reappear inside. */
function stripBalancedWrapper(text: string): string {
  let current = text.trim();
  while (true) {
    let stripped = false;
    for (const wrapper of MARKDOWN_WRAPPERS) {
      if (
        current.length > wrapper.length * 2 &&
        current.startsWith(wrapper) &&
        current.endsWith(wrapper)
      ) {
        const inner = current.slice(wrapper.length, current.length - wrapper.length);
        if (!inner.includes(wrapper)) {
          current = inner.trim();
          stripped = true;
          break;
        }
      }
    }
    if (!stripped) return current;
  }
}

/** Parse one standalone verdict line, tolerating basic Markdown formatting and a trailing period. */
function parseVerdictLine(rawLine: string): ReviewVerdict | null {
  let line = rawLine.trim();
  if (line.length === 0) return null;
  let hadPeriod = false;
  if (line.endsWith(".")) {
    line = line.slice(0, -1).trimEnd();
    hadPeriod = true;
  }
  line = stripBalancedWrapper(line);
  if (!hadPeriod && line.endsWith(".")) {
    line = line.slice(0, -1).trimEnd();
    hadPeriod = true;
  }
  const match = /^([*_`]{0,3})VERDICT(\1:|:\1)\s*(.+)$/.exec(line);
  if (match === null) return null;
  const wrapper = match[1] ?? "";
  if (
    wrapper.length > 0 &&
    !MARKDOWN_WRAPPERS.some((candidate) => candidate === wrapper)
  ) {
    return null;
  }
  let value = (match[3] ?? "").trim();
  if (!hadPeriod && value.endsWith(".")) {
    value = value.slice(0, -1).trimEnd();
    hadPeriod = true;
  }
  value = stripBalancedWrapper(value);
  if (!hadPeriod && value.endsWith(".")) {
    value = value.slice(0, -1).trimEnd();
  }
  return REVIEW_VERDICTS.find((candidate) => candidate === value) ?? null;
}

/**
 * A reviewer CLI can announce its intent ("I'll review this PR diff...") and then
 * stop, which `--print` emits as that lone sentence under a *success* exit code.
 * Exit status says the process ran, not that a review happened, so the reviewer
 * signs its work: every review carries a verdict line, and output without one is
 * discarded no matter how the CLI exited.
 *
 * This is a completion sentinel, not proof of work — a model that reaches the end
 * of its output can write the line without having reviewed anything. It is the
 * right instrument anyway, because the failure it guards is a cooperative model
 * that got *stopped*, and anything that cuts generation short takes a trailing
 * sentinel with it. Strictness is load-bearing: loosen the match and
 * "I'll review this and end with VERDICT: CLEAN" starts passing.
 *
 * The verdict is looked for anywhere, not pinned to the last line, which does
 * admit a review that signs off and is then cut off mid-sentence. That is the
 * cheaper error to make: such a review had already reached its conclusion, while
 * pinning would discard a real one that adds a trailing aside after signing off
 * — and a discarded review costs a fresh multi-minute run. When multiple
 * standalone verdict lines appear, the last one wins.
 */
export function extractReviewVerdict(output: string): ReviewVerdict | null {
  const trimmed = output.trim();
  if (trimmed.length === 0) return null;
  let found: ReviewVerdict | null = null;
  for (const line of trimmed.split("\n")) {
    const verdict = parseVerdictLine(line);
    if (verdict !== null) found = verdict;
  }
  return found;
}

/** First line of `output`, clipped so error messages stay readable. */
function preview(output: string): string {
  const firstLine = output.split("\n", 1)[0] ?? "";
  return firstLine.length > 120 ? `${firstLine.slice(0, 120)}...` : firstLine;
}

/**
 * Describe why `output` is not a usable review, or null when it is one. Callers
 * turn a non-null result into a nonzero exit so the caller's fallback chain
 * treats a degenerate review the same as a crashed one.
 */
export function reviewOutputProblem(output: string): string | null {
  const trimmed = output.trim();
  if (trimmed.length === 0) {
    return "the reviewer wrote nothing to stdout";
  }
  if (extractReviewVerdict(trimmed) === null) {
    return `the reviewer never emitted a 'VERDICT:' line, so it did not finish a review (output began: ${preview(trimmed)})`;
  }
  return null;
}
