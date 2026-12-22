# Give Each Pi RPC Child One Lifetime Owner

**Date:** 2026-12-21
**Status:** Proposed

## Summary

Make one private per-child module own its process resources from readiness through confirmed exit. The production `PiRpcSessionRunner` continues to satisfy the manager's existing runner interface while child ownership replaces the parallel maps, closures and callback handoff currently required to coordinate commands, capture and cleanup.

## Current behavior and motivation

`PiRpcSessionRunner` maintains seven `WeakMap` stores keyed by process for pending commands, subscribers, output, telemetry, generation capture, reasoning state and report dedupe. `open()` separately owns readiness, stdout framing, stderr capture and temporary prompt cleanup. It passes six related values/callbacks to `session()`, which owns exit, shutdown and channel failure. Cleanup must remove the right listeners, maps, timers and retained data while potentially tracking a child that has resisted termination.

The public runner seam is already deep and tests can substitute process and timer dependencies. The friction is internal lifetime ownership. Consolidating that ownership lets the implementation express reset and release in terms of one child rather than synchronized process-keyed stores.

## Goals

- Give each child a single authoritative owner for its command correlation, parser, capture, subscriptions, timers and process observation.
- Keep `SessionRunner.open()`, `RunningSubagentSession`, `SessionEvent`, `SessionResult`, and `SessionExit` compatible for `SubagentManager`.
- Preserve readiness, normalized events, protocol and capture bounds, reporting, errors, idempotent close, signal escalation and delayed exit tracking.
- Reuse existing injected process, clock, timer and signal adapters.

## Constraints and non-goals

Retain the child process isolation and RPC choice from the [persistent session design](2026-08-07-long-lived-subagent-sessions-design.md). Production keeps the same Pi arguments, controlled child extension, allowed tools, model/thinking arguments and temporary prompt handling. The existing protocol, dependencies and process-tree termination behavior on Windows and POSIX remain in force.

The manager owns session policy, capacity and generation lifecycle. The runner owns transport and prompt-local capture. This refactor can proceed independently of the other manager deepening specs. It does not add a new wire protocol, external dependency, additional shutdown policy, child restart, durable context, new capture feature or text-sanitization framework.

## Approaches

1. Group the seven maps into one map while retaining the current closures and callback handoff. This reduces indexing boilerplate, but readiness, capture and exit still have divided ownership.
2. Introduce independent parser, command, capture and shutdown modules with interfaces between them. This can be useful internally, but would leave a coordinator responsible for synchronizing their lifetimes.
3. **Proposed: one private owner per child.** The owner holds the child-specific state and carries it continuously from opening to closure. Pure mechanics can remain functions, with no new public ports.

## Design

### Ownership

`PiRpcSessionRunner` remains the adapter through which the manager opens a session. It resolves the invocation and launch options using the current injected dependencies. A private child lifetime module is created for each launch attempt and owns:

- Spawned process identity, temporary prompt setup/cleanup, stream listeners, readiness timer and outcome.
- Stdout wire framing, stderr decoder and bounded capture.
- Pending commands and their correlation IDs, deadlines and promise settlement.
- Subscribers, assistant output, telemetry, active reasoning, generation capture and bounded report-ID dedupe.
- Close attempt, channel failure, signal escalation, process-exit observation and cleanup.

A successfully opened child returns the existing running-session interface. Methods and the observed `closed` promise refer to the same owner. The runner holds shared dependencies, with no process-keyed registry needed for child-specific state. Existing pure launch helpers, UTF-8 limits and signal delivery fallback mechanics can remain shared implementation details.

### Readiness and process exit

The owner observes streams and process events before writing the existing `get_state` readiness command. A valid successful response resolves opening, clears the readiness timer, removes opening-only listeners and cleans up the temporary prompt. Stdout parser state and stderr capture remain owned by the same child across the readiness transition. A response and subsequent records in one stream chunk are processed in order. Once readiness succeeds, an error from the original readiness write callback cannot undo it or fail the live channel. A new stdin error still follows the live-child rules.

A failed spawn or a child already confirmed exited during readiness rejects opening and cleans up owned resources. Preserve the current spawned-process adapter's readiness `error` handling as a spawn failure without tracked termination, as covered by the existing spawn-error regression. Do not extend that assumption to process errors after readiness or while tracking an already-live child. Readiness timeout, protocol failure or stdin failure after spawn retain the current `TrackedSessionOpenError` behavior when the process may still be alive. Prompt and capture resources must be released even when termination is resistant. The actual-exit promise resolves only when the retained child observer confirms exit, preserving manager capacity protection. Distinguishing a post-spawn/pre-readiness process error from a spawn failure would require a new observation in the adapter and is outside this ownership refactor.

### Event normalization and commands

Commands register their correlation ID and deadline before writing. Matching successful responses resolve the appropriate command only once. Rejected responses use the same fixed child-safe diagnostics and leave the child usable. Unrelated or malformed responses never settle another child's commands.

Successful prompt acceptance resets prompt-local output, telemetry, stderr and malformed-record count only when starting idle capture. An acknowledgement while capture is already active settles its own command without resetting capture or report dedupe. When starting idle capture, report dedupe resets only for a new manager generation. A help reply continues the same generation's dedupe memory. Output events, telemetry, activity, report events and final settlement retain their current shapes and ordering, including synchronous delivery and safe handling of throwing subscribers.

