import { plainText } from "../commands/output";
import type { ReviewerName } from "../userConfig";
import type { ReviewerResult } from "./reviewerProcess";

/**
 * Closed taxonomy of review failure causes recorded in the local ledger and
 * stderr receipt. Raw error text is never stored (telemetry holds enums only);
 * unmatched nonzero exits fall back to `reviewer-exit`.
 */
export const REVIEW_FAILURE_REASONS = [
  "timeout",
  "quota",
  "auth",
  "service-error",
  "invalid-request",
  "context-limit",
  "output-limit",
  "reviewer-unavailable",
  "degenerate-output",
  "interrupted",
  "head-moved",
  "reviewer-exit",
  "internal",
] as const;

export type ReviewFailureReason = (typeof REVIEW_FAILURE_REASONS)[number];

/** Maximum bytes and trailing non-empty lines inspected by error classifiers. */
const MAX_CLASSIFY_BYTES = 2048;
const MAX_CLASSIFY_LINES = 20;

interface PatternRule {
  readonly reason: ReviewFailureReason;
  readonly shared: readonly RegExp[];
  readonly byReviewer?: Partial<Record<ReviewerName, readonly RegExp[]>>;
}

const FAILURE_RULES: readonly PatternRule[] = [
  {
    reason: "quota",
    shared: [
      /\bcredit balance(?: is)? too low\b/i,
      /\binsufficient[_ ]?(?:credits?|quota|balance)\b/i,
      /\bout of (?:ai )?(?:credits?|quota)\b/i,
      /\bquota(?: has been)? exceeded\b/i,
      /\bexceeded your current quota\b/i,
      /\b(?:usage|spending|billing|plan|monthly)[_ ]?limit[_ ]?(?:reached|exceeded)\b/i,
      /\bresource_exhausted\b/i,
      /\bpurchase more credits\b/i,
    ],
    byReviewer: {
      claude: [
        /\byou(?:'ve| have) hit your (?:.* )?limit\b/i,
        /\bextra usage\b.*\blimit\b/i,
      ],
      codex: [
        /\busage_limit_reached\b/i,
        /\byou(?:'ve| have) hit your usage limit\b/i,
      ],
      agy: [/\bquota exceeded\b/i, /\bexhausted\b.*\b(?:quota|credits)\b/i],
      opencode: [/\bbalance is insufficient\b/i],
    },
  },
  {
    reason: "auth",
    shared: [
      /\binvalid[_ ]api[_ ]key\b/i,
      /\bauthentication[_ ](?:failed|error|required)\b/i,
      /\bunauthorized\b/i,
      /\bnot logged in\b/i,
      /\bplease log ?in\b/i,
      /\blogin required\b/i,
      /\b(?:session|token|oauth token) (?:has )?expired\b/i,
      /\binvalid_(?:auth|grant|token|bearer)\b/i,
      /\bapi key (?:is )?(?:missing|not set|invalid|expired|required)\b/i,
      /\bpermission_denied\b/i,
      /\b(?:http|status(?:\s+code)?|api\s+error)\s*:?\s*401\b/i,
    ],
    byReviewer: {
      claude: [/\binvalid bearer token\b/i, /\bclaude login\b/i],
      codex: [/\brefresh_token_reused\b/i, /\bcodex login\b/i, /\bnot authenticated\b/i],
      agy: [/\bunauthenticated\b/i, /\bnot signed in\b/i, /\bsign in required\b/i],
      opencode: [/\bmissing api key\b/i, /\bprovider\b.*\bnot authenticated\b/i],
    },
  },
  {
    reason: "context-limit",
    shared: [
      /\bcontext[_ ]length[_ ]exceeded\b/i,
      /\bmaximum context length\b/i,
      /\b(?:prompt|input) is too long\b/i,
      /\bexceeds(?: the)? (?:maximum )?(?:context|token|input) limit\b/i,
      /\btoo many (?:input )?tokens\b/i,
      /\b(?:request|payload) too large\b/i,
      /\b(?:http|status(?:\s+code)?)\s*:?\s*413\b/i,
    ],
  },
  {
    reason: "output-limit",
    shared: [
      /\bmax[_ ]?output[_ ]?tokens\b/i,
      /\boutput token limit\b/i,
      /\bmaximum output length\b/i,
      /\bresponse exceeded\b.*\boutput limit\b/i,
    ],
  },
  {
    reason: "invalid-request",
    shared: [
      /\binvalid model\b/i,
      /\bmodel[_ ]not[_ ]found\b/i,
      /\bunknown model\b/i,
      /\bunsupported (?:model|effort|reasoning[_ ]effort)\b/i,
      /\bmodel\b.*\bdoes not (?:exist|support)\b/i,
      /\binvalid (?:reasoning )?effort\b/i,
      /\b(?:unrecognized|unknown) (?:option|flag|argument)\b/i,
    ],
  },
  {
    reason: "service-error",
    shared: [
      /\boverloaded(?:_error)?\b/i,
      /\bservice[_ ]unavailable\b/i,
      /\bbad[_ ]gateway\b/i,
      /\bgateway[_ ]timeout\b/i,
      /\binternal[_ ]server[_ ]error\b/i,
      /\b(?:api|server)_error\b/i,
      /\brate[_ ]limit(?:ed|[_ ](?:exceeded|error))?\b/i,
      /\btoo many requests\b/i,
      /\b(?:http|status(?:\s+code)?|api\s+error)\s*:?\s*(?:429|500|502|503|504|529)\b/i,
      /\b(?:ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EPIPE)\b/,
      /\bsocket hang up\b/i,
      /\b(?:network error|fetch failed)\b/i,
      /\bconnection (?:reset|refused|timed out|closed)\b/i,
    ],
  },
];

function boundedTail(text: string): string {
  const cleaned = plainText(text).trim();
  if (cleaned.length === 0) return "";
  const lines = cleaned.split("\n").filter((line) => line.trim().length > 0);
  const trailing = lines.slice(-MAX_CLASSIFY_LINES).join("\n");
  const encoded = Buffer.from(trailing, "utf8");
  if (encoded.length <= MAX_CLASSIFY_BYTES) return trailing;
  let offset = encoded.length - MAX_CLASSIFY_BYTES;
  while (offset < encoded.length && (encoded[offset]! & 0xc0) === 0x80) offset += 1;
  return encoded.subarray(offset).toString("utf8");
}

function classifyText(reviewer: ReviewerName, text: string): ReviewFailureReason | null {
  const sample = boundedTail(text);
  if (sample.length === 0) return null;
  for (const rule of FAILURE_RULES) {
    const patterns = [...rule.shared, ...(rule.byReviewer?.[reviewer] ?? [])];
    if (patterns.some((pattern) => pattern.test(sample))) {
      return rule.reason;
    }
  }
  return null;
}

/**
 * Classify a failed reviewer process into a closed failure reason. Structural
 * runtime causes (interrupt, timeout, buffer overflow, missing executable) win
 * over text matching; otherwise structured errors, stderr tail, and stdout tail
 * are checked in order before falling back to `reviewer-exit`.
 */
export function classifyReviewerFailure(
  reviewer: ReviewerName,
  result: Pick<ReviewerResult, "error" | "interrupted">,
  details: {
    readonly structuredError?: string | null;
    readonly stderrText?: string;
    readonly stdoutText?: string;
  } = {},
): ReviewFailureReason {
  if (result.interrupted) return "interrupted";
  const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "EINTR") return "interrupted";
  if (code === "ETIMEDOUT") return "timeout";
  if (code === "ENOBUFS") return "output-limit";
  if (code === "ENOENT" || code === "EACCES" || code === "ENOTDIR") {
    return "reviewer-unavailable";
  }

  for (const text of [details.structuredError, details.stderrText, details.stdoutText]) {
    if (!text) continue;
    const matched = classifyText(reviewer, text);
    if (matched !== null) return matched;
  }
  return "reviewer-exit";
}
