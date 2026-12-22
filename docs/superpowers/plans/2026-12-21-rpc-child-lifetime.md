# RPC Child Lifetime Ownership Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give each Pi RPC child one private owner from launch through confirmed exit, without changing the manager-facing runner interface.

**Architecture:** Pin readiness and prompt semantics, then correct shutdown races at the existing runner seam. Move the resulting behavior into a module-private `RpcChildLifetime` in `src/session-runner.ts`, keeping pure helpers and exported types in place. Retire the unused parser only after checking equivalent coverage through the production runner.

**Tech Stack:** TypeScript, Node.js, `node:test`, existing injected fake process, clock, timer and signal adapters.

**Spec:** [RPC Child Lifetime Ownership](../specs/2026-12-21-rpc-child-lifetime-design.md)

## Global Constraints

- This can land independently of the manager refactors. Keep `SessionRunner.open()`, `RunningSubagentSession`, events, results and errors compatible. No manager policy change, new dependency, protocol, retries or restart behavior.
- Keep current 10-second readiness and command deadlines and 5-second escalation steps. Preserve Windows `taskkill`, POSIX process groups, valid PID/handle fallback, and actual-exit tracking even when delivery fails.
- Keep 128 KiB wire records and existing 50 KiB capture bounds, truncation accounting, safe diagnostics and report limits. No raw malformed records or private reasoning/tool content in ordinary activity.
- Preserve launch arguments, child extension isolation, tool allowlist, private prompt-file cleanup and reserved shutdown handling. Keep synchronous event ordering and exact correlation of responses to commands.

## File Map

- `src/session-runner.ts`: runner adapter, module-private child owner, existing public seam and pure helpers. No new exported owner or test-only capability.
- `test/session-runner.test.ts`: deterministic lifecycle and production framing regressions; reuse `FakeChildProcess`, `openReadySession`, and existing recorded timers and signals.
- `src/json-stream.ts`: remove once verified unused. In `test/json-output.test.ts`, remove only `JsonLineParser` tests and import; preserve output tests and the suite's `package.json` entry.
- `test/subagent-manager.test.ts` and `test/integration.test.ts`: existing capacity and persistent-context compatibility checks; no planned implementation edits.

## Review Focus

- Readiness write callback arrives after successful readiness; a fresh stdin error must still be handled (Task 1).
- A second prompt acknowledgement arrives during active capture; it resolves its own command without clearing output, usage, stderr or dedupe (Task 1).
- A pending abort reaches its deadline during explicit close; a resistant child cannot leave the close attempt pending forever (Task 2).
- Asynchronous TERM delivery fails after KILL starts or after confirmed exit; no stale fallback or close rejection (Task 2).
- A retained handle sees bounded final diagnostics, but terminal cleanup drops live buffers and prevents further reduction (Task 3).

### Task 1: Pin readiness handoff and active capture

**Files:** Modify `test/session-runner.test.ts`; production changes are not expected.

**Interfaces:** Use the existing `open(options: SessionOpenOptions): Promise<RunningSubagentSession>` and `prompt(message: string, startsNewGeneration?: boolean): Promise<void>`; no new API.

- [ ] **Add readiness characterization.** `late readiness write failure does not fail a ready child`: hold the readiness write callback, emit a successful `get_state` response, await open, then invoke the callback with an error. Assert a subsequent prompt is acknowledged and `closed` remains pending. Emit a fresh stdin `error`; assert the existing typed channel failure on pending or subsequent commands, then emit `close` and assert unexpected exit. Check readiness deadline and temporary prompt cleanup through the existing fixture patterns.
- [ ] **Add prompt characterization.** `a prompt acknowledged during active capture does not reset it`: acknowledge an initial prompt, emit assistant output, usage, stderr and a normalized report; acknowledge a second prompt marked as a new generation without settling the first. Assert the second promise resolves, the duplicate report emits only once, and settlement retains the first output, usage and stderr. Keep the existing idle prompt reset coverage and add a same-generation idle reply assertion for dedupe if the suite lacks it.
- [ ] **Verify and commit.** Run `npm exec -- tsx --test test/session-runner.test.ts` and `npm run typecheck`. These are characterization tests and should pass before refactoring. Investigate unexpected failures instead of altering the agreed behavior. Stage the runner test and commit `test: pin RPC readiness and prompt capture boundaries`.

