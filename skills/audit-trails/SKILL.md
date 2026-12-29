---
name: audit-trails
description: Audit application workflows for missing or incomplete durable audit trails and produce an evidence-backed report or GitHub issue.
---

# Audit Trails

Trace consequential application changes from entrypoints to durable history and
authorized readers. Flag missing events, incomplete attribution, misleading
events, and inaccessible history (a timestamp, app log, or current-state row
alone is not a history of who changed what).

Work from repository code and local tests only. Never read production data or
credentials, implement findings, deploy, or ship code as part of this skill.
Create or update a GitHub issue only when explicitly requested (via
`agent-tool issue open`); otherwise return the report without publishing.

## Establish scope

Read repository guidance, product/retention docs, and any existing audit maps
(treat maps as starting points, not coverage proof). Resolve the repository via
`gh repo view --json nameWithOwner`. Record audited commit, dirty paths, focus,
and exclusions; use a clean worktree if dirty files affect probing the committed
revision.

Without a narrow focus, prioritize access changes, destructive actions,
financial changes, and externally initiated work. Audit in sequential slices
with a coverage table so partial work is never reported as complete. On
`resume <report-path>`, verify repo and revision, reuse evidence, revalidate
affected findings if HEAD moved, and continue unchecked paths. Keep scratch
probes and reports outside the checkout unless requested.

## Trace coverage

Inventory write entrypoints: UI/API mutations, auth hooks, webhooks, scheduled
jobs, inbound messages, maintenance scripts, and shared REST/MCP helpers. Flag
read-only sensitive access only when repo policy or scope requires access logs.

For each workflow, trace:

1. Actor/org resolution, authorization, and validation.
2. Persisted mutation across success, no-op, and failure paths.
3. Event writes (direct calls, helpers, DB triggers, provider histories). Read
   migrations in order (including dropped/replaced triggers); inspect the final
   migrated schema in a scratch DB when trigger coverage is uncertain. Grep is
   a lead, not proof of absence.
4. Atomicity between mutation and event: conditional writes, stale saves,
   retries, and duplicate webhooks must not emit misleading success events.
5. Stable action, resource/subject IDs, time, actor snapshot, and minimal
   allowlisted details distinguishing human, API key/channel, and system/provider
   actors (never recommend fabricating a human for background work).
6. Authorized retrieval in workspace feeds and record history, tenant/capability
   boundaries, and deletion/retention behavior.

Treat separate contract/provider histories as existing coverage (report
shared-feed gaps separately). Documented purges are not automatically defects,
and historical gaps cannot be backfilled with invented data. Allowlist proposed
details (no secrets, tokens, document contents, or raw payloads) and include
reader permission updates whenever new events would expose restricted data.

## Verify and rank

Before promoting a finding, trace the write and every plausible event path; run
an existing test or a small synthetic local probe (mutating a record, checking
durable history, rollback, replay, or reader isolation) when material
uncertainty remains. Never write tests that only grep for helper names.

Label evidence **Reproduced** (local test/probe) or **Traced** (complete source
path); keep unresolved suspicions under **Unverified leads**. Rank impact
concretely: **high** (unattributable access, financial, or destructive changes),
**medium** (ordinary business changes or missing shared-feed visibility), or
**low** (presentation/convenience gaps). Search existing issues before opening
new ones to avoid duplicates.

## Deliver

Use [the report template](references/report-template.md). Every finding needs
trigger, actual/expected behavior, commit-pinned evidence, impact, recommended
event/reader behavior, and observable acceptance criteria, alongside coverage,
unverified leads, and limitations. Prefer one ranked issue when issue creation
is requested (updating an existing audit issue only when authorized). Return the
issue/report link, top gaps, actual coverage, and remaining scope.
