import { closeSync, fstatSync, rmSync, writeSync } from "node:fs";
import { createLog } from "../commands/logFile";
import { DEFAULT_LIMITS, logTail, type OutputLimits, printLogTail } from "../commands/output";

const CLASSIFIER_LIMITS: OutputLimits = { maxBytes: 8192, tailLines: 120 };

/** Reviewer stderr is a transcript, not the review. Keep it off the model's
 * context while retaining complete local evidence and bounded failure details. */
export async function withReviewDiagnostics<T extends { status: number | null; error?: Error }>(
  reviewer: string, run: (fd: number) => T | Promise<T>,
): Promise<T & { readonly stderrTail: string }> {
  const { directory, log, fd } = createLog("agent-tool-review-log-");
  try {
    const result = await run(fd);
    const outputBytes = fstatSync(fd).size;
    let stderrTail = "";
    if (outputBytes > 0) {
      writeSync(2, `${JSON.stringify({ reviewer, outputBytes, log })}\n`);
      if (result.status !== 0 || result.error) printLogTail(log, DEFAULT_LIMITS, 2);
      try {
        stderrTail = logTail(log, CLASSIFIER_LIMITS).text;
      } catch {
        stderrTail = "";
      }
    }
    return { ...result, stderrTail };
  } finally {
    const empty = fstatSync(fd).size === 0;
    closeSync(fd);
    if (empty) rmSync(directory, { recursive: true, force: true });
  }
}
