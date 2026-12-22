# Manager Command Outcomes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the manager report what each command did or why it was rejected, without Pi tools inferring the answer from status or exception wording.

**Architecture:** Keep the manager, scheduler and tool seams. Add typed validation failures, track send selections only for the lifetime of the calling command, and capture cancellation responses against the generation being cancelled. Pi tools render those results using the existing response shapes.

**Tech Stack:** TypeScript, Node.js, Pi tools, `tsx --test` and `node:assert/strict`.

**Spec:** [Manager Command Outcomes](../specs/2026-12-21-manager-command-outcomes-design.md)

## Global Constraints

- Execute after [Generation Result Collection](2026-12-21-generation-result-collection.md) lands. Start from `collect(id): PreparedCollection` and the shared detail-facts projection; do not implement a second collection path. The generation/help and RPC lifetime refactors are not prerequisites.
- Preserve the existing Pi tool parameter schemas, responses, batching, scheduling and child transport behavior.
- Preserve generation numbering, the one-follow-up limit, the one-uncollected-result barrier, help behavior, cancellation precedence, wait semantics and parent shutdown rules. No automatic transport retries.
- Keep expected rejection facts bounded at display time and free of task bodies, report messages, transport text, profile secrets and child captures. Do not expose raw failures or add new public wording.
- Keep enqueue, profiles, inbox, status, dashboard and widget behavior out of scope. No command bus or retained generation history.

## Review Focus

- A redirect acknowledgement arrives after a successor has started: the response still identifies the steered generation (Task 2).
- The same message text (including empty text) is submitted for two jobs: only the actual selected command is reported as started (Task 2).
- A rejected abort reports failure after another generation starts: its rollback and cleanup cannot alter or detach the newer cancellation (Task 3).
- A child failure imitates a known validation message: only a genuine manager rejection gets the specific Pi diagnostic (Task 1).
- A cancel batch closes a later job during notification: validate that ID at execution time, keep earlier successes, and continue in order (Task 1).

## File Map

- `src/subagent-manager.ts` — typed command validation, send selection identity and snapshots, generation-scoped abort outcomes.
- `src/tools.ts` — translate typed failures and send dispositions into existing text and details; remove preflight reads.
- `test/subagent-manager.test.ts`, `test/tools.test.ts` — contract and public compatibility tests. Reuse `test/helpers/controlled-session.ts`; gate steer/abort in the relevant test with locally controlled promises, not sleeps.
- `test/integration.test.ts` — existing persistent-session verification; no interface change needed for callers that ignore the send return.

---

### Task 1: Replace message matching with structured validation

**Files:** Modify `src/subagent-manager.ts`, `src/tools.ts`, `test/subagent-manager.test.ts`, `test/tools.test.ts`.

**Interfaces:** Export `ManagerCommandRejection extends Error` from `src/subagent-manager.ts`, with `constructor(reason: ManagerRejectionReason, message: string)` and readonly `reason: ManagerRejectionReason`. Use a discriminated object with `kind`:

| `kind` | Extra fields |
| --- | --- |
| `unknown_session`, `duplicate_wait_id` | `id: string` |
| `session_state` | `id: string`, `state: SessionState`, `action: "send" \| "cancel" \| "close"` |
| `queued_follow_up`, `queued_help_reply`, `redirect_not_running`, `redirect_no_child`, `no_cancellable_work` | None (tools already have the ID) |
| `no_ready_result` | `id: string`, `generation: number`, `action: "collect" \| "discard"` |
| `reserved_shutdown`, `invalid_delivery`, `invalid_wait` | None |

Consumes the collection plan's `PreparedCollection` and `CollectionError`. Keep `CollectionError` for `preparation_failed` and `release_failed` only; collect validation uses `ManagerCommandRejection` like discard. Keep manager method signatures unchanged in this task.

