# Generation Result Collection Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Collect the current ready generation in one synchronous manager call without losing earlier results when a later batch item fails.

**Architecture:** Prepare detached content, a retained preview, and safe response facts before releasing the selected result. The tool maps those facts to renderer details and applies the existing shared output budget. Swap the manager API and all callers in one task; the old API has no remaining consumer.

**Tech Stack:** TypeScript, Node.js `structuredClone`, `node:test` via `tsx`, existing controlled-session and Pi RPC test adapters.

**Spec:** [Generation Result Collection](../specs/2026-12-21-generation-result-collection-design.md)

## Global Constraints

- Preserve the eight-open-session and four-active-generation limits, FIFO scheduling, ready-result barrier, and one-result retention policy.
- Preserve the Pi tool schemas, existing diagnostic wording, result previews, capture notices, and per-result and shared 50 KiB UTF-8 budgets. A batch now continues after preparation failure.
- No durable results, generation history, streaming collected output, atomic multi-job transactions, or general privacy module.
- No command-outcome refactor, scheduler changes, or new dependencies. Discard must not prepare or expose result content.

## Review Focus

- **Reentrant replacement:** follow-up dispatch during release must not change the generation named in the response (manager test).
- **Stale selection:** a formatter that reenters and discards the selection must not let the outer collect release a later result (manager test).
- **Post-release effect failure:** a synchronous scheduling error after commit must not make prepared content inaccessible (manager test).
- **Formatting failure in a mixed batch:** earlier and later successes survive; the failed result and its queue barrier survive for retry (tool test).
- **Budget and privacy:** truncation must not undo release; metadata must stay bounded and omit private result fields (tool tests).

---

### Task 1: Replace peek-and-collect with prepared collection

**Files:**
- Create: `src/job-detail-facts.ts` — shared bounded job facts projection.
- Modify: `src/subagent-manager.ts` — selection, preparation, commit, and collection-specific failures.
- Modify: `src/tools.ts` — shared projection for existing renderers and direct mapping of prepared collections.
- Test: `test/subagent-manager.test.ts`, `test/tools.test.ts`, `test/integration.test.ts`; run existing formatter regressions in `test/json-output.test.ts`.

**Interfaces:**
- `prepareJobDetailFacts(session: Readonly<SubagentSession | SubagentSessionSnapshot>, task?: string): JobDetailFacts` in `src/job-detail-facts.ts`. Facts: `id`, `sessionState`, `generationNumber`, `workState`, `resultState`, `taskPreview`, and optional `launchModel`, `launchThinkingLevel`, `launchThinkingSource`. Reuse existing state and launch types and `boundedPreview`; do not include a renderer `state` field. Import manager snapshot types only as types.
- `SubagentManager.collect(id: string): PreparedCollection`, where `PreparedCollection` is `{ content: string; facts: JobDetailFacts & { resultState: "collected" } }`.
- Add `formatResult?: (session: SubagentSession) => string` to the existing manager constructor options; default to `formatCollectedResult`. It is synchronous, pure, and called only with a detached ready session.
- `CollectionError` in `src/subagent-manager.ts` with `reason: "unknown_session" | "no_ready_result" | "preparation_failed" | "release_failed"`; preserve matching existing validation messages for manager callers. Tools render fixed diagnostics, not the error's text or cause. Leave discard validation and other command errors unchanged.

- [ ] **Step 1: Write failing manager contract tests.** Reuse the controlled-session fixtures and generation barrier setup near the old peek tests. Use an injected formatter that delegates to `formatCollectedResult` when not injecting a failure. Pin these cases:

  ```ts
  // "collect returns the consumed generation even when release advances the session"
  assert.equal(collected.facts.generationNumber, 1);
  assert.equal(collected.facts.resultState, "collected");
  assert.match(collected.content, /first result/u);
  assert.equal(manager.get("job-1")?.generation.number, 2);

  // "collect preparation failure keeps the result ready and blocks follow-up until retry"
  assert.throws(() => manager.collect("job-1"), { reason: "preparation_failed" });
  assert.equal(manager.get("job-1")?.generation.resultState, "ready");
  assert.equal(notifications, beforeCollect);
  assert.equal(manager.get("job-1")?.generation.number, 1);
  // Disable the injected failure before retrying.
  assert.match(manager.collect("job-1").content, /still ready/u);
  assert.equal(manager.get("job-1")?.generation.number, 2);
  ```

  Add `collect rejects a stale selection without releasing replacement work`: during formatting, discard generation 1 and let a queued generation 2 settle; assert `release_failed` and generation 2 still `ready`. This deliberately violates formatter purity to pin the selection guard. Add `collect returns prepared content when a post-commit scheduling effect throws`: inject a one-shot synchronous effect failure (e.g. the injected clock only during follow-up allocation); assert the original content is returned and no retry can collect generation 1 again. Keep the existing release-preparation failure test (move its fault injection to the preview/facts stage) and discard test (assert zero formatter calls).

