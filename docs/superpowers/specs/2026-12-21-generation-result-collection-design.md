# Deepen Generation Result Collection

**Date:** 2026-12-21
**Status:** Proposed

## Summary

Make collection of a ready result a single operation at the `SubagentManager` seam. The operation prepares the selected generation's formatted content and bounded metadata before releasing its result, so a caller can collect without coordinating the timing of separate manager calls.

## Current behavior and motivation

`SubagentManager.peekReadyResult()` returns a deep clone of the current ready result. `controlJobs()` in `src/tools.ts` formats the clone with `formatCollectedResult()`, then calls `collect()` immediately. The manager documents that callers must do both synchronously and avoid an intervening `await`. The second call clears the result and partial capture, retains a bounded collected preview, starts eligible queued work, notifies subscribers, and requests tombstone pruning.

The manager and the tool both need to understand the same release invariant. The integration test also uses peek and collect together. Tests in `test/tools.test.ts` replace those methods to verify preparation order and retry after a formatting failure. A single collection interface would concentrate that knowledge in one place.

## Goals

- Give every collection caller one synchronous operation for the current ready generation.
- Finish all potentially failing preparation before irreversible result release.
- Return formatted content and bounded metadata for the exact generation consumed, including when releasing it immediately starts a queued follow-up.
- Preserve collection and discard behavior, diagnostics, privacy, result previews, output budgets, and lifecycle notifications.

## Constraints and non-goals

The eight-open-session and four-active-generation limits, FIFO scheduling, ready-result barrier, one-result retention policy, Pi tool schemas, rendered wording, and session lifecycle semantics remain as documented in the [persistent session design](2026-08-07-long-lived-subagent-sessions-design.md) and [private job design](2026-08-05-private-job-boundary-design.md). The extension package exports its Pi entry point. Its internal TypeScript manager and tests can be migrated together.

Scope covers single-generation collection and its existing batched tool use. Durable results, generation history, streaming collected output, atomic multi-job transactions, and a general privacy module are outside scope.

## Approaches

1. Keep peek and collect and improve their documentation. This has the smallest diff and retains the fragile ordering constraint at each caller.
2. Pass a caller-supplied preparation callback to a transactional collect operation. This hides the two-call protocol, but every caller still needs to understand what can safely be prepared and how to project private result data.
3. **Proposed: make the manager own collection preparation and release.** Reuse the current result formatter and metadata sanitization rules. This concentrates the ordering and selection invariants while leaving renderer mapping and batch formatting in the tool.

## Design

### Collection interface

The existing `collect(id)` operation returns a prepared collection containing:

- `content`, the formatted, terminal-safe result for the selected generation, using the existing per-result byte cap and capture-limit notices.
- A detached set of bounded, sanitized facts for the same session and generation with result state `collected`. The manager does not return `PublicJobDetail`.

Remove `peekReadyResult()` after migrating its callers. No production caller needs a raw session or result object to collect. Keep one implementation of the allowlist and existing task/launch metadata sanitization rules. The manager prepares the facts before release; `tools.ts` only maps them to the existing `PublicJobDetail` fields. That mapping does not reread session state or format result data.

The collection operation is synchronous. A constructor-injected result formatter, defaulting to `formatCollectedResult`, provides a narrow internal seam for existing failure and capture fidelity tests. It receives a detached selected record and returns formatted text. It is never supplied by the Pi tool caller. It must be synchronous, pure, and cannot consume or advance the generation.

### Preparation and release

1. Resolve the session and validate that its current generation holds a ready result. Capture that generation's identity.
2. Clone the private data needed for preparation. Format the ready result using the existing formatter, calculate its bounded terminal-safe preview, and prepare the returned facts with result state `collected`.
3. Validate that the same generation and ready result are still selected before committing. All formatting, projection, preview preparation and cloning must have succeeded.
4. Commit the result state and preview, clear the full result and partial capture, then permit eligible work to be scheduled. Return the content and facts prepared for the consumed generation.
5. Preserve manager notification and tombstone pruning order. Subscribers may observe the next generation after release while the collection response identifies the consumed generation.