- [ ] **Write manager tests.** Update existing validation assertions to check `instanceof ManagerCommandRejection` and `error.reason`, rather than matching `.message`. Table-test all reason kinds, keeping synchronous discard/collect assertions separate from promise rejections. Pin, for example, `assert.deepEqual(error.reason, { kind: "no_ready_result", id: "job-1", generation: 1, action: "discard" })`; empty wait yields `{ kind: "invalid_wait" }`, and duplicate wait yields `{ kind: "duplicate_wait_id", id: "job-1" }` before any waits are installed. Cover both redirect guards without weakening the manager's existing eligibility checks. Reassert that collection preparation and release failures are `CollectionError` and retain their respective classifications.
- [ ] **Write tool tests.** In `redirect transport errors cannot spoof manager validation`, reject `steer()` with `new Error("Unknown subagent session: job-1")`; assert the text is `Unable to send message. Check the job status and try again.`, not the unknown-job diagnostic. Exercise fatal channel failure with the existing runner fixtures and assert the fixed safe response, with no private cause or payload. In `cancel batch validates each job when its turn comes`, submit `["job-1", "job-2", "job-3"]`; when cancellation of job 1 is published, close queued job 2. Assert success details contain job 1 then job 3, and the only diagnostic is `Unable to cancel job: job-2. Check the job status and try again.` Guard the subscriber against repeated entry. Add a separate no-preflight assertion with `manager.get` set to throw during control; include an unknown ID between successful IDs. Preserve existing exact diagnostic, collection retry and wait abort/timeout tests.
- [ ] **Run red.** `npm exec -- tsx --test test/subagent-manager.test.ts test/tools.test.ts` — new assertions fail because errors lack typed reasons, a foreign error spoofs one, or control reads before acting.
- [ ] **Implement manager rejection classification.** Change validation throw/reject sites in send, cancel, close, discard, collect and wait only. Preserve validation precedence and current internal message text where useful. In cancel, both missing work and missing running child map to `no_cancellable_work`. Do not move wait validation into its subscription path or convert observation/programming errors into command validation. Leave expected close idempotence and transport errors unchanged.
- [ ] **Implement tool mapping.** Replace the three regex classifiers with `instanceof ManagerCommandRejection` and switches, following the spec's diagnostic table and exact existing strings in `src/tools.ts`. Do not print `.message` or `.cause`. Preserve the byte check and reserved shutdown precedence. Remove the control `get` preflight; classify unknown IDs before action-specific fallbacks. Iterate sequentially as today, preserve prepared collection details and output caps, and leave unexpected wait errors propagating. Keep send's successful state inference until Task 2.
- [ ] **Run green.** Re-run the red command and `npm run typecheck`; expect zero failures/errors. After review, stage only the four task paths and commit `refactor: classify manager command rejections`.

### Task 2: Return the exact send decision

**Files:** Modify `src/subagent-manager.ts`, `src/tools.ts`, `test/subagent-manager.test.ts`, `test/tools.test.ts`.

**Interfaces:** Consumes Task 1's `ManagerCommandRejection`. Export `SendOutcome = { disposition: SendDisposition; session: SubagentSessionSnapshot }`, where `SendDisposition` is `"follow_up_started" | "follow_up_queued" | "redirected" | "help_reply_sent" | "help_reply_queued"`. The session ID and generation number are `session.id` and `session.generation.number`. `send(id: string, message: string, delivery?: "follow_up" | "redirect"): Promise<SendOutcome>` defaults to `follow_up`. In the tool, `formatSendContent(disposition: SendDisposition, id: string): string` replaces the before/after boolean interface.

- [ ] **Write manager send tests.** Extend existing follow-up/help/redirect fixtures and pin these `(disposition, generation, facts)` tuples:
  - Immediate follow-up: `("follow_up_started", 2, running)`; capacity-blocked eligible follow-up: `("follow_up_queued", 2, queued)`; follow-up behind active work or a ready result: `("follow_up_queued", 1, queuedFollowUp === true)`.
  - Help furnished via either delivery mode: `("help_reply_sent", 1)` if selected, even if the prompt settles synchronously or raises a new help request. Capacity block yields `("help_reply_queued", 1, waiting_for_parent)`.
  - `queued follow-up survives queue removal in the send outcome`: fill four slots, queue an eligible follow-up, close it from a synchronous subscriber after observing its queued generation, and assert `follow_up_queued`, generation `2`, state `closing` or `closed` as set by the fixture, and no prompt for the removed work. In a separate reentrant fixture, submit a help reply from a synchronous callback inside the pump; assert it reports queued if its own pump is guarded and it only gets selected later.
  - `equal prompt texts do not share send selection`: leave one free slot and two eligible sessions; use an empty follow-up for each. Assert the first is started and the second is queued, each for its own session and generation 2. Do not infer queue presence from string truthiness.
  - `late steer acknowledgement retains the steered generation`: defer `steer()`, emit gen-1 settlement, release its result and start gen 2, then acknowledge. Assert `redirected`, snapshot generation `1`, live generation `2`. For rejected steer, assert the original failure, not a disposition.