- [ ] **Step 2: Write failing tool and integration tests.** Replace the peek/collect mocks in the collection tests with the formatter seam or typed collection errors, as appropriate. For `a formatting failure in the middle of a batch preserves other results`, use three ready jobs; throw `Error("PRIVATE_FORMAT_FAILURE")` only for the second, with its follow-up queued. Assert:

  ```ts
  assert.deepEqual(result.details.jobs.map(({ id }) => id), ["job-1", "job-3"]);
  assert.deepEqual(result.details.diagnostics, [
    "Unable to collect job: job-2. Check the job status and try again.",
  ]);
  assert.match(result.content[0]!.text, /first result[\s\S]*third result/u);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_FORMAT_FAILURE/u);
  assert.equal(services.manager.get("job-2")?.generation.resultState, "ready");
  ```

  Disable the fault, retry job 2, and assert its original text returns and its follow-up becomes eligible. Extend `control collection caps eight maximum-size results before collecting all snapshots`: queue a follow-up for a job whose text is clipped, assert the shared cap (`Buffer.byteLength(text, "utf8") <= 50 * 1024`), eight collected details for generation 1, and advancement of that job to generation 2. Preserve unsafe-string and allowlist assertions, capture notices, and diagnostics budget tests. In `test/integration.test.ts`, remove both peeks; assert `facts.id` is the original session ID, `facts.generationNumber` is 1 then 2, and both `content` strings contain `token`. Keep the checks that the child remains open between collects and closes explicitly.

- [ ] **Step 3: Verify red.** Run `npm exec -- tsx --test --test-name-pattern="collect|collection" test/subagent-manager.test.ts test/tools.test.ts`. Expect failures on the missing prepared return shape or a formatting failure aborting the batch, not fixture failures.

- [ ] **Step 4: Implement the manager and projection.** In `collect`, validate and save entry, generation, and ready-result references. Clone the selected session and run `formatResult` while the detached record says `ready`; classify clone/formatter errors as `preparation_failed`. Prepare the preview and shared bounded facts from the selected live record (not the formatter's mutable clone), forcing returned facts to `collected`. Recheck registry entry, generation and ready-result identity before commit; classify preview/facts or selection failures as `release_failed`. Commit `collected`, the prepared preview, and removal of full and partial capture without calling external code. Run pump, notification, and pruning in their existing order; contain synchronous post-commit effect failures locally so they cannot turn committed collection into a reported failure, and still attempt subsequent effects. Do not alter scheduler policy. Remove `peekReadyResult`. For existing manager tests, assert public content where possible; where exact raw telemetry, stderr, partial capture or truncation flags matter, capture the detached record through the injected formatter and delegate to the default formatter. Preserve existing validation and preview assertions.

- [ ] **Step 5: Migrate the tool.** In `controlJobs`, call `collect` once per collect ID, without the `get` preflight for that action. Build each collected `PublicJobDetail` from returned facts with `state: "collected"` and `task: facts.taskPreview`; reuse the same facts projection for existing non-collect renderers, keeping `publicState` in the tool. Preserve result order, existing delimiters and `capCollectedPayloadWithDiagnostics`. Use existing unknown-job and no-ready-result diagnostics for the corresponding typed reasons; all other collection errors get the fixed safe failure diagnostic. Never consume results for discard or change the other control branches. Remove the formatter import from `tools.ts`.

- [ ] **Step 6: Verify green and check integration.** Run `npm exec -- tsx --test test/subagent-manager.test.ts test/tools.test.ts test/json-output.test.ts`, `npm run test:unit`, `npm run typecheck`, and `git diff --check`; expect zero failures. Run `rg -n 'peekReadyResult' src test`; expect no matches. With Pi on `PATH`, configured credentials and authorization to make the live model calls, run `SIMPLE_SUBAGENTS_INTEGRATION=1 npm exec -- tsx --test test/integration.test.ts` in Bash; expect the persistent-session case to pass, not skip. Otherwise report it as not run.

- [ ] **Step 7: Commit the implementation and tests.** After review, stage the six paths from the task's file list and commit with `refactor: prepare generation results before collection release`. Do not stage unrelated changes.