The result content is formatted from the ready record, matching existing content including the result-state line. The retained metadata reflects the completed collection. No caller-visible reference to mutable private manager state escapes preparation.

```
subagent_control
    -> collect
         prepare content, metadata and preview
         commit generation result release
         pump eligible follow-up and notify
    <- content + bounded facts (consumed generation)
```

A failed preparation leaves the generation ready with the same result and queue barrier. It emits no release notification and consumes no follow-up. When called by a tool, handle failures per item:

| Failure | Tool behavior |
|---|---|
| Unknown session or no ready result | Existing bounded diagnostic and continue the batch. |
| Selected-result cloning or formatting fails | Fixed safe collection-failure diagnostic and continue the batch. The result remains ready to retry. |
| Preparing bounded facts or preview, or confirming selection fails | Fixed safe collection-failure diagnostic and continue the batch. The result remains ready if still selected. |

Use a narrow structured collection failure reason to distinguish preparation or release failures from validation failures. Do not expose underlying error text in the tool response. The command outcomes spec subsequently unifies expected manager rejection classification. The mutation step occurs after all result-dependent fallible work, with no external formatter or callback invoked during commit. Once release commits, the already-prepared content and metadata belong to that successful collection. Its result must not become inaccessible because a subsequent notification or scheduling effect fails. Continue the manager's existing listener-failure containment and keep committed result state coherent.

Discard does not prepare, expose or format a result. Its result-release behavior and return snapshot survive the refactor.

### Batch collection and privacy

`controlJobs()` continues to iterate requested IDs in order, retaining successful earlier collections when a later normal operation fails. Unknown IDs and unavailable results are reported as before. A preparation failure no longer aborts the batch: return earlier successes, include a safe diagnostic for the failed item, and process the remaining IDs. Batch output continues to use `capCollectedPayloadWithDiagnostics()` and the shared 50 KiB UTF-8 budget, including diagnostic text. `Collected` means the manager released the ready result; it does not guarantee that every byte was displayed. Batch truncation does not undo collection or block a queued follow-up.

Only bounded renderer details enter `details.jobs`. Full collected text belongs to content. Private task bodies beyond the existing bounded preview, profiles, stderr, raw result records and report messages cannot appear in renderer details. Status continues to expose a bounded result preview only following successful collection, for as long as that generation is current.

## Verification

Use existing tests as the behavioral contract. Replace assertions about the two-call protocol with assertions against collection and the injected formatter seam, retaining coverage of exact capture data where it matters.

- Successful collection identifies the correct generation and returns its output before a queued follow-up can replace current work.
- Formatting or metadata preparation failure preserves the ready result and blocked queue, with no release notification. A retry releases it once.
- When formatting the middle item of a batch fails, earlier and later successes are returned, a safe diagnostic replaces the raw error, and the failed item remains ready to retry.
- Batch truncation does not undo collection or block an eligible follow-up. Renderer details still identify the consumed generation without rereading the session.
- A second collection of consumed work is rejected. Discard never invokes the formatter.
- Cancelled and failed generations retain the expected partial result, telemetry and diagnostic content when explicitly collected.
- Input/output limits, sanitized metadata, bounded previews, and private-data exclusion are preserved for collected and batched results, including eight maximum-size results and mixed successes/failures.
- The persistent child integration scenario collects generation 1, continues the same child, and collects generation 2. No peek or inspection of private state is needed.

Run focused manager, tool, and output tests, then `npm run test:unit`, `npm run typecheck`, and the existing integration test when its Pi credentials are available.

## Implementation scope

Primary files are `src/subagent-manager.ts`, `src/output.ts`, `src/tools.ts`, the bounded job-detail projection, and their existing tests. The command outcomes spec can follow this change and use the single collection operation. Exact pure projection file naming and test fixture migration are left to implementation.
