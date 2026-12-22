# Concentrate Generation and Help Transitions

**Date:** 2026-12-21
**Status:** Proposed

## Summary

Give each session's current generation one internal module that owns the work-state transitions, pending help, prompt-resume accounting, partial result, and ready-result lifecycle. Keep session lifetime and global scheduling in `SubagentManager`. The intent is to give the manager fewer independent flags to coordinate across command handlers and child events while preserving the existing persistent-session behavior.

## Current behavior and motivation

`InternalSession` in `subagent-manager.ts` tracks the current `SubagentGeneration` and several separate help, prompt, capture and queued-work fields. Parts of pending help are mirrored on the public session snapshot. The manager edits these across `send`, `cancel`, `promptGeneration`, `handleEvent`, `addReport`, child failure, close and follow-up scheduling.

The most delicate transitions are help requests becoming actionable only after settlement, retrying a rejected help reply without doubling usage, preserving a partial result across a resumed run, and avoiding erasure of a newly selected help report that arrives while a reply is being accepted. The current tests already exercise these cases. The refactor should make the decision rules local and preserve those tests as the behavior contract.

## Goals

- Concentrate the current-generation and help state in one authoritative implementation.
- Keep one actionable help selection per run, one queued normal follow-up per session, and one ready uncollected result.
- Make transitions observable through the existing manager commands, snapshots and events.
- Preserve synchronous child events, scheduling order, retry behavior, report accounting and telemetry.
- Reduce the number of mutable fields manipulated directly by upper-level manager paths.

## Constraints and non-goals

Follow the [persistent sessions design](2026-08-07-long-lived-subagent-sessions-design.md), the current README and existing lifecycle regression tests. The current `SessionRunner` and `RunningSubagentSession` interfaces, Pi tool schemas and visible behavior are fixed.

This spec builds on [generation result collection](2026-12-21-generation-result-collection-design.md) and [manager command outcomes](2026-12-21-manager-command-outcomes-design.md). Keep those caller interfaces stable during the refactor. There will be no new external adapter or configurable state-machine framework, multiple follow-up slots, generation history, durable sessions, automatic retry, or changed scheduler limits.

## Approaches

1. Extract individual flag-reset and state helper functions. This makes individual methods shorter, but callers still need to understand which helpers to invoke and in what order.
2. Move the whole manager into a generic state machine including child processes and scheduling. This could centralize all transitions but mixes per-generation invariants with independent process and multi-session concerns.
3. **Proposed: introduce one private per-session work module.** It owns exactly the state and rules of the current generation, help and retained work, using explicit transition outcomes. The existing manager orchestrates the session registry, scheduler and effects.

## Design

### Ownership and seam

Within each manager entry, introduce a private generation/work owner. It owns:

- The current generation record, timestamps, work state, usage, reported model, activity, and the result state.
- The current prompt, queued follow-up payload, pending help selection and queued help reply.
- Prompt-local resume baseline, last valid partial result and generation-scoped report dedupe.
- Result readiness and release, generation increment, and reset of generation-local state.

The session snapshot is assembled from the owner's current facts and the manager's session metadata. Pending help identity/question and current generation are derived from that authoritative state, avoiding parallel writable copies. Public snapshot types and privacy rules remain compatible. Internal representations may reuse existing types.

`SubagentManager` continues to own opening/closing/failure of the child session, process handles and active-slot reservations, FIFO ready/follow-up queues, global capacity, registry/tombstones, event delivery, subscriptions and wait orchestration. It owns the bounded unread inbox and its record-byte accounting, while the work owner supplies report deduplication and protected help identities.

The private seam accepts meaningful actions/events and returns transition facts or requested effects. For example, selecting a prompt for dispatch records its generation and run identity, settlement determines whether to pause for help or make a result ready, and result release determines follow-up eligibility. The manager applies queue, child, and notification effects in their current order. Internal transition helpers need no second public interface for testing.

### Work lifecycle

```
queued -> running -> completed
              |  -> cancelled (via cancelling)
              |  -> failed
              v
        waiting_for_parent
              |
              +-- help reply --> running (same generation)
```

A normal follow-up stays separate from active work and becomes the next numbered generation only when current work is settled and no ready result blocks it. The next generation can be created in state `queued` before an active slot is available, preserving existing generation allocation and FIFO order. The manager retains one FIFO follow-up position per session, and a session's pending payload lives with the work owner. A redirect acts on running work only, unless the session is waiting for help and either delivery mode is interpreted as a reply.

Use the same work-selection rule for cancellation and for the snapshot's `cancellable` flag. Preserve the command's precedence: active work first, then a queued help reply, then the queued current generation, then its pending normal follow-up. In particular, if generation 2 is queued and a follow-up is pending behind it, cancel generation 2 and leave the follow-up eligible to become generation 3. A cancelled current generation is captured as the command outcome before pumping preserved follow-up work. Cancelling running work retains its active slot until child settlement or confirmed failure; cancellation acceptance alone does not free capacity.

A prompt that fails normally transitions fresh work to failed or restores help waiting for a rejected reply. Fatal command-channel failure records the existing channel-failed condition, ignores subsequent child work events, and retains any reserved active slot until actual child exit. Keep the current eligibility of commands while the session remains open pending exit. A later attempted dispatch through an already failed channel is rejected by the runner and cannot execute; its active reservation remains until confirmed exit. Earlier settlement, result release, and command eligibility during this interval retain their existing behavior. Changing the public policy for commands during a fatal-but-not-yet-exited channel is outside this refactor.

