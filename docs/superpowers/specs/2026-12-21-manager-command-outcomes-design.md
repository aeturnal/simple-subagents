# Deepen Manager Command Outcomes

**Date:** 2026-12-21
**Status:** Proposed

## Summary

Make `SubagentManager` the source of authoritative command outcomes and expected rejection reasons. Tool adapters can render what occurred without reading mutable session state before and after a command or parsing English exception messages to reconstruct manager policy.

## Current behavior and motivation

`SubagentManager.send()` returns `Promise<void>`. In `tools.ts`, `sendJob()` reads a session before sending, awaits delivery, then reads it again to infer whether the message was a help reply, a redirect, or a started or queued follow-up. Immediate settlement and reentrant event subscribers make that inference delicate.

The tool also recognizes known errors by matching manager exception messages in `expectedWaitDiagnostic()`, `expectedSendDiagnostic()` and `expectedControlDiagnostic()`. The manager's diagnostic wording has become part of the interface in addition to its types and lifecycle behavior.

## Goals

- Report the disposition of the exact command at the point the manager handles it.
- Identify the generation or current queue barrier relevant to that command, even if synchronous events advance other state.
- Represent predictable manager rejections as structured data while preserving unexpected-failure behavior and safe tool wording.
- Remove tool-side pre/post state reconstruction and regex matching of manager error text in send, wait and control.
- Preserve the existing Pi tool parameter schemas, responses, batching, scheduling and child transport behavior.

## Constraints and non-goals

This is an internal interface change. Existing generation numbering, one follow-up limit, one uncollected-result barrier, help behavior, cancellation precedence, wait semantics, and parent shutdown rules remain in force. The public tool response text and renderer detail fields retain their established format. This spec assumes the single collection operation from [generation result collection](2026-12-21-generation-result-collection-design.md). The lifecycle and RPC refactors are independent of the outcome model.

Enqueue, profile discovery, inbox reading, status projection and a general application error framework are outside scope. There is no automatic retry of transport commands.

## Approaches

1. Expand the current error regular expressions and before/after comparisons. This keeps the current manager surface but continues distributing policy and race handling across callers.
2. Return a full command/event log for tool interpretation. This could describe every internal transition at the expense of a larger interface and more caller knowledge.
3. **Proposed: return authoritative dispositions and typed expected rejections.** Keep the current manager commands and concentrate decision knowledge where commands are accepted, queued, or rejected.

## Design

### Successful send outcome

`send(id, message, delivery)` returns a typed outcome with the command disposition, the relevant session ID and generation identity, and a result-free snapshot or the equivalent bounded facts required for the tool's response.

| Disposition | Meaning |
|---|---|
| `follow_up_started` | The submitted follow-up advances to a new generation and is dispatched immediately. |
| `follow_up_queued` | The submitted follow-up waits behind active work, the ready-result barrier, or scheduler capacity. |
| `redirected` | The child accepts the steer command for the running generation. |
| `help_reply_sent` | A reply to the pending help is selected for prompt dispatch within the existing generation. |
| `help_reply_queued` | A reply to the pending help is waiting for a scheduler slot. |

For help and follow-up dispatch, “sent” and “started” retain the existing meaning of selection for execution. They do not promise RPC prompt acceptance or successful completion. Redirect continues to await RPC acceptance. A follow-up blocked by active work or a ready result identifies the current generation and its queued-follow-up facts. Once eligible, the scheduler allocates the next generation even if capacity prevents immediate dispatch. In that case, `follow_up_queued` identifies the newly allocated generation in state `queued`, preserving the existing response details and generation numbering.

The manager decides disposition from the submitted command's own queue entry and dispatch decision. Use the same scheduler, with enough local command identity to distinguish its dispatch from synchronous settlement, a new help request, or reentrant activity. Freeze the disposition and latest facts for the selected generation when the command's own synchronous pump/notification path returns, or after successful RPC acknowledgement for redirect. If that generation has already been replaced, retain its last facts before replacement. A reentrant send that returns before the outer pump selects it reports queued, even if the outer pump subsequently selects it. `queued` records the scheduling decision, not a promise that the work is still queued when the response arrives. For example, if a synchronous subscriber closes the session after a capacity-blocked follow-up is queued but before `send()` returns, the disposition remains `follow_up_queued`; the snapshot can show that the session is closing and the queue entry is gone. Later outcomes remain observable through status.

When a queued help reply is selected, the manager's existing reply-acceptance and rejection handling retains authority over clearing or restoring pending help. A later rejection changes current status according to existing lifecycle rules. It does not retroactively turn an already returned dispatch disposition into a transport acknowledgement.

`sendJob()` checks the existing byte limit, invokes the command, and renders the disposition directly, using the result metadata to populate bounded details. The reserved internal shutdown message remains rejected at every existing path. The tool adapter does not need to read state before or after a successful send.