Stdout uses the existing byte-first framing and 128 KiB wire record limit. Oversized and malformed records are counted when capture is active and discarded without retaining raw text. Continue handling split UTF-8 sequences, CRLF, multiple lines per chunk and recovery at the next LF. Keep existing 50 KiB capture bounds and truncation metadata. Report IDs, messages, progress and reasoning metadata retain their current limits. Model reasoning text, tool arguments, results and unknown tool names remain excluded from ordinary activity.

The public prompt and steer paths continue to reject the reserved internal shutdown command. Internal graceful shutdown goes through the private lifecycle path with the same approved protocol form.

### Lifetime and cleanup

The owner distinguishes a close attempt from actual process death. Release of heavy data and confirmation of exit are independently observable lifecycle events.

| Scenario | Required behavior |
|---|---|
| Normal readiness | Opening resolves once; readiness resources are removed while persistent observation continues. |
| Normal close | Send internal shutdown, then existing TERM and KILL escalation if needed. Repeated close calls share one close attempt. Confirmed exit resolves `closed` and any pending close attempt. A command timeout during explicit close settles the pending commands but does not cancel or replace the close deadlines or change the exit to unexpected. |
| Unexpected exit | Reject pending commands once, retain bounded final exit diagnostics, release listeners/capture and resolve `closed` with unexpected classification. |
| Command timeout or stdin failure | Fail the channel once with existing typed failure, reject all correlated pending commands, discard private captures, terminate tracked process and retain actual-exit observation. Subsequent close does not reclassify it as expected. |
| Failed close attempt | Reject the close attempt with the existing diagnostic, release heavy resources, and keep a minimal safe observer for the actual later exit. Report that later exit as expected; a channel failure that preceded close is instead unexpected. |
| Late process error / EPIPE | Contain the error with the current safe handling. It must never falsely prove exit or re-enable commands. |

Keep current 10-second readiness and command deadlines and 5-second escalation steps. Preserve the current distinction between explicit close escalation and tracked best-effort termination after failed readiness or channel loss. Existing signal delivery uses process trees when supported and falls back to the child PID or handle when appropriate. Retain Windows `taskkill` and POSIX process group behavior, including failed delivery and delayed actual exit. Once exit is confirmed or an escalation step is superseded, its asynchronous signal result must neither trigger fallback delivery nor fail the close attempt.

Resource release is idempotent. On confirmed exit, first snapshot the bounded final exit diagnostics; then clear live parser buffers, capture, dedupe and diagnostic references, pending command timers, subscribers and persistent stream listeners. Retaining the session handle retains the bounded exit result, not the live buffers. A minimal retained observer may still handle stdin/process errors and a confirmed close, without holding private captured content or invoking normal event reduction. Each child's exit state, timers and callbacks are isolated. Late callbacks must not double settle promises or affect a newly opened child.

### Framing cleanup

Production already uses the runner's byte-first parser. The standalone `src/json-stream.ts` parser has no production imports and is covered only by its dedicated tests. Retire it and those tests after verifying the production runner seam covers the relevant framing behavior. Keep unrelated result-output tests in `test/json-output.test.ts`. The existing production parser behavior is the reference.

## Verification

Exercise the unchanged `SessionRunner` seam using the existing fake spawned process, clock, timers and signal adapters. Preserve the existing runner tests as the behavior contract, consolidating only tests whose sole purpose is the unused parser.

- Readiness success, malformed response, callback/write failure, timeout, partial prompt file cleanup, tracked late exit, records in the same chunk. Distinguish a late readiness write callback after success from a new stdin error.
- Isolated child command streams, split UTF-8, unknown response IDs, pending command rejection, timeout and fatal stdin errors.
- Prompt-local reset, dedupe across help reply and redirect, generation reset, bounded renderer activity, authoritative settled capture, malformed counts and oversized record recovery. Acknowledge a second prompt while capture is active and verify the command resolves without resetting data.
- Explicit close, duplicate close, actual exit observation, graceful shutdown, delayed asynchronous failure, TERM/KILL escalation, POSIX groups, Windows trees and fallback signals.
- Channel failure followed by close, failed close with a resistant child, late close and errors after resource release. Verify private captures are dropped while late observation survives. Keep an abort pending through explicit close and advance the clock through its command deadline and the close deadlines; a resistant child must still cause close to reject while `closed` waits for actual exit. Resolve deferred signal failures after KILL starts and after confirmed exit; assert neither can trigger fallback delivery or reject close. Verify bounded final diagnostics and live-buffer release separately on confirmed exit, including when the session handle remains reachable.
- Integration with `SubagentManager` preserves capacity until actual exit and persistent context across follow-ups.

Run `npm run test:unit`, `npm run typecheck`, and the persistent-session integration test with configured Pi credentials.

## Implementation scope

Primary files are `src/session-runner.ts`, its private child ownership implementation, `test/session-runner.test.ts`, and the now-unused parser and parser-only tests. The builder may choose the private owner type name and file placement, with the existing runner interface as the sole manager-facing seam.