### Help and run identity

A generation may include multiple runs through help and reply cycles:

1. An accepted report is deduplicated in the current generation and inserted into the inbox. The first eligible help in that run is selected. Additional help reports remain inbox-only.
2. Actual agent settlement moves selected help into pending/answerable state, unless cancellation takes precedence. The manager releases the active slot and emits one help-waiting event after state changes, so an immediate handler can reply safely without starting a new parent turn.
3. A reply queues or begins a resumed prompt in the same generation. At dispatch, the owner records which question it is answering and preserves the existing usage and partial-result fallback. It resets selection for the resumed run so a new help report can be selected.
4. A published next question is immediately answerable, subject to scheduler capacity, even if the previous reply's prompt acknowledgement is still outstanding. The dispatched reply no longer occupies the queued-reply slot. Ordinary acknowledgement or rejection may only change state owned by that run; neither may clear a newer reply or question or release a newer run's active slot. Fatal command-channel failures still apply to the child connection. If a reply rejects normally before its run settles, restore the original answerable question and permit retry without adding prior usage twice. Clear any help candidate selected by that failed run, but leave its report in the inbox if unread; it must not block or become the next answerable question on retry.
5. A subsequent settled run repeats this cycle or completes the generation and makes one result ready.

Use an explicit private run/attempt identity or equivalent transition guard to ensure callbacks cannot apply stale prompt results to a later run or generation. Follow the existing timing of command acceptance, settlement, queue advancement and synchronous event delivery. The manager must publish state before help/failure event subscribers run and must remain safe when they reenter.

### Capture, reporting and results

- Each runner prompt supplies prompt-local telemetry. The work owner adds a preserved baseline exactly once per resumed run and uses authoritative settled telemetry. A failed reply or retry must not double count it.
- The last valid partial result remains available if the child exits before a resumed prompt supplies replacement data. Resumed output and stderr follow existing replacement semantics, with existing byte and truncation accounting.
- Current-generation activity starts fresh for new work. Report dedupe is retained during redirects and help reply cycles, and reset on a new generation. The runner's own normalization and dedupe remain in place as defense at its seam.
- The manager inbox retains generation-tagged records, byte/item bounds and oldest-first reading. Progress is evicted before inactive help. Protect the exact selected and pending help records during any overlap, matching by generation and report ID rather than report ID alone. A reused ID does not protect older generations' reports. Keep both inbox limits enforced. Reading the inbox does not clear actionable help.
- Collection and discard release only the current ready result and partial capture. Collection retains its bounded preview. Discard exposes no result. The owner reports eligibility for a queued follow-up after release, with the manager responsible for pumping.

### Close and child failure

Close initiation clears queued work, pending help and retained captures. Confirmed orderly close or failed close applies existing cancellation and discarded-result behavior. The manager manages potentially-live children and confirmed process exit. On an unexpected child death or rejection of the runner's `closed` promise outside explicit close, preserve any existing `ready`, `collected` or `discarded` result state. If the current generation's result state is `none`, mark the work failed and build the existing bounded partial result, including when the prior work was terminal after a queued cancellation or rejected fresh prompt. This is the existing result-state-based failure policy. Clear answerable help and queued work and trigger at most one safe session-failure event. No late output, telemetry or callback can revive closed or failed work.

## Verification

Keep tests through `SubagentManager` and the existing ControlledSession adapter as the principal behavioral surface. Replace any tests that inspect restructured private data with equivalent outcome assertions.

- First help selection, inbox-only subsequent reports, settlement-before-help event, immediate replies and repeated help cycles.
- Reply to a synchronously published next question before the previous reply is acknowledged; delay the previous success or ordinary rejection until the newer run starts and verify its question, reply and active slot are unaffected.
- Report new help during a reply that rejects before settlement; verify the original question is retryable, the failed run's report stays inbox-only, and fresh help on retry can become answerable.
- Exact usage accounting, fallback partial capture on exit, replacement by resumed output/stderr, previous-generation capture isolation.
- Queued reply cancellation, running cancellation, result barrier and FIFO scheduling. When a queued current generation and a pending follow-up coexist, verify the snapshot is cancellable and cancel returns the cancelled current generation while preserving the follow-up.
- Dedupe reset, protected help eviction, read ordering, bounded previews and snapshots. Reuse report IDs across generations under inbox pressure and verify older matching records remain evictable, current protected help survives, and neither inbox limit is exceeded.
- Fatal channel failure capacity retention, close during help, unexpected child death, reentrant event subscribers, shutdown and tombstone behavior.

In particular, retain the existing scenarios in `test/subagent-manager.test.ts` under the tests for help resume/rejection, synchronous settlement, follow-up barriers and close. Run `npm run test:unit`, `npm run typecheck`, and the configured integration test.

## Implementation scope

Primary files are `src/subagent-manager.ts`, `src/types.ts`, the private generation module and existing manager/tool tests. The builder chooses the private type shape and exact transition function names, keeping per-session invariants together and leaving global scheduling at the existing manager seam.