### Task 2: Keep close bounded and reject stale signal results

**Files:** Modify `src/session-runner.ts` and `test/session-runner.test.ts`.

**Interfaces:** Preserve `close(): Promise<void>` and `closed: Promise<SessionExit>`. Extend private `signalSessionProcess(child: SpawnedSessionProcess, signal: NodeJS.Signals, isCurrent: () => boolean): boolean | Promise<boolean>` so fallback can check current authority **before** `child.kill`. Tracked best-effort termination supplies its own exit/step guard; use the same helper in both paths.

- [ ] **Write deadline regressions.** `abort timeout during close does not cancel explicit escalation`: leave abort pending, start close twice and assert the same close attempt. Drive recorded deadlines in elapsed order, including the abort deadline at 10 seconds; do not skip timers with equal deadlines. Assert one rejection of abort with the existing `SessionChannelFailureError`, one TERM and one KILL, the existing failed-KILL close diagnostic at 15 seconds if the child resists, and `closed` still pending. Emit process/stdin errors before confirmed exit; assert they do not settle `closed`. Emit `close` and assert `expected === true`. Keep the existing inverse test where channel loss precedes close and `expected === false`. Register rejection observers before advancing timers.
- [ ] **Write signal regressions.** `superseded TERM failure cannot fall back or fail close` and `signal failure after exit cannot fall back`: inject deferred tree delivery on the existing Windows async path. Advance to KILL in the first case and confirmed exit in the second before resolving TERM false or rejecting it. Drain promise reactions and assert no additional `child.kill`, no stale close rejection, and the current step can still finish. Keep the existing test proving fallback still occurs for a current failed tree delivery. Also pin synchronous close from inside signal delivery: no subsequent timer or fallback should be installed.
- [ ] **Verify red.** Run `npm exec -- tsx --test --test-name-pattern='abort timeout during close|superseded TERM|signal failure after exit|synchronous close during signal' test/session-runner.test.ts`. Expect the timeout/stale-delivery regressions to fail for the described behavior; synchronous exit may already pass.
- [ ] **Implement close ownership.** Publish explicit close ownership before shutdown write. If a command timeout occurs during that attempt, reject outstanding commands once and stop further ordinary command dispatch without replacing explicit escalation or latching an unexpected exit. Preserve close-phase stdin handling and safe containment of late errors. If channel failure won before `close()`, keep its typed failure and best-effort stop path; close waits for actual exit in that case. Keep readiness failure's existing `TrackedSessionOpenError` behavior separate.
- [ ] **Implement signal authority.** Publish a per-step token before invoking the injected signal adapter. Supersede TERM when KILL starts; invalidate all tokens on confirmed exit or close-attempt failure. Check the token before fallback and again when handling delivery failure. In tracked termination, ignore delivery failure as before but prevent stale fallback; do not treat signal delivery or an error as proof of exit. Recheck state before arming timers after synchronous adapter calls.
- [ ] **Verify green and commit.** Re-run focused tests, the full runner suite and `npm run typecheck`; expect zero failures/errors. Stage runner and runner tests; commit `fix: keep RPC close bounded across command and signal races`.

### Task 3: Move state and cleanup into one child owner

**Files:** Modify `src/session-runner.ts` and `test/session-runner.test.ts`.

**Interfaces:** Add a module-private `RpcChildLifetime` with `constructor(dependencies: RpcChildDependencies)` and `open(options: SessionOpenOptions, args: readonly string[]): Promise<RunningSubagentSession>`. `RpcChildDependencies` is the existing `PiRpcSessionRunnerDependencies` with defaults resolved (`Required<PiRpcSessionRunnerDependencies>`). `PiRpcSessionRunner.open` builds the existing Pi arguments and delegates to a new owner. Keep invocation resolution, spawn and temporary prompt ownership within the launch attempt; copy args only when appending prompt arguments. The runner does not retain the instance. Use one owner method for confirmed exit and one idempotent `releaseResources(error: Error): void` for heavy data.