### Expected rejections

Introduce a narrow manager-owned typed rejection for expected command validation failures, with a discriminant and structured facts appropriate to the reason. An error can retain its current message for internal diagnostics during migration. The message is not used to determine public behavior.

Cover the following expected reasons:

- Unknown session and duplicate wait ID.
- Session state disallows send, cancel or close.
- Reserved child shutdown message.
- Queued follow-up or queued help reply already present.
- Redirect requires running work or a running child.
- No cancellable work.
- No ready result for collect or discard.
- Invalid delivery or wait input where the manager already rejects it.

Structured facts contain session ID, state, generation, or action only as needed. The tool continues to bound any displayed identifiers. No task bodies, report messages, transport text, profile secrets or child captures belong in expected rejection details.

A typed reason does not automatically get distinct public wording. Preserve the current Pi diagnostics and fallbacks:

| Command | Reasons with distinct public diagnostics | Existing fallback |
|---|---|---|
| Send | Unknown job, disallowed session state, reserved shutdown message, duplicate queued help reply or follow-up, and redirect without running work or a running child | Fixed safe delivery failure; invalid delivery remains excluded by the tool schema |
| Wait | Unknown job and duplicate ID | Propagate unmapped errors as today; empty ID lists remain excluded by the tool schema |
| Cancel | Unknown job and no cancellable work (including no cancellable running child) | Generic cancel failure, including disallowed session states |
| Collect / discard | Unknown job and no ready result | Collect preserves the collection spec's preparation/operation failure distinction; discard uses its generic failure |
| Close | Unknown job | Generic close failure, including disallowed session states |

Unexpected process and RPC failures retain their current error types internally, including fatal channel failures. The manager does not render Pi-specific wording.

### Other commands and batching

- Cancel, discard and close continue returning result-free snapshots and gain structured expected failures. Cancel captures the affected generation and its response facts before publishing a transition. For current queued work, a queued help reply, or a queued follow-up, retain the snapshot immediately after the cancellation/removal and before pumping or notifying. For active work, return `cancelling` if abort acceptance precedes settlement, or the affected generation's cancelled snapshot if settlement arrives first. Preserve that snapshot across a reentrant collect/discard and follow-up dispatch before the abort response. Make the cancellation joinable before publishing `cancelling`. A repeated cancel targeting the same generation joins that abort and observes the same outcome or failure; it does not issue a second abort. If a follow-up generation has already started when the next cancel arrives, that command targets the new generation under the normal rules, even if the previous abort is still awaiting acknowledgement. The temporary outcome belongs to the in-flight command and does not require retained generation history. This deliberately fixes the current ambiguity in those reentrant cases while preserving the ordinary cancellation outcome and error semantics.
- Collect returns the selected generation's prepared content and metadata from the collection spec.
- Wait preserves its operation, outcome, condition, timeout, elapsed time and per-job generation facts. The manager validates IDs once and retains tombstone protection, event-driven settlement, abort, timeout and subscription cleanup. Wait gains structured rejection classification only.
- Control processes IDs in input order, displays bounded diagnostics for unknown or ineligible IDs, retains successful earlier actions, and continues subsequent actions where current behavior does. Its unknown-ID validation uses the command's typed outcome instead of an extra preflight read that can become stale.

Tool response content and details derive from these outcomes. The status, inbox, dashboard and live widget remain separate safe projections for observation.

## Verification

- Run existing manager and tool suites as baseline; update interface assertions to use dispositions and reason codes at the manager seam.
- Cover immediate and capacity-blocked follow-ups, result-blocked follow-ups, accepted and rejected redirects, help replies queued for capacity, and synchronous help reply settlement or a new help request.
- Verify that a capacity-blocked send still reports queued if a synchronous subscriber closes the session and removes the queued work before `send()` returns.
- Verify that a subscriber cancelling again on `cancelling` joins the same abort, with one abort request and the same outcome or failure for both callers. Also verify that a cancel can target a running follow-up before the earlier generation's abort is acknowledged, and that the earlier command still reports its own generation.
- Verify the diagnostic mappings and fallbacks preserve existing public behavior and that arbitrary message text cannot spoof an expected manager rejection.
- Verify wait validation, abort and timeout still leave work and ready results untouched.
- Test unknown IDs, mixed control success/failure, prepared collection retry, child transport rejection and fatal channel failure, including safe diagnostics and no disclosure of private data.

Run `npm run test:unit` and `npm run typecheck`, followed by the persistent-session integration test when configured.

## Implementation scope

Primary files are `src/subagent-manager.ts`, `src/tools.ts`, and the existing manager and tool tests. The builder can choose the exact discriminated union and error class representation. Prefer the current manager seam to a new generic command bus or event log.