- [ ] **Write a tool seam test.** In `subagent_send renders its outcome without reading status`, arrange a capacity-blocked eligible follow-up then replace `manager.get` with a throwing stub during `sendJob`. Assert exact `Queued follow-up for job: job-1.` and the existing public details for generation 2. Keep the existing synchronous help, no-private-text and rejected-redirect tests.
- [ ] **Run red.** `npm exec -- tsx --test --test-name-pattern="send|follow-up|help reply|steer acknowledgement|prompt texts" test/subagent-manager.test.ts test/tools.test.ts` — assertions fail on the missing outcome or tool reads.
- [ ] **Implement the manager outcome.** Track the submitted work by identity, not by its payload. Follow the same queue entry from pending follow-up through generation allocation to prompt selection; distinguish an allocated generation from the generation blocking eligibility. Mark selection before any callback from that dispatch. For help, bind selection to the submitted reply and leave reply acknowledgement, rejection and new-help handling unchanged. Freeze local queued/started facts when this command's synchronous pump/notification path returns. For redirect, bind to the target before calling `steer`, freeze after acknowledgement, and let its existing error path propagate. If the relevant generation is replaced while the command is outstanding, retain the last result-free snapshot before replacement; do not keep snapshots after the command has finished. Preserve existing prompt payloads, guards, FIFO order and concurrency limits.
- [ ] **Implement direct rendering.** In `sendJob`, use the outcome to choose the existing string and pass `[outcome.session]` to the existing response projection. Remove both `manager.get` reads and the before/after help and follow-up classification. Do not widen public details or return a manager snapshot directly as tool details.
- [ ] **Run green.** Re-run the red command, then `npm run test:unit` and `npm run typecheck`; expect zero failures/errors. After review, stage the four task paths and commit `refactor: return authoritative send dispositions`.

### Task 3: Pin cancellation outcomes to the affected work

**Files:** Modify `src/subagent-manager.ts`, `test/subagent-manager.test.ts`, `test/tools.test.ts`.

**Interfaces:** Preserve `cancel(id: string): Promise<SubagentSessionSnapshot>` and Task 1 validation. Use a private per-attempt record associated with its generation, with a shared `Promise<SubagentSessionSnapshot>` and a saved settlement snapshot. Existing close/discard signatures and tool projections stay unchanged.

- [ ] **Write active cancellation tests.** In `cancel joins from the cancelling notification`, call `cancel` again in a guarded synchronous subscriber. Defer the child abort, drain a microtask turn, assert one `abortCalls` and neither command resolved, then acknowledge. Assert equal snapshots with generation `1`, state `cancelling`; repeat with rejection and assert both reject with the same error object. In `cancel preserves the settled generation across a second active abort`, settle gen 1 before its abort acknowledgement, discard its ready result from a guarded subscriber, and start gen 2. Issue a second cancel before releasing the first acknowledgement and assert two abort requests. Acknowledge the old abort first, assert gen 1 `cancelled` with the captured `ready` state, and assert another cancel of gen 2 still joins its pending abort. Add a variant where the old abort rejects normally: the old command rejects, gen 2 stays `cancelling`, and a repeat does not issue a third abort. Use existing fatal-channel tests to pin channel-level failure and slot retention separately.
- [ ] **Write queued and tool outcome tests.** In existing queued work, help-reply removal and queued-follow-up removal tests, assert the return is the post-removal snapshot even if a synchronous subscriber changes live state afterward: generation number, `queuedFollowUp`, and `generation.state` match the affected work. Keep existing queued cancellation precedence assertions. In `control cancel reports the removed generation after follow-up starts`, cancel a queued gen 1 with a preserved follow-up that the scheduler promotes and assert the tool details still identify cancelled gen 1, not gen 2. Extend the existing ready-result and close tests to pin that ordinary discard/close snapshots and idempotence remain unchanged.
- [ ] **Run red.** `npm exec -- tsx --test --test-name-pattern="cancel|close|discard" test/subagent-manager.test.ts test/tools.test.ts` — the new assertions fail on early return, wrong generation/facts, or stale cleanup.
- [ ] **Implement cancellation capture.** Install the joinable attempt before notifying `cancelling`; preserve notification-before-abort order and route synchronous throws and asynchronous failures through the attempt. At acknowledgement, return the affected generation's `cancelling` snapshot if it has not settled; otherwise return its recorded cancelled snapshot. At cancelled settlement capture after result/usage/finish state is set but before pumping or notifying, including close paths that mark the affected generation cancelled while the attempt is pending. Before notifying for any queued removal, copy the post-removal snapshot. An older attempt's normal rejection or cleanup may only roll back or clear that same current attempt, never a successor's. Preserve existing fatal channel handling, cancellation precedence, close behavior and active-slot release rules. Settle the shared outcome for all joiners; no generation history.
- [ ] **Run green.** Re-run the red command, then `npm run test:unit` and `npm run typecheck`; expect zero failures/errors. When configured, run `SIMPLE_SUBAGENTS_INTEGRATION=1 npm exec -- tsx --test test/integration.test.ts` in Bash and verify the persistent-session case runs rather than skips. Otherwise record that it was not run. Review the three-task diff against the spec, including unchanged tool schemas, status projections, wait behavior, and collection failure/retry. After review, stage only the Task 3 paths and commit `fix: preserve generation-scoped cancellation outcomes`.