- [ ] **Pin observable cleanup.** `retained session handle exposes exit diagnostics but ignores late input`: record bounded stderr, a bounded process error and an unfinished stdout record; confirm exit, retain the handle and assert exact `SessionExit` text and byte metadata using existing truncation fixtures. Assert pending commands settle once, data listeners and command timers are removed, and late data, stale timer callbacks and a retained unsubscribe cannot publish events. Exercise listener/timer cleanup after readiness timeout, channel loss and failed close via existing tests. Run the full runner suite before extraction; this observable test may already pass. Listener removal alone does not prove buffer release.
- [ ] **Move ownership without introducing another coordinator.** Replace the seven process-keyed stores with owner fields. Move the parser, stderr decoder, prompt file, readiness timer, pending commands, subscriptions, capture/dedupe and close state into the same owner. Install observation before readiness write and keep parser state across readiness; reduce records in wire order, stopping normal reduction if a synchronous callback releases resources. Keep command registration/deadline before write, the readiness callback scoped to opening, and reset behavior pinned by Task 1. Keep pure framing and normalization mechanics as functions where already suitable.
- [ ] **Unify terminal release.** Capture bounded exit facts before clearing live state; drop unfinished stdout, stderr decoder/buffer, process diagnostic, pending command records/timers, capture, report dedupe and subscribers. Release on confirmed exit, failed open, channel loss and failed close as appropriate; retain only safe process/error observation and necessary exit/termination facts for a possibly live child. Do not turn closing into proof of death. Preserve spawn-error compatibility, one observed exit, exact close classification and Task 2's timer boundaries. Audit every terminal branch and retained handle/unsubscribe closure for references to released fields; verify by inspection that each live buffer is cleared, without adding a public test hook or relying on garbage-collection timing.
- [ ] **Verify green and commit.** Run `npm exec -- tsx --test test/session-runner.test.ts test/subagent-manager.test.ts`, `npm run test:unit`, and `npm run typecheck`. Expect zero failures/errors; check manager capacity stays occupied until actual child exit. Stage runner and runner tests; commit `refactor: give each Pi RPC child one lifetime owner`.

### Task 4: Retire the unused parser after production parity

**Files:** Remove `src/json-stream.ts`; modify `test/json-output.test.ts` and, only for missing coverage, `test/session-runner.test.ts`.

**Interfaces:** No replacement parser API. Exercise framing through the existing runner seam.

- [ ] **Audit consumers and coverage before deleting.** `rg -n 'json-stream|JsonLineParser' src test package.json`. Confirm no shipped imports or exports. Compare standalone cases with production coverage for split records and UTF-8, CRLF and blank lines, malformed/oversized records, recovery at LF and multiple records per chunk. Add any missing case to the runner suite before removing parser-only tests. In particular, drive readiness and the first bytes of a subsequent record in a single chunk, finish that record in another chunk, and assert the parser accepts the next correlated response in order if no equivalent test exists. Do not add behavior merely because the unused parser had it.
- [ ] **Verify parity.** `npm exec -- tsx --test test/session-runner.test.ts test/json-output.test.ts`; expect zero failures. Remove the unused parser file and its import/tests only; keep every result-output assertion.
- [ ] **Verify and commit.** Confirm the reference search now has no matches. Run `npm run test:unit`, `npm run typecheck`, and `git diff --check`; expect no failures or whitespace errors. With configured Pi credentials and authorization, run `SIMPLE_SUBAGENTS_INTEGRATION=1 npm exec -- tsx --test test/integration.test.ts` in Bash and confirm the persistent-session test actually ran; otherwise report it as skipped. Stage the parser removal and affected tests only; commit `refactor: retire unused JSON line parser`.
