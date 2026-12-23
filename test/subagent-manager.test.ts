import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { projectJobStatus } from "../src/job-status.js";
import { CollectionError, ManagerCommandRejection, SubagentManager } from "../src/subagent-manager.js";
import { CAPTURED_TEXT_MAX_BYTES, formatCollectedResult, truncateUtf8 } from "../src/output.js";
import { ControlledSession, ControlledSessionRunner } from "./helpers/controlled-session.ts";
import {
  PiRpcSessionRunner,
  SessionChannelFailureError,
  TrackedSessionOpenError,
  type SessionOpenOptions,
  type SessionResult,
  type SessionRunner,
} from "../src/session-runner.ts";
import {
  REPORT_DEDUPE_MAX_BYTES,
  REPORT_DEDUPE_MAX_ITEMS,
  REPORT_ID_MAX_BYTES,
  REPORT_INBOX_MAX_BYTES,
  REPORT_INBOX_MAX_ITEMS,
  REPORT_MAX_BYTES,
  REPORT_RECORD_FIXED_BYTES,
  SESSION_TOMBSTONE_MAX_ITEMS,
  TASK_MAX_BYTES,
  type AgentProfile,
  type JobRequest,
  type SubagentGeneration,
  type SubagentSession,
  type UsageStats,
} from "../src/types.ts";

const profile: AgentProfile = {
  name: "reviewer",
  description: "Reviews code",
  systemPrompt: "Review carefully.",
  source: "user",
};

const rejectionKind = (kind: string) => (error: unknown): boolean =>
  error instanceof ManagerCommandRejection && error.reason.kind === kind;

const capturedResults = new WeakMap<SubagentManager, SubagentSession>();
const capturingManager = (options: ConstructorParameters<typeof SubagentManager>[0]): SubagentManager => {
  const manager = new SubagentManager({ ...options, formatResult: (session) => {
    capturedResults.set(manager, session);
    return formatCollectedResult(session);
  } });
  return manager;
};
const collectCaptured = (manager: SubagentManager, id: string) => {
  manager.collect(id);
  return capturedResults.get(manager)!.generation.result;
};

// Inspect only the owner's retained capture; snapshots cannot prove it was released.
const retainedCapture = (manager: SubagentManager, id: string): Readonly<SessionResult> | undefined => {
  type Entry = { work: { readonly partialResult?: Readonly<SessionResult> } };
  const entry = (manager as unknown as { sessions: ReadonlyMap<string, Entry> }).sessions.get(id);
  assert.ok(entry);
  return entry.work.partialResult;
};

const profiles = new Map([[profile.name, profile]]);
const defaults = { cwd: "/workspace", parentModel: "parent-model", thinkingLevel: "high" as const };

const requests = (count: number): JobRequest[] =>
  Array.from({ length: count }, (_, index) => ({
    task: `Task ${index + 1}`,
    agent: profile.name,
    writeAccess: false,
  }));

const retainedReportBytes = (reports: readonly { sessionId: string; reportId: string; message: string }[]): number =>
  reports.reduce(
    (bytes, report) => bytes
      + Buffer.byteLength(report.sessionId, "utf8")
      + Buffer.byteLength(report.reportId, "utf8")
      + Buffer.byteLength(report.message, "utf8")
      + REPORT_RECORD_FIXED_BYTES,
    0,
  );

const assertPublicSessionProfileType = (session: ReturnType<SubagentManager["get"]>): void => {
  if (!session) return;
  void session.profile.name;
  // @ts-expect-error Launch-private profile fields must not be available on public sessions.
  void session.profile.systemPrompt;
};
void assertPublicSessionProfileType;

test("manager APIs retain only the safe agent name while runner open receives the exact profile", async () => {
  const privateProfile: AgentProfile = {
    name: "privacy-reviewer",
    description: "PRIVATE_PROFILE_DESCRIPTION",
    systemPrompt: "PRIVATE_PROFILE_SYSTEM_PROMPT",
    tools: ["read", "PRIVATE_PROFILE_TOOL"],
    model: "provider/PRIVATE_PROFILE_MODEL",
    thinking: "medium",
    source: "user",
    filePath: "/PRIVATE_PROFILE_FILE_PATH/agent.md",
  };
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner, now: () => 100 });
  const subscribed: unknown[] = [];
  const events: unknown[] = [];
  manager.subscribe((sessions) => subscribed.push(sessions));
  manager.subscribeEvents((event) => events.push(event));

  const [created] = await manager.enqueue(
    [{ task: "Task details remain available", agent: privateProfile.name, writeAccess: false }],
    new Map([[privateProfile.name, privateProfile]]),
    defaults,
  );
  assert.ok(created);
  assert.deepEqual(runner.openCalls[0]?.profile, privateProfile);
  assert.notEqual(runner.openCalls[0]?.profile, privateProfile);
  type InternalEntry = { launchProfile?: AgentProfile };
  const entry = (manager as unknown as { sessions: Map<string, InternalEntry> }).sessions.get(created.id);
  assert.ok(entry);
  assert.equal(entry.launchProfile, undefined);

  const child = runner.sessions[0];
  assert.ok(child);
  child.emit({ type: "report", reportId: "safe-report", kind: "progress", message: "safe report", timestamp: 101 });
  child.emit({
    type: "settled",
    result: {
      output: "safe result",
      stderr: "",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
      malformedEventCount: 0,
    },
  });
  await flush();

  const listed = manager.list();
  const fetched = manager.get(created.id);
  const waited = await manager.waitFor({ ids: [created.id], until: "all", timeoutMs: 100 });
  const collected = manager.collect(created.id);
  const closed = await manager.close(created.id);
  const sessionSurfaces = [created, ...listed, fetched, closed].filter((value) => value !== undefined);
  assert.equal(collected.facts.taskPreview, "Task details remain available");

  for (const session of sessionSurfaces) {
    assert.deepEqual(session.profile, { name: privateProfile.name });
    assert.equal(session.request.task, "Task details remain available");
  }
  for (const value of [sessionSurfaces, subscribed, events, waited]) {
    const serialized = JSON.stringify(value);
    assert.doesNotMatch(serialized, /PRIVATE_PROFILE_(?:DESCRIPTION|SYSTEM_PROMPT|TOOL|FILE_PATH)/u);
    assert.doesNotMatch(serialized, /"(?:description|systemPrompt|tools|source|filePath|model)":/u);
  }
  assert.equal(created.launchModel, privateProfile.model);
});

test("failed runner open redacts launch-private values and clears its temporary profile", async () => {
  const privateProfile: AgentProfile = {
    name: "privacy-reviewer",
    description: "Reviews code",
    systemPrompt: "PRIVATE_FAILED_OPEN_PROMPT",
    tools: ["read"],
    source: "user",
    filePath: "/PRIVATE_FAILED_OPEN_PATH/agent.md",
  };
  const runner = new ControlledSessionRunner({ deferOpens: true });
  const manager = new SubagentManager({ runner });
  const opening = manager.enqueue(
    [{ task: "Safe task", agent: privateProfile.name, writeAccess: false }],
    new Map([[privateProfile.name, privateProfile]]),
    defaults,
  );

  type InternalEntry = { launchProfile?: AgentProfile };
  const entry = (manager as unknown as { sessions: Map<string, InternalEntry> }).sessions.get("job-1");
  assert.ok(entry);
  assert.deepEqual(entry.launchProfile, privateProfile);
  assert.deepEqual(runner.openCalls[0]?.profile, privateProfile);

  const closeFailure = assert.rejects(manager.close("job-1"), (error: unknown) => {
    assert.doesNotMatch(error instanceof Error ? error.message : JSON.stringify(error), /PRIVATE_FAILED_OPEN_(?:PROMPT|PATH)/u);
    return true;
  });
  runner.rejectOpen(0, new Error(`Could not open ${privateProfile.systemPrompt} from ${privateProfile.filePath}`));
  const [failed] = await opening;
  await closeFailure;

  assert.ok(failed);
  assert.equal(entry.launchProfile, undefined);
  assert.doesNotMatch(JSON.stringify(failed), /PRIVATE_FAILED_OPEN_(?:PROMPT|PATH)/u);
});

test("enqueue rejects a mixed oversized task batch atomically and retains only bounded task text", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  const oversizedTask = `PRIVATE_OVERSIZED_TASK_${"😀".repeat(Math.ceil(TASK_MAX_BYTES / 4))}`;

  await assert.rejects(
    manager.enqueue([
      { task: "valid first task", agent: profile.name, writeAccess: false },
      { task: oversizedTask, agent: profile.name, writeAccess: false },
    ], profiles, defaults),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, `Task exceeds ${TASK_MAX_BYTES} UTF-8 bytes.`);
      assert.doesNotMatch(error.message, /PRIVATE_OVERSIZED_TASK/u);
      return true;
    },
  );
  assert.deepEqual(manager.list(), []);
  assert.equal(runner.openCalls.length, 0);

  const [accepted] = await manager.enqueue(
    [{ task: "a".repeat(TASK_MAX_BYTES), agent: profile.name, writeAccess: false }],
    profiles,
    defaults,
  );
  assert.equal(accepted?.id, "job-1");
  assert.ok(manager.list().every((session) => Buffer.byteLength(session.request.task, "utf8") <= TASK_MAX_BYTES));
});

test("enqueue rejects reserved initial tasks atomically before assigning IDs or opening children", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });

  await assert.rejects(
    manager.enqueue([
      { task: "ordinary task", agent: profile.name, writeAccess: false },
      { task: " \t/simple-subagent-shutdown --now", agent: profile.name, writeAccess: false },
    ], profiles, defaults),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, "This message is reserved for internal use.");
      return true;
    },
  );
  assert.deepEqual(manager.list(), []);
  assert.equal(runner.openCalls.length, 0);

  const [accepted] = await manager.enqueue(
    [{ task: "Please do not run /simple-subagent-shutdown here.", agent: profile.name, writeAccess: false }],
    profiles,
    defaults,
  );
  assert.equal(accepted?.id, "job-1");
  assert.deepEqual(runner.sessions[0]?.prompts, ["Please do not run /simple-subagent-shutdown here."]);
});

test("send rejects reserved immediate and queued follow-ups without mutating work", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner, now: () => 100 });
  await manager.enqueue(requests(1), profiles, defaults);
  const child = runner.sessions[0];
  assert.ok(child);

  const queuedBefore = manager.get("job-1");
  await assert.rejects(manager.send("job-1", "/simple-subagent-shutdown"), rejectionKind("reserved_shutdown"));
  assert.deepEqual(manager.get("job-1"), queuedBefore);
  assert.deepEqual(child.prompts, ["Task 1"]);

  child.emit({ type: "settled", result: { output: "done", stderr: "", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 }, malformedEventCount: 0 } });
  await flush();
  manager.discard("job-1");
  const immediateBefore = manager.get("job-1");
  await assert.rejects(manager.send("job-1", "\t/simple-subagent-shutdown ignored"), rejectionKind("reserved_shutdown"));
  assert.deepEqual(manager.get("job-1"), immediateBefore);
  assert.deepEqual(child.prompts, ["Task 1"]);
});

test("send rejects reserved redirects and waiting help replies without transport or state mutation", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner, now: () => 100 });
  await manager.enqueue(requests(1), profiles, defaults);
  const child = runner.sessions[0];
  assert.ok(child);

  const runningBefore = manager.get("job-1");
  await assert.rejects(manager.send("job-1", "/simple-subagent-shutdown redirect", "redirect"), rejectionKind("reserved_shutdown"));
  assert.deepEqual(manager.get("job-1"), runningBefore);
  assert.deepEqual(child.steers, []);

  child.emit({ type: "report", reportId: "need-help", kind: "help_request", message: "Need guidance", timestamp: 101 });
  child.emit({ type: "settled", result: { output: "paused", stderr: "", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 }, malformedEventCount: 0 } });
  await flush();
  const waitingBefore = manager.get("job-1");
  await assert.rejects(manager.send("job-1", "\n/simple-subagent-shutdown help"), rejectionKind("reserved_shutdown"));
  assert.deepEqual(manager.get("job-1"), waitingBefore);
  assert.deepEqual(child.prompts, ["Task 1"]);
});

test("open session assigns job-compatible increasing IDs and resolves launch options without prompting", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner, now: () => 100 });

  const [first] = await manager.enqueue([{ ...requests(1)[0]!, cwd: "/request" }], profiles, defaults);
  const [second] = await manager.enqueue(requests(1), profiles, defaults);

  assert.equal(first?.id, "job-1");
  assert.equal(second?.id, "job-2");
  assert.equal(first?.state, "open");
  assert.equal(first?.generation.state, "running");
  assert.equal(first?.generation.number, 1);
  assert.equal(first?.generation.createdAt, 100);
  assert.equal(first?.generation.startedAt, 100);
  assert.equal(first?.createdAt, 100);
  assert.deepEqual(runner.openCalls.map((call) => call.cwd), ["/request", "/workspace"]);
  assert.deepEqual(runner.openCalls[0]?.launchOptions, {
    modelArgument: "parent-model",
    thinkingArgument: "high",
    launchModel: "parent-model",
    launchThinkingLevel: "high",
    launchThinkingSource: "parent",
    diagnostics: [],
  });
  assert.deepEqual(runner.sessions.map((session) => session.prompts), [["Task 1"], ["Task 1"]]);
});

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

const sendResult = { output: "done", stderr: "", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 }, malformedEventCount: 0 };

test("orders acknowledged prompts and confirmed redirects around child output", async () => {
  const child = new ControlledSession();
  let accept!: () => void;
  child.prompt = () => new Promise<void>((resolve) => { accept = resolve; });
  const manager = new SubagentManager({ runner: { open: async () => child } });
  await manager.enqueue(requests(1), profiles, defaults);
  child.emit({ type: "transcript_answer", message: 1, text: "early", timestamp: 2 });
  assert.deepEqual(manager.getTranscript("job-1")!.entries.map((e) => e.text), ["early"]);
  accept(); await flush();
  assert.deepEqual(manager.getTranscript("job-1")!.entries.map((e) => e.text), ["Task 1", "early"]);
  let reject!: (error: Error) => void;
  child.steer = () => new Promise<void>((_resolve, rejectPromise) => { reject = rejectPromise; });
  const redirect = manager.send("job-1", "rejected", "redirect");
  child.emit({ type: "transcript_answer", message: 1, text: "early updated", timestamp: 3 });
  reject(new Error("no")); await assert.rejects(redirect);
  assert.deepEqual(manager.getTranscript("job-1")!.entries.map((e) => e.text), ["Task 1", "early updated"]);
  let acceptSteer!: () => void;
  child.steer = () => new Promise<void>((resolve) => { acceptSteer = resolve; });
  const accepted = manager.send("job-1", "accepted redirect", "redirect");
  child.emit({ type: "transcript_tool", name: "read", state: "started", timestamp: 4 });
  child.emit({ type: "transcript_redirect", text: "accepted redirect" });
  child.emit({ type: "settled", result: sendResult });
  acceptSteer(); await accepted;
  const entries = manager.getTranscript("job-1")!.entries;
  assert.deepEqual(entries.map((e) => e.text), ["Task 1", "early updated", "read", "accepted redirect"]);
  assert.equal(entries[3]!.generation, 1);
});

test("retains transcript across generations and help runs", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  await manager.enqueue(requests(1), profiles, defaults);
  const child = runner.sessions[0]!;
  await manager.send("job-1", "next task");
  assert.ok(!manager.getTranscript("job-1")!.entries.some((e) => e.text === "next task"));
  child.emit({ type: "report", reportId: "h", kind: "help_request", message: "question", timestamp: 1 });
  child.emit({ type: "settled", result: sendResult });
  manager.readInbox("job-1");
  await manager.send("job-1", "help answer"); await flush();
  child.emit({ type: "settled", result: sendResult });
  manager.collect("job-1"); await flush();
  const entries = manager.getTranscript("job-1")!.entries;
  assert.ok(entries.some((e) => e.type === "report" && e.text === "question"));
  assert.ok(entries.some((e) => e.type === "parent" && e.label === "Help reply" && e.generation === 1));
  assert.ok(entries.some((e) => e.type === "parent" && e.text === "next task" && e.generation === 2));
  child.emit({ type: "settled", result: sendResult }); manager.discard("job-1");
  assert.ok(manager.getTranscript("job-1")!.entries.some((e) => e.text === "question"));
});

test("marks interrupted answers and clears on close", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  await manager.enqueue(requests(1), profiles, defaults);
  const child = runner.sessions[0]!;
  let changes = 0; manager.subscribeTranscript("job-1", () => { changes++; });
  child.emit({ type: "transcript_answer", message: 1, text: "partial", timestamp: 1 });
  await manager.cancel("job-1");
  child.emit({ type: "settled", result: sendResult });
  assert.ok(manager.getTranscript("job-1")!.entries.some((e) => e.type === "answer" && e.interruption === "cancelled"));
  manager.discard("job-1");
  child.prompt = async () => { throw new Error("rejected"); };
  await manager.send("job-1", "next");
  child.emit({ type: "transcript_answer", message: 2, text: "failed partial", timestamp: 2 });
  await flush();
  assert.ok(manager.getTranscript("job-1")!.entries.some((e) => e.type === "answer" && e.interruption === "failed"));
  let acceptLate!: () => void;
  child.prompt = () => new Promise<void>((resolve) => { acceptLate = resolve; });
  await manager.send("job-1", "late acknowledgement");
  await manager.close("job-1");
  acceptLate(); await flush();
  assert.equal(manager.getTranscript("job-1"), undefined);
  child.emit({ type: "transcript_answer", message: 3, text: "late", timestamp: 3 });
  assert.equal(manager.getTranscript("job-1"), undefined);
  assert.ok(changes >= 4);
});

test("retains failed partial when child exit is unconfirmed", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  await manager.enqueue(requests(1), profiles, defaults);
  const child = runner.sessions[0]!;
  child.emit({ type: "transcript_answer", message: 1, text: "partial before failure", timestamp: 1 });
  child.failClosed(new Error("exit observation failed"));
  await flush();
  assert.equal(manager.hasOpenChildren(), true);
  assert.equal(manager.get("job-1")!.generation.state, "failed");
  assert.ok(manager.getTranscript("job-1")!.entries.some((e) => e.type === "answer" && e.interruption === "failed"));
});

test("transcript removal notifies after unexpected exit is classified", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  await manager.enqueue(requests(1), profiles, defaults);
  let calls = 0;
  let observed = "";
  manager.subscribeTranscript("job-1", () => {
    if (manager.getTranscript("job-1")) return;
    calls++;
    observed = manager.get("job-1")!.state;
    void manager.close("job-1").catch(() => {});
  });
  runner.sessions[0]!.exit({ exitCode: 7, expected: false, stderr: "" });
  await flush();
  assert.equal(observed, "failed");
  assert.equal(calls, 1);
  assert.equal(manager.get("job-1")!.state, "failed");
});

test("interruptions belong only to the current prompt attempt and error settlement", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  await manager.enqueue(requests(1), profiles, defaults);
  const child = runner.sessions[0]!;
  child.emit({ type: "transcript_answer", message: 1, text: "prior answer", timestamp: 1 });
  child.emit({ type: "report", reportId: "help", kind: "help_request", message: "question", timestamp: 2 });
  child.emit({ type: "settled", result: sendResult });
  child.prompt = async () => { throw new Error("rejected reply"); };
  await manager.send("job-1", "rejected reply"); await flush();
  let answers = manager.getTranscript("job-1")!.entries.filter((e) => e.type === "answer");
  assert.equal(answers[0]!.interruption, undefined);
  child.prompt = async () => {};
  await manager.send("job-1", "accepted reply"); await flush();
  child.emit({ type: "transcript_answer", message: 2, text: "error partial", timestamp: 3 });
  child.emit({ type: "settled", result: { ...sendResult, stopReason: "error" } });
  answers = manager.getTranscript("job-1")!.entries.filter((e) => e.type === "answer");
  assert.equal(answers[0]!.interruption, undefined);
  assert.equal(answers[1]!.interruption, "failed");
  assert.equal(manager.get("job-1")!.generation.state, "completed");
  assert.equal(manager.get("job-1")!.generation.resultState, "ready");
});

test("evicted streaming answer never moves past later redirects", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  await manager.enqueue(requests(1), profiles, defaults);
  const child = runner.sessions[0]!;
  child.emit({ type: "transcript_answer", message: 42, text: "partial", timestamp: 10 });
  const original = manager.getTranscript("job-1")!.entries.find((e) => e.type === "answer")!;
  await manager.send("job-1", "redirect", "redirect");
  child.emit({ type: "transcript_redirect", text: "redirect" });
  for (let i = 0; i < 127; i++) child.emit({ type: "transcript_tool", name: "read", state: "started", timestamp: 20 + i });
  assert.ok(!manager.getTranscript("job-1")!.entries.some((e) => e.id === original.id));
  child.emit({ type: "transcript_answer", message: 42, text: "partial more", timestamp: 999 });
  const entries = manager.getTranscript("job-1")!.entries;
  const answer = entries.find((e) => e.type === "answer" && e.message === 42);
  assert.ok(!answer || (answer.id === original.id && answer.timestamp === 10));
  assert.ok(manager.getTranscript("job-1")!.omitted);
});

test("help reply timestamp reflects dispatch rather than generation start", async () => {
  let clock = 10;
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner, now: () => clock });
  await manager.enqueue(requests(1), profiles, defaults);
  const child = runner.sessions[0]!;
  child.emit({ type: "report", reportId: "help", kind: "help_request", message: "question", timestamp: 11 });
  child.emit({ type: "settled", result: sendResult });
  clock = 200;
  const unsubscribe = manager.subscribe((sessions) => {
    if (sessions[0]?.generation.state === "running" && clock === 200) clock = 250;
  });
  await manager.send("job-1", "reply"); await flush();
  unsubscribe();
  assert.equal(manager.getTranscript("job-1")!.entries.find((e) => e.type === "parent" && e.label === "Help reply")!.timestamp, 250);
});

test("cancel preserves settled outcome before transcript listener promotes follow-up", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  await manager.enqueue(requests(1), profiles, defaults);
  const child = runner.sessions[0]!;
  let acknowledge!: () => void;
  child.abort = () => new Promise<void>((resolve) => { acknowledge = resolve; });
  await manager.send("job-1", "follow-up");
  child.emit({ type: "transcript_answer", message: 1, text: "partial", timestamp: 1 });
  const cancelling = manager.cancel("job-1");
  let promoted = false;
  const unsubscribe = manager.subscribeTranscript("job-1", () => {
    const entries = manager.getTranscript("job-1")?.entries ?? [];
    if (!promoted && entries.some((e) => e.type === "answer" && e.interruption === "cancelled")) {
      promoted = true;
      manager.discard("job-1");
    }
  });
  child.emit({ type: "settled", result: sendResult });
  acknowledge();
  const outcome = await cancelling;
  unsubscribe();
  assert.equal(promoted, true);
  assert.deepEqual([outcome.generation.number, outcome.generation.state, outcome.generation.resultState], [1, "cancelled", "ready"]);
  assert.equal(manager.get("job-1")!.generation.number, 2);
});

test("transcript timestamp clock failure does not prevent help dispatch", async () => {
  let failClock = false;
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner, now: () => {
    if (failClock) { failClock = false; throw new Error("transcript clock failed"); }
    return 100;
  } });
  await manager.enqueue(requests(1), profiles, defaults);
  const child = runner.sessions[0]!;
  child.emit({ type: "report", reportId: "help", kind: "help_request", message: "question", timestamp: 1 });
  child.emit({ type: "settled", result: sendResult });
  let armed = false;
  const unsubscribe = manager.subscribe((sessions) => {
    if (!armed && sessions[0]?.generation.state === "running") { armed = true; failClock = true; }
  });
  const outcome = await manager.send("job-1", "reply");
  await flush(); unsubscribe();
  assert.equal(outcome.disposition, "help_reply_sent");
  assert.deepEqual(child.prompts, ["Task 1", "reply"]);
  assert.equal(manager.get("job-1")!.generation.state, "running");
  assert.equal(manager.getTranscript("job-1")!.entries.find((e) => e.type === "parent" && e.label === "Help reply")!.timestamp, 100);
  const redirect = await manager.send("job-1", "redirect", "redirect");
  assert.equal(redirect.disposition, "redirected");
  assert.deepEqual(child.steers, ["redirect"]);
  failClock = true;
  child.emit({ type: "transcript_redirect", text: "redirect" });
  assert.equal(manager.getTranscript("job-1")!.entries.find((e) => e.type === "parent" && e.label === "Redirect")!.timestamp, 100);
});

test("bounds and isolates transcript content", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  await manager.enqueue(requests(1), profiles, defaults);
  const child = runner.sessions[0]!;
  let ordinary = 0; manager.subscribe(() => { ordinary++; });
  const before = ordinary;
  child.emit({ type: "transcript_answer", message: -1, text: "😀".repeat(5000), timestamp: 0 });
  assert.ok(Buffer.byteLength(manager.getTranscript("job-1")!.entries.at(-1)!.text) <= 16 * 1024);
  const detached = manager.getTranscript("job-1")!;
  detached.entries.at(-1)!.text = "mutated";
  assert.notEqual(manager.getTranscript("job-1")!.entries.at(-1)!.text, "mutated");
  for (let i = 0; i < 140; i++) child.emit({ type: "transcript_answer", message: i, text: `ONLY_TRANSCRIPT\u001b[2J${"😀".repeat(300)}`, timestamp: i });
  const transcript = manager.getTranscript("job-1")!;
  assert.equal(ordinary, before);
  assert.ok(transcript.omitted && transcript.entries.length <= 128);
  assert.ok(transcript.entries.reduce((n, e) => n + Buffer.byteLength(e.text), 0) <= 50 * 1024);
  for (const e of transcript.entries) {
    assert.equal(Buffer.from(e.text).toString(), e.text);
    assert.doesNotMatch(e.text, /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/u);
  }
  assert.doesNotMatch(JSON.stringify(manager.list()), /ONLY_TRANSCRIPT/u);
});

test("send outcomes distinguish follow-up barriers, allocation and selection", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  await manager.enqueue(requests(1), profiles, defaults);
  const blocked = await manager.send("job-1", "behind active");
  assert.equal(blocked.disposition, "follow_up_queued");
  assert.equal(blocked.session.generation.number, 1);
  assert.equal(blocked.session.queuedFollowUp, true);
  runner.sessions[0]!.emit({ type: "settled", result: sendResult });
  manager.discard("job-1");
  runner.sessions[0]!.emit({ type: "settled", result: sendResult });
  manager.discard("job-1");
  const started = await manager.send("job-1", "immediate");
  assert.deepEqual([started.disposition, started.session.generation.number, started.session.generation.state], ["follow_up_started", 3, "running"]);
  await manager.enqueue(requests(1), profiles, defaults);
  runner.sessions[1]!.emit({ type: "settled", result: sendResult });
  const ready = await manager.send("job-2", "behind result");
  assert.equal(ready.disposition, "follow_up_queued");
  assert.equal(ready.session.generation.number, 1);
  assert.equal(ready.session.queuedFollowUp, true);
});

test("equal prompt texts do not share send selection", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  await manager.enqueue(requests(5), profiles, defaults);
  for (const i of [0, 1]) { runner.sessions[i]!.emit({ type: "settled", result: sendResult }); manager.discard(`job-${i + 1}`); }
  const first = await manager.send("job-1", "");
  const second = await manager.send("job-2", "");
  assert.deepEqual([first.disposition, first.session.id, first.session.generation.number, first.session.generation.state], ["follow_up_started", "job-1", 2, "running"]);
  assert.deepEqual([second.disposition, second.session.id, second.session.generation.number, second.session.generation.state], ["follow_up_queued", "job-2", 2, "queued"]);
  assert.deepEqual(runner.sessions[0]!.prompts, ["Task 1", ""]);
  assert.deepEqual(runner.sessions[1]!.prompts, ["Task 2"]);
});

test("queued follow-up survives queue removal in the send outcome", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  await manager.enqueue(requests(5), profiles, defaults);
  runner.sessions[0]!.emit({ type: "settled", result: sendResult });
  manager.discard("job-1");
  let closed = false;
  const unsubscribe = manager.subscribe((sessions) => {
    const job = sessions.find((item) => item.id === "job-1");
    if (!closed && job?.generation.number === 2 && job.generation.state === "queued") { closed = true; void manager.close("job-1"); }
  });
  const outcome = await manager.send("job-1", "removed");
  unsubscribe();
  assert.equal(outcome.disposition, "follow_up_queued");
  assert.equal(outcome.session.generation.number, 2);
  assert.ok(["closing", "closed"].includes(outcome.session.state));
  assert.deepEqual(runner.sessions[0]!.prompts, ["Task 1"]);
});

test("late steer acknowledgement retains the steered generation", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  await manager.enqueue(requests(1), profiles, defaults);
  let acknowledge!: () => void;
  runner.sessions[0]!.steer = () => new Promise<void>((resolve) => { acknowledge = resolve; });
  const redirect = manager.send("job-1", "steer", "redirect");
  await manager.send("job-1", "next");
  runner.sessions[0]!.emit({ type: "settled", result: sendResult });
  manager.discard("job-1");
  acknowledge();
  const outcome = await redirect;
  assert.equal(outcome.disposition, "redirected");
  assert.equal(outcome.session.generation.number, 1);
  assert.equal(outcome.session.generation.state, "completed");
  assert.equal(outcome.session.generation.resultState, "discarded");
  assert.equal(manager.get("job-1")!.generation.number, 2);
});

test("help reply outcome records selection even on synchronous settlement or new help", async () => {
  for (const newHelp of [false, true]) for (const delivery of ["follow_up", "redirect"] as const) {
    const runner = new SynchronousHelpReplyRunner(newHelp);
    const manager = new SubagentManager({ runner });
    await manager.enqueue(requests(1), profiles, defaults);
    runner.sessions[0]!.emit({ type: "report", reportId: "help", kind: "help_request", message: "question", timestamp: 1 });
    runner.sessions[0]!.emit({ type: "settled", result: sendResult });
    const outcome = await manager.send("job-1", "Parent answer", delivery);
    assert.equal(outcome.disposition, "help_reply_sent");
    assert.equal(outcome.session.generation.number, 1);
  }
});

test("cancel removes a capacity-blocked help reply and preserves its waiting snapshot", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  await manager.enqueue(requests(5), profiles, defaults);
  await manager.send("job-1", "ordinary follow-up");
  runner.sessions[0]!.emit({ type: "report", reportId: "help", kind: "help_request", message: "question", timestamp: 1 });
  runner.sessions[0]!.emit({ type: "settled", result: sendResult });
  const outcome = await manager.send("job-1", "answer");
  assert.deepEqual([outcome.disposition, outcome.session.generation.number, outcome.session.generation.state], ["help_reply_queued", 1, "waiting_for_parent"]);

  let replacement: ReturnType<typeof manager.send> | undefined;
  let removingReply = false;
  const unsubscribe = manager.subscribe(() => {
    if (!removingReply) return;
    removingReply = false;
    runner.sessions[1]!.emit({ type: "settled", result: sendResult });
    replacement = manager.send("job-1", "replacement answer");
  });
  removingReply = true;
  const cancelled = await manager.cancel("job-1");
  unsubscribe();
  assert.ok(replacement);
  await replacement;
  assert.deepEqual([cancelled.generation.number, cancelled.queuedFollowUp, cancelled.generation.state], [1, true, "waiting_for_parent"]);
  assert.equal(cancelled.pendingHelpReportId, "help");
  assert.equal(manager.get("job-1")?.generation.state, "running");
  assert.deepEqual(runner.sessions[0]?.prompts, ["Task 1", "replacement answer"]);
  assert.equal(runner.sessions[0]?.abortCalls, 0);
});

test("reentrant help reply reports queued", async () => {
  const runner2 = new ControlledSessionRunner();
  const manager2 = new SubagentManager({ runner: runner2 });
  await manager2.enqueue(requests(2), profiles, defaults);
  runner2.sessions[0]!.emit({ type: "report", reportId: "help", kind: "help_request", message: "question", timestamp: 1 });
  runner2.sessions[0]!.emit({ type: "settled", result: sendResult });
  let reply: ReturnType<typeof manager2.send> | undefined;
  const unsubscribe = manager2.subscribe((sessions) => {
    if (!reply && sessions.find((s) => s.id === "job-2")?.generation.number === 2) reply = manager2.send("job-1", "answer");
  });
  runner2.sessions[1]!.emit({ type: "settled", result: sendResult });
  manager2.discard("job-2");
  await manager2.send("job-2", "next");
  unsubscribe();
  assert.ok(reply);
  const reentrant = await reply;
  assert.equal(reentrant.disposition, "help_reply_queued");
  assert.equal(reentrant.session.generation.number, 1);
  assert.deepEqual(runner2.sessions[0]!.prompts, ["Task 1", "answer"]);
});

class WaitClock {
  now = 0;
  private nextId = 1;
  readonly timers = new Map<number, { callback: () => void; delay: number }>();
  readonly cleared: number[] = [];

  setTimer = (callback: () => void, delay: number): number => {
    const id = this.nextId++;
    this.timers.set(id, { callback, delay });
    return id;
  };

  clearTimer = (timer: unknown): void => {
    const id = timer as number;
    this.cleared.push(id);
    this.timers.delete(id);
  };

  fire(): void {
    const [id, timer] = this.timers.entries().next().value as [number, { callback: () => void; delay: number }];
    this.timers.delete(id);
    this.now += timer.delay;
    timer.callback();
  }
}

class TrackedAbortSignal extends EventTarget {
  aborted = false;
  addCalls = 0;
  removeCalls = 0;
  private lastAbortListener?: EventListenerOrEventListenerObject;

  override addEventListener(type: string, listener: EventListenerOrEventListenerObject | null, options?: AddEventListenerOptions | boolean): void {
    this.addCalls += 1;
    if (type === "abort" && listener) this.lastAbortListener = listener;
    super.addEventListener(type, listener, options);
  }

  override removeEventListener(type: string, listener: EventListenerOrEventListenerObject | null, options?: EventListenerOptions | boolean): void {
    this.removeCalls += 1;
    super.removeEventListener(type, listener, options);
  }

  abort(): void {
    this.aborted = true;
    this.dispatchEvent(new Event("abort"));
  }

  fireStaleAbort(): void {
    const listener = this.lastAbortListener;
    if (typeof listener === "function") listener(new Event("abort"));
    else listener?.handleEvent(new Event("abort"));
  }
}

class PromptFailingSession extends ControlledSession {
  constructor(
    private readonly promptError?: Error,
    private readonly prompted?: string[],
  ) {
    super();
  }

  override async prompt(message: string): Promise<void> {
    this.prompted?.push(message);
    await super.prompt(message);
    if (this.promptError) throw this.promptError;
  }
}

class PromptFailingRunner implements SessionRunner {
  readonly sessions: PromptFailingSession[] = [];

  constructor(
    private readonly failedSessionIndexes: readonly number[],
    private readonly prompted?: string[],
  ) {}

  async open(_options: SessionOpenOptions): Promise<PromptFailingSession> {
    const session = new PromptFailingSession(
      this.failedSessionIndexes.includes(this.sessions.length) ? new Error("child rejected prompt") : undefined,
      this.prompted,
    );
    this.sessions.push(session);
    return session;
  }
}

class PromptFailOnceSession extends ControlledSession {
  private promptCount = 0;

  override async prompt(message: string): Promise<void> {
    await super.prompt(message);
    if (this.promptCount++ === 0) throw new Error("first generation rejected");
  }
}

class PromptFailOnceRunner implements SessionRunner {
  readonly sessions: PromptFailOnceSession[] = [];

  async open(_options: SessionOpenOptions): Promise<PromptFailOnceSession> {
    const session = new PromptFailOnceSession();
    this.sessions.push(session);
    return session;
  }
}

class HelpReplyRejectOnceSession extends ControlledSession {
  private rejectedReply = false;

  override async prompt(message: string): Promise<void> {
    await super.prompt(message);
    if (message === "Parent answer" && !this.rejectedReply) {
      this.rejectedReply = true;
      throw new Error("child rejected help reply");
    }
  }
}

class HelpReplyRejectOnceRunner implements SessionRunner {
  readonly sessions: HelpReplyRejectOnceSession[] = [];

  async open(_options: SessionOpenOptions): Promise<HelpReplyRejectOnceSession> {
    const session = new HelpReplyRejectOnceSession();
    this.sessions.push(session);
    return session;
  }
}

class SynchronousHelpReplySession extends ControlledSession {
  constructor(private readonly reportsNewHelp: boolean) {
    super();
  }

  override async prompt(message: string): Promise<void> {
    await super.prompt(message);
    if (message !== "Parent answer") return;
    if (this.reportsNewHelp) {
      this.emit({ type: "report", reportId: "new-help", kind: "help_request", message: "A new question", timestamp: 102 });
    }
    this.emit({
      type: "settled",
      result: {
        output: "reply complete",
        stderr: "",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
        malformedEventCount: 0,
      },
    });
  }
}

class SynchronousHelpReplyRunner implements SessionRunner {
  readonly sessions: SynchronousHelpReplySession[] = [];

  constructor(private readonly reportsNewHelp: boolean) {}

  async open(_options: SessionOpenOptions): Promise<SynchronousHelpReplySession> {
    const session = new SynchronousHelpReplySession(this.reportsNewHelp);
    this.sessions.push(session);
    return session;
  }
}

class HelpReplyReportsThenRejectsSession extends ControlledSession {
  override async prompt(message: string): Promise<void> {
    await super.prompt(message);
    if (message !== "Parent answer") return;
    this.emit({ type: "report", reportId: "new-help", kind: "help_request", message: "n".repeat(REPORT_MAX_BYTES), timestamp: 100 });
    throw new Error("child rejected help reply");
  }
}

class HelpReplyReportsThenRejectsRunner implements SessionRunner {
  readonly sessions: HelpReplyReportsThenRejectsSession[] = [];

  async open(_options: SessionOpenOptions): Promise<HelpReplyReportsThenRejectsSession> {
    const session = new HelpReplyReportsThenRejectsSession();
    this.sessions.push(session);
    return session;
  }
}

class PromptRejectedBeforeCloseSession extends ControlledSession {
  private rejectPrompt?: (error: Error) => void;

  override prompt(message: string): Promise<void> {
    this.prompts.push(message);
    return new Promise<void>((_resolve, reject) => {
      this.rejectPrompt = reject;
    });
  }

  override exit(exit: Parameters<ControlledSession["exit"]>[0]): void {
    this.rejectPrompt?.(new Error("Child exited before prompt response"));
    super.exit(exit);
  }
}

class PromptRejectedBeforeCloseRunner implements SessionRunner {
  readonly sessions: PromptRejectedBeforeCloseSession[] = [];

  async open(_options: SessionOpenOptions): Promise<PromptRejectedBeforeCloseSession> {
    const session = new PromptRejectedBeforeCloseSession();
    this.sessions.push(session);
    return session;
  }
}

test("active limit starts four generation prompts in original FIFO order after out-of-order opens", async () => {
  const runner = new ControlledSessionRunner({ deferOpens: true });
  const manager = new SubagentManager({ runner, now: () => 100 });

  const enqueued = manager.enqueue(requests(8), profiles, defaults);
  const fifth = runner.resolveOpen(4);
  await flush();
  assert.deepEqual(fifth.prompts, []);

  const first = runner.resolveOpen(0);
  await flush();
  assert.deepEqual(first.prompts, ["Task 1"]);

  const third = runner.resolveOpen(2);
  await flush();
  assert.deepEqual(third.prompts, []);

  const second = runner.resolveOpen(1);
  const fourth = runner.resolveOpen(3);
  const sixth = runner.resolveOpen(5);
  const seventh = runner.resolveOpen(6);
  const eighth = runner.resolveOpen(7);
  await enqueued;

  assert.deepEqual(second.prompts, ["Task 2"]);
  assert.deepEqual(third.prompts, ["Task 3"]);
  assert.deepEqual(fourth.prompts, ["Task 4"]);
  assert.deepEqual([fifth, sixth, seventh, eighth].map((session) => session.prompts), [[], [], [], []]);
  assert.deepEqual(manager.list().map((session) => session.generation.state), [
    "running", "running", "running", "running", "queued", "queued", "queued", "queued",
  ]);
});

test("FIFO skips pruned and terminal IDs without duplicate prompts after a held opening", async () => {
  const runner = new ControlledSessionRunner({ deferOpens: true });
  const manager = new SubagentManager({ runner, now: () => 100 });
  let reentered = false;
  manager.subscribe((sessions) => {
    if (reentered || sessions.some((session) => session.id === "job-2")) return;
    reentered = true;
    manager.readInbox();
  });

  const opening = manager.enqueue(requests(1), profiles, defaults);
  const laterCount = SESSION_TOMBSTONE_MAX_ITEMS + 1;
  for (let index = 0; index < laterCount; index += 1) {
    const later = manager.enqueue(requests(1), profiles, defaults);
    const child = runner.resolveOpen(index + 1);
    const [laterSession] = await later;
    await manager.close(laterSession!.id);
    assert.equal(child.prompts.length, 0);
  }

  const first = runner.resolveOpen(0);
  await opening;
  assert.deepEqual(first.prompts, ["Task 1"]);
  first.emit({
    type: "settled",
    result: {
      output: "first done",
      stderr: "",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
      malformedEventCount: 0,
    },
  });

  const newest = manager.enqueue(requests(7), profiles, defaults);
  const newestChildren = Array.from({ length: 7 }, (_, index) => runner.resolveOpen(laterCount + index + 1));
  await newest;

  assert.equal(reentered, true);
  assert.deepEqual(newestChildren.map((child) => child.prompts), [
    ["Task 1"], ["Task 2"], ["Task 3"], ["Task 4"], [], [], [],
  ]);
  assert.equal(manager.list().filter((session) => session.state === "open").length, 8);

  for (const child of newestChildren.slice(0, 4)) {
    child.emit({
      type: "settled",
      result: {
        output: "done",
        stderr: "",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
        malformedEventCount: 0,
      },
    });
  }
  await flush();

  assert.deepEqual(newestChildren.map((child) => child.prompts), [
    ["Task 1"], ["Task 2"], ["Task 3"], ["Task 4"], ["Task 5"], ["Task 6"], ["Task 7"],
  ]);
  assert.equal(new Set(newestChildren.flatMap((child) => child.prompts)).size, 7);
});

test("ready result snapshots exclude output and error payloads", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner, now: () => 100 });
  const result = {
    output: `${"a".repeat(CAPTURED_TEXT_MAX_BYTES - 1)}😀private tail`,
    stderr: "private stderr",
    usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, cost: 5, turns: 6 },
    model: "openai/test",
    stopReason: "stop",
    errorMessage: "private error",
    errorTruncation: { originalBytes: 20, keptBytes: 10 },
    malformedEventCount: 7,
    outputTruncation: { originalBytes: 30, keptBytes: 15 },
    stderrTruncation: { originalBytes: 40, keptBytes: 20 },
  };

  await manager.enqueue(requests(1), profiles, defaults);
  runner.sessions[0]?.emitUncloned({ type: "settled", result });
  await flush();

  const generation = manager.get("job-1")?.generation;
  assert.equal(generation?.resultState, "ready");
  assert.doesNotMatch(JSON.stringify(generation), /private tail|private stderr|private error/);
  assert.equal("result" in (generation ?? {}), false);
  assert.equal("resultPreview" in (generation ?? {}), false);
});

test("collect formats a detached ready generation without changing retained facts", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner, now: () => 100, formatResult: (session) => {
    assert.equal(session.generation.resultState, "ready");
    const content = formatCollectedResult(session);
    session.request.task = "mutated task";
    session.profile.name = "mutated agent";
    session.generation.result!.output = "mutated result";
    session.generation.result!.usage.input = 99;
    return content;
  } });

  await manager.enqueue(requests(1), profiles, defaults);
  runner.sessions[0]?.emit({
    type: "settled",
    result: {
      output: "original result",
      stderr: "original stderr",
      usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, cost: 5, turns: 6 },
      malformedEventCount: 0,
    },
  });
  await flush();

  const collected = manager.collect("job-1");
  assert.match(collected.content, /original result/u);
  assert.equal(collected.facts.taskPreview, "Task 1");
  assert.equal(manager.get("job-1")?.profile.name, "reviewer");
  assert.equal(manager.get("job-1")?.generation.usage.input, 1);
});

test("collect releases a queued follow-up and notifies", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner, now: () => 100 });

  await manager.enqueue(requests(1), profiles, defaults);
  await manager.send("job-1", "Follow up");
  runner.sessions[0]?.emit({
    type: "settled",
    result: {
      output: "ready result",
      stderr: "",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
      malformedEventCount: 0,
    },
  });
  await flush();
  let notifications = 0;
  const unsubscribe = manager.subscribe(() => { notifications += 1; });

  assert.equal(notifications, 1);
  assert.equal(manager.get("job-1")?.blockedByResult, true);
  assert.deepEqual(runner.sessions[0]?.prompts, ["Task 1"]);

  const collected = manager.collect("job-1");
  assert.equal(collected.facts.generationNumber, 1);
  assert.match(collected.content, /ready result/u);
  assert.ok(notifications > 1);
  unsubscribe();
  assert.equal(manager.get("job-1")?.generation.number, 2);
  assert.deepEqual(runner.sessions[0]?.prompts, ["Task 1", "Follow up"]);
  assert.throws(() => manager.collect("job-1"), rejectionKind("no_ready_result"));
});

test("safe generation snapshots retain cloned live and final telemetry without payload text", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner, now: () => 100 });
  const liveUsage = { input: 11, output: 12, cacheRead: 13, cacheWrite: 14, cost: 15, turns: 16 };

  await manager.enqueue(requests(1), profiles, defaults);
  runner.sessions[0]?.emitUncloned({ type: "output", text: "private live output" });
  runner.sessions[0]?.emitUncloned({ type: "telemetry", usage: liveUsage, model: "openai/live-model" });
  liveUsage.input = 99;

  const live = manager.get("job-1")?.generation;
  assert.deepEqual(live?.usage, { input: 11, output: 12, cacheRead: 13, cacheWrite: 14, cost: 15, turns: 16 });
  assert.equal(live?.reportedModel, "openai/live-model");
  assert.doesNotMatch(JSON.stringify(live), /private live output/);

  runner.sessions[0]?.emitUncloned({
    type: "settled",
    result: {
      output: "private final output",
      stderr: "private final stderr",
      usage: { input: 21, output: 22, cacheRead: 23, cacheWrite: 24, cost: 25, turns: 26 },
      model: "openai/final-model",
      errorMessage: "private final error",
      malformedEventCount: 0,
    },
  });
  await flush();

  const final = manager.get("job-1")?.generation;
  assert.deepEqual(final?.usage, { input: 21, output: 22, cacheRead: 23, cacheWrite: 24, cost: 25, turns: 26 });
  assert.equal(final?.reportedModel, "openai/final-model");
  assert.doesNotMatch(JSON.stringify(final), /private final (output|stderr|error)/);
  assert.equal("resultPreview" in (final ?? {}), false);
});

test("progress publishes only bounded safe activity labels and cloned snapshots", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner, now: () => 100 });

  await manager.enqueue(requests(1), profiles, defaults);
  let notifications = 0;
  const unsubscribe = manager.subscribe(() => { notifications += 1; });
  const before = notifications;
  runner.sessions[0]?.emit({ type: "progress", text: "Started read", timestamp: 101 });
  runner.sessions[0]?.emit({ type: "progress", text: "Model reasoning", timestamp: 102 });
  runner.sessions[0]?.emit({
    type: "progress",
    text: `Started bash\nSECRET_TOOL_ARGS\u001B[2J\u001B]0;SECRET_REASONING\u0007\u009B31mSECRET_OUTPUT\u009Dtitle\u009C${"😀".repeat(1_000)}`,
    timestamp: 103,
  });
  runner.sessions[0]?.emit({ type: "progress", text: "Completed write", timestamp: 104 });

  const snapshot = manager.get("job-1");
  assert.deepEqual(snapshot?.generation.activity, [
    { type: "model", text: "Model reasoning", timestamp: 102 },
    { type: "diagnostic", text: "Subagent activity", timestamp: 103 },
    { type: "tool", text: "Completed write", timestamp: 104 },
  ]);
  assert.equal(notifications, before + 4);
  assert.doesNotMatch(JSON.stringify(snapshot), /SECRET_|\u001B|\u009B|\u009D|\u009C|\r|\n/u);

  snapshot!.generation.activity[0]!.text = "mutated";
  assert.equal(manager.get("job-1")?.generation.activity[0]?.text, "Model reasoning");
  unsubscribe();
});

test("telemetry notifies snapshot subscribers without retaining output payloads", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });

  await manager.enqueue(requests(1), profiles, defaults);
  let notifications = 0;
  const unsubscribe = manager.subscribe(() => { notifications += 1; });
  const before = notifications;
  runner.sessions[0]?.emit({ type: "output", text: "PRIVATE_OUTPUT" });
  runner.sessions[0]?.emit({
    type: "telemetry",
    usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, cost: 5, turns: 6 },
    model: "openai/live-model",
  });

  assert.equal(notifications, before + 1);
  assert.deepEqual(manager.get("job-1")?.generation.usage, { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, cost: 5, turns: 6 });
  assert.doesNotMatch(JSON.stringify(manager.get("job-1")), /PRIVATE_OUTPUT/u);
  unsubscribe();
});

test("a follow-up generation starts with no prior safe activity", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });

  await manager.enqueue(requests(1), profiles, defaults);
  runner.sessions[0]?.emit({ type: "progress", text: "Started grep", timestamp: 1 });
  await manager.send("job-1", "Follow up");
  runner.sessions[0]?.emit({
    type: "settled",
    result: {
      output: "done",
      stderr: "",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
      malformedEventCount: 0,
    },
  });
  manager.discard("job-1");

  assert.equal(manager.get("job-1")?.generation.number, 2);
  assert.deepEqual(manager.get("job-1")?.generation.activity, []);
});

test("safe snapshots and status distinguish queued follow-up from its result barrier", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner, now: () => 100 });

  await manager.enqueue(requests(1), profiles, defaults);
  await manager.send("job-1", "Follow up after this result");

  const running = manager.get("job-1");
  assert.equal(running?.queuedFollowUp, true);
  assert.equal(running?.blockedByResult, false);
  assert.equal(projectJobStatus(running!, 100).queuedFollowUp, true);
  assert.equal(projectJobStatus(running!, 100).blockedByResult, false);

  runner.sessions[0]?.emit({
    type: "settled",
    result: {
      output: "private result",
      stderr: "",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
      malformedEventCount: 0,
    },
  });
  await flush();

  const blocked = manager.get("job-1");
  assert.equal(blocked?.queuedFollowUp, true);
  assert.equal(blocked?.blockedByResult, true);
  assert.equal(projectJobStatus(blocked!, 100).queuedFollowUp, true);
  assert.equal(projectJobStatus(blocked!, 100).blockedByResult, true);

  manager.collect("job-1");
  const released = manager.get("job-1");
  assert.equal(released?.queuedFollowUp, false);
  assert.equal(released?.blockedByResult, false);
  assert.equal(projectJobStatus(released!, 100).queuedFollowUp, false);
  assert.equal(projectJobStatus(released!, 100).blockedByResult, false);
});

test("collect returns the full ready result before releasing it and starts its queued follow-up", async () => {
  const runner = new ControlledSessionRunner();
  const manager = capturingManager({ runner, now: () => 100 });
  const result = {
    output: "full result",
    stderr: "private stderr",
    usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, cost: 5, turns: 6 },
    malformedEventCount: 7,
  };

  await manager.enqueue(requests(1), profiles, defaults);
  await manager.send("job-1", "Follow up");
  runner.sessions[0]?.emitUncloned({ type: "settled", result });
  await flush();
  result.usage.input = 99;

  const collected = manager.collect("job-1");
  assert.equal(collected.facts.sessionState, "open");
  assert.equal(collected.facts.resultState, "collected");
  assert.match(collected.content, /full result/u);
  assert.deepEqual(capturedResults.get(manager)?.generation.result, {
    output: "full result",
    stderr: "private stderr",
    usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, cost: 5, turns: 6 },
    malformedEventCount: 7,
  });
  assert.equal(manager.get("job-1")?.generation.resultState, "none");
  assert.equal("resultPreview" in (manager.get("job-1")?.generation ?? {}), false);
  assert.deepEqual(runner.sessions[0]?.prompts, ["Task 1", "Follow up"]);
  assert.equal(runner.sessions[0]?.abortCalls, 0);
  assert.equal(runner.sessions[0]?.closeCalls, 0);

  assert.throws(() => manager.collect("job-1"), rejectionKind("no_ready_result"));
  assert.throws(() => manager.discard("job-1"), rejectionKind("no_ready_result"));
});

test("collected snapshots retain a bounded terminal-safe output preview without full results", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner, now: () => 100 });
  const output = `first line\n\tvisible\u0000\u0007\u001b[2J\u001b]0;hidden\u0007\u009b31m\u009dprivate\u009c${"😀".repeat(1_000)}PRIVATE_FULL_TAIL`;

  await manager.enqueue(requests(1), profiles, defaults);
  runner.sessions[0]?.emit({
    type: "settled",
    result: {
      output,
      stderr: "PRIVATE_STDERR",
      errorMessage: "PRIVATE_ERROR",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
      malformedEventCount: 0,
    },
  });
  await flush();
  manager.collect("job-1");

  const snapshot = manager.get("job-1")!;
  const preview = snapshot.generation.resultPreview;
  assert.equal(snapshot.generation.resultState, "collected");
  assert.ok(preview?.startsWith("first line\n"));
  assert.ok(Buffer.byteLength(preview ?? "", "utf8") <= 1_024);
  assert.equal(Buffer.from(preview ?? "", "utf8").toString("utf8"), preview);
  assert.doesNotMatch(preview ?? "", /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/u);
  assert.doesNotMatch(JSON.stringify(snapshot), /PRIVATE_FULL_TAIL|PRIVATE_STDERR|PRIVATE_ERROR/u);

  snapshot.generation.resultPreview = "mutated";
  assert.notEqual(manager.get("job-1")!.generation.resultPreview, "mutated");

  const closed = await manager.close("job-1");
  assert.ok(closed.generation.resultPreview?.startsWith("first line\n"));
});

test("collect returns the consumed generation even when release advances the session", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  await manager.enqueue(requests(1), profiles, defaults);
  await manager.send("job-1", "Follow up");
  runner.sessions[0]!.emit({ type: "settled", result: { output: "first result", stderr: "", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 }, malformedEventCount: 0 } });
  const collected = manager.collect("job-1");
  assert.equal(collected.facts.generationNumber, 1);
  assert.equal(collected.facts.resultState, "collected");
  assert.match(collected.content, /first result/u);
  assert.equal(manager.get("job-1")?.generation.number, 2);
});

test("collect preparation failure keeps the result ready and blocks follow-up until retry", async () => {
  const runner = new ControlledSessionRunner();
  let fail = true;
  const manager = new SubagentManager({ runner, formatResult: (session: SubagentSession) => {
    if (fail) throw new Error("formatter failure");
    return formatCollectedResult(session);
  } });
  await manager.enqueue(requests(1), profiles, defaults);
  await manager.send("job-1", "Follow up");
  runner.sessions[0]!.emit({ type: "settled", result: { output: "still ready", stderr: "", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 }, malformedEventCount: 0 } });
  let notifications = 0;
  const unsubscribe = manager.subscribe(() => { notifications += 1; });
  const beforeCollect = notifications;
  assert.throws(() => manager.collect("job-1"), (error: unknown) => error instanceof CollectionError && error.reason === "preparation_failed");
  assert.equal(manager.get("job-1")?.generation.resultState, "ready");
  assert.equal(notifications, beforeCollect);
  assert.equal(manager.get("job-1")?.generation.number, 1);
  fail = false;
  assert.match(manager.collect("job-1").content, /still ready/u);
  assert.equal(manager.get("job-1")?.generation.number, 2);
  unsubscribe();
});

test("collect rejects a stale selection without releasing replacement work", async () => {
  const runner = new ControlledSessionRunner();
  let manager: SubagentManager;
  manager = new SubagentManager({ runner, formatResult: (session: SubagentSession) => {
    const content = formatCollectedResult(session);
    manager.discard("job-1");
    runner.sessions[0]!.emit({ type: "settled", result: { output: "replacement", stderr: "", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 }, malformedEventCount: 0 } });
    return content;
  } });
  await manager.enqueue(requests(1), profiles, defaults);
  await manager.send("job-1", "Follow up");
  runner.sessions[0]!.emit({ type: "settled", result: { output: "original", stderr: "", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 }, malformedEventCount: 0 } });
  assert.throws(() => manager.collect("job-1"), (error: unknown) => error instanceof CollectionError && error.reason === "release_failed");
  assert.equal(manager.get("job-1")?.generation.number, 2);
  assert.equal(manager.get("job-1")?.generation.resultState, "ready");
});

test("collect returns prepared content when a post-commit scheduling effect throws", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  await manager.enqueue(requests(1), profiles, defaults);
  await manager.send("job-1", "Follow up");
  runner.sessions[0]!.emit({ type: "settled", result: { output: "committed result", stderr: "", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 }, malformedEventCount: 0 } });
  const internal = manager as unknown as { moveOpenedSessionsToReadyQueue: () => void };
  const original = internal.moveOpenedSessionsToReadyQueue;
  internal.moveOpenedSessionsToReadyQueue = function () {
    internal.moveOpenedSessionsToReadyQueue = original;
    throw new Error("one-shot scheduling failure before mutation");
  };
  const collected = manager.collect("job-1");
  assert.match(collected.content, /committed result/u);
  assert.equal(collected.facts.generationNumber, 1);
  assert.throws(() => manager.collect("job-1"), rejectionKind("no_ready_result"));
  assert.equal(manager.get("job-1")?.queuedFollowUp, true);
  await flush();
  assert.equal(manager.get("job-1")?.generation.number, 2);
  assert.deepEqual(runner.sessions[0]?.prompts, ["Task 1", "Follow up"]);
  runner.sessions[0]!.emit({ type: "settled", result: { output: "follow-up result", stderr: "", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 }, malformedEventCount: 0 } });
  assert.match(manager.collect("job-1").content, /follow-up result/u);
});

test("follow-up allocation failure preserves the queue for a later scheduler retry", async () => {
  const runner = new ControlledSessionRunner();
  let failClock = false;
  const manager = new SubagentManager({ runner, now: () => {
    if (failClock) { failClock = false; throw new Error("allocation clock failed"); }
    return 100;
  } });
  await manager.enqueue(requests(1), profiles, defaults);
  await manager.send("job-1", "Follow up");
  runner.sessions[0]!.emit({ type: "settled", result: { output: "first", stderr: "", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 }, malformedEventCount: 0 } });
  failClock = true;
  assert.match(manager.collect("job-1").content, /first/u);
  assert.equal(manager.get("job-1")?.queuedFollowUp, true);
  await flush();
  assert.equal(manager.get("job-1")?.generation.number, 2);
  assert.deepEqual(runner.sessions[0]?.prompts, ["Task 1", "Follow up"]);
  runner.sessions[0]!.emit({ type: "settled", result: { output: "second", stderr: "", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 }, malformedEventCount: 0 } });
  assert.match(manager.collect("job-1").content, /second/u);
});

test("replacing a follow-up during allocation keeps the replacement behind earlier submissions", async () => {
  const runner = new ControlledSessionRunner();
  const dispatched: string[] = [];
  let reenter = false;
  let cancelled: ReturnType<SubagentManager["cancel"]> | undefined;
  let replacement: ReturnType<SubagentManager["send"]> | undefined;
  const manager = new SubagentManager({ runner, now: () => {
    if (reenter) {
      reenter = false;
      manager.discard("job-2");
      cancelled = manager.cancel("job-1");
      // The same message is still a different submission.
      replacement = manager.send("job-1", "First message");
    }
    return 100;
  } });
  await manager.enqueue(requests(2), profiles, defaults);
  for (const [index, child] of runner.sessions.entries()) {
    child.emit({ type: "settled", result: sendResult });
    child.prompt = async (message) => { dispatched.push(`${index + 1}: ${message}`); };
  }
  await manager.send("job-1", "First message");
  await manager.send("job-2", "Second message");

  reenter = true;
  manager.discard("job-1");

  assert.equal((await cancelled)?.queuedFollowUp, false);
  const sent = await replacement;
  assert.equal(sent?.disposition, "follow_up_queued");
  assert.equal(sent?.session.generation.number, 1);
  assert.deepEqual(dispatched, ["2: Second message", "1: First message"]);
  assert.deepEqual(manager.list().map(({ generation }) => generation.number), [2, 2]);
});

test("a result released from a prompt notification does not strand its follow-up", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  await manager.enqueue(requests(2), profiles, defaults);
  for (const child of runner.sessions) child.emit({ type: "settled", result: sendResult });
  await manager.send("job-1", "Unblocked during dispatch");
  manager.discard("job-2");
  let released = false;
  const unsubscribe = manager.subscribe(([, second]) => {
    if (released || second?.generation.number !== 2 || second.generation.state !== "running") return;
    manager.discard("job-1");
    released = true;
  });

  await manager.send("job-2", "Dispatch now");
  unsubscribe();
  assert.equal(released, true);
  assert.deepEqual(runner.sessions[0]!.prompts, ["Task 1", "Unblocked during dispatch"]);
});

test("a follow-up unblocked during allocation keeps its earlier FIFO position", async () => {
  const runner = new ControlledSessionRunner();
  let releaseOlder = false;
  const manager = new SubagentManager({ runner, now: () => {
    if (releaseOlder) {
      releaseOlder = false;
      manager.discard("job-1");
    }
    return 100;
  } });
  await manager.enqueue(requests(2), profiles, defaults);
  const dispatched: string[] = [];
  for (const child of runner.sessions) {
    child.emit({ type: "settled", result: sendResult });
    child.prompt = async (message) => { dispatched.push(message); };
  }
  await manager.send("job-1", "Older");
  await manager.send("job-2", "Newer");

  releaseOlder = true;
  manager.discard("job-2");
  assert.deepEqual(dispatched, ["Older", "Newer"]);
});

test("follow-up snapshot failure preserves current and later queued work for retry", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  await manager.enqueue(requests(3), profiles, defaults);
  let acknowledge!: () => void;
  runner.sessions[0]!.steer = () => new Promise<void>((resolve) => { acknowledge = resolve; });
  const redirect = manager.send("job-1", "steer", "redirect");
  await manager.send("job-1", "first follow-up");
  await manager.send("job-2", "second follow-up");
  for (const child of runner.sessions) child.emit({ type: "settled", result: sendResult });

  const internal = manager as unknown as {
    pumping: boolean;
    snapshot: (entry: { session: { id: string } }) => ReturnType<SubagentManager["get"]>;
  };
  internal.pumping = true;
  manager.discard("job-1");
  manager.discard("job-2");
  internal.pumping = false;
  const snapshot = internal.snapshot;
  let failed = false;
  internal.snapshot = function (entry) {
    if (!failed && entry.session.id === "job-1") {
      failed = true;
      throw new Error("one-shot snapshot failure");
    }
    return snapshot.call(manager, entry);
  };
  assert.match(manager.collect("job-3").content, /done/u);
  assert.equal(failed, true);
  await flush();
  internal.snapshot = snapshot;

  assert.deepEqual(runner.sessions[0]!.prompts, ["Task 1", "first follow-up"]);
  assert.deepEqual(runner.sessions[1]!.prompts, ["Task 2", "second follow-up"]);
  assert.equal(manager.get("job-1")!.generation.number, 2);
  assert.equal(manager.get("job-2")!.generation.number, 2);
  acknowledge();
  assert.equal((await redirect).session.generation.number, 1);
});

test("dispatch clock failure leaves allocated follow-up queued for retry", async () => {
  const runner = new ControlledSessionRunner();
  let readsUntilFailure = 0;
  const manager = new SubagentManager({ runner, now: () => {
    if (readsUntilFailure > 0 && --readsUntilFailure === 0) throw new Error("dispatch clock failed");
    return 100;
  } });
  await manager.enqueue(requests(1), profiles, defaults);
  await manager.send("job-1", "Original follow-up prompt");
  runner.sessions[0]!.emit({ type: "settled", result: { output: "first", stderr: "", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 }, malformedEventCount: 0 } });
  readsUntilFailure = 2;
  assert.match(manager.collect("job-1").content, /first/u);
  assert.equal(readsUntilFailure, 0);
  assert.equal(manager.get("job-1")?.generation.number, 2);
  assert.equal(manager.get("job-1")?.generation.state, "queued");
  assert.equal((manager as unknown as { activeIds: Set<string> }).activeIds.has("job-1"), false);
  assert.deepEqual(runner.sessions[0]?.prompts, ["Task 1"]);
  await flush();
  assert.equal(manager.get("job-1")?.generation.state, "running");
  assert.deepEqual(runner.sessions[0]?.prompts, ["Task 1", "Original follow-up prompt"]);
  runner.sessions[0]!.emit({ type: "settled", result: { output: "second", stderr: "", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 }, malformedEventCount: 0 } });
  assert.match(manager.collect("job-1").content, /second/u);
});

test("a dispatch clock cancellation cannot revive a queued generation or strand its successor", async () => {
  const runner = new ControlledSessionRunner();
  let readsUntilCancel = 0;
  let cancelled: ReturnType<SubagentManager["cancel"]> | undefined;
  const manager = new SubagentManager({ runner, now: () => {
    if (readsUntilCancel > 0 && --readsUntilCancel === 0) cancelled = manager.cancel("job-5");
    return 100;
  } });
  await manager.enqueue(requests(6), profiles, defaults);
  await manager.send("job-5", "Replacement generation");

  readsUntilCancel = 2; // Settlement time, then the queued head's dispatch time.
  runner.sessions[0]!.emit({ type: "settled", result: sendResult });
  const outcome = await cancelled;
  assert.deepEqual([outcome?.generation.number, outcome?.generation.state], [1, "cancelled"]);
  assert.deepEqual(runner.sessions[4]!.prompts, []);
  assert.deepEqual(runner.sessions[5]!.prompts, ["Task 6"]);
  assert.equal(manager.get("job-5")?.generation.number, 2);
  assert.equal(manager.get("job-5")?.generation.state, "queued");

  runner.sessions[1]!.emit({ type: "settled", result: sendResult });
  assert.deepEqual(runner.sessions[4]!.prompts, ["Replacement generation"]);
});

test("pre-prompt snapshot failure does not strand follow-up dispatch", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  await manager.enqueue(requests(1), profiles, defaults);
  await manager.send("job-1", "Follow up");
  runner.sessions[0]!.emit({ type: "settled", result: { output: "first", stderr: "", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 }, malformedEventCount: 0 } });
  const list = manager.list.bind(manager);
  let failures = 0;
  manager.list = () => {
    manager.list = list;
    failures += 1;
    throw new Error("one-shot snapshot failure");
  };
  assert.match(manager.collect("job-1").content, /first/u);
  assert.equal(failures, 1);
  assert.deepEqual(runner.sessions[0]?.prompts, ["Task 1", "Follow up"]);
  runner.sessions[0]!.emit({ type: "settled", result: { output: "second", stderr: "", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 }, malformedEventCount: 0 } });
  assert.match(manager.collect("job-1").content, /second/u);
  await flush();
});

test("post-commit pump retry stops after one further failure", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  await manager.enqueue(requests(1), profiles, defaults);
  await manager.send("job-1", "Follow up");
  runner.sessions[0]!.emit({ type: "settled", result: { output: "first", stderr: "", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 }, malformedEventCount: 0 } });
  const internal = manager as unknown as { moveOpenedSessionsToReadyQueue: () => void };
  const original = internal.moveOpenedSessionsToReadyQueue;
  let attempts = 0;
  internal.moveOpenedSessionsToReadyQueue = () => { attempts += 1; throw new Error("persistent failure"); };
  assert.match(manager.collect("job-1").content, /first/u);
  await flush();
  await flush();
  assert.equal(attempts, 2);
  assert.equal(manager.get("job-1")?.queuedFollowUp, true);
  internal.moveOpenedSessionsToReadyQueue = original;
});

test("collect classifies preview preparation failure before releasing the ready result", async () => {
  const runner = new ControlledSessionRunner();
  let failPreview = false;
  const manager = new SubagentManager({ runner, now: () => 100, formatResult: (session: SubagentSession) => {
    const content = formatCollectedResult(session);
    failPreview = true;
    return content;
  } });

  await manager.enqueue(requests(1), profiles, defaults);
  runner.sessions[0]?.emit({
    type: "settled",
    result: {
      output: "still ready",
      stderr: "",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
      malformedEventCount: 0,
    },
  });
  await flush();

  type InternalEntry = { work: { current(): Readonly<SubagentGeneration> } };
  const entry = (manager as unknown as { sessions: Map<string, InternalEntry> }).sessions.get("job-1")!;
  const result = entry.work.current().result!;
  Object.defineProperty(result, "output", { configurable: true, enumerable: true, get: () => {
    if (failPreview) throw new Error("preview failure");
    return "still ready";
  } });

  assert.throws(() => manager.collect("job-1"), (error: unknown) => error instanceof CollectionError && error.reason === "release_failed");
  failPreview = false;
  assert.equal(manager.get("job-1")?.generation.resultState, "ready");
  assert.equal(result.output, "still ready");
});

test("collect keeps only a safe preview when an idle child exits unexpectedly", async () => {
  const runner = new ControlledSessionRunner();
  const manager = capturingManager({ runner });
  const releasedOutput = `${"safe preview ".repeat(100)}PRIVATE_RELEASED_FULL_TAIL`;

  await manager.enqueue(requests(1), profiles, defaults);
  runner.sessions[0]?.emit({ type: "output", text: releasedOutput });
  runner.sessions[0]?.emit({
    type: "settled",
    result: {
      output: releasedOutput,
      stderr: "PRIVATE_RELEASED_STDERR",
      errorMessage: "PRIVATE_RELEASED_ERROR",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
      malformedEventCount: 0,
    },
  });
  await flush();

  assert.equal(retainedCapture(manager, "job-1")?.output, releasedOutput);
  assert.equal(collectCaptured(manager, "job-1")?.output, releasedOutput);
  assert.equal(retainedCapture(manager, "job-1"), undefined);

  runner.sessions[0]?.exit({ exitCode: 1, expected: false, error: "child lost after collect", stderr: "" });
  await flush();

  const failed = manager.get("job-1");
  assert.equal(failed?.state, "failed");
  assert.equal(failed?.generation.resultState, "collected");
  assert.ok(failed?.generation.resultPreview?.startsWith("safe preview "));
  assert.doesNotMatch(JSON.stringify(failed), /PRIVATE_RELEASED_(?:FULL_TAIL|STDERR|ERROR)/u);
  assert.throws(() => manager.collect("job-1"), rejectionKind("no_ready_result"));
});

test("discard keeps no result content when an idle child exits unexpectedly", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });

  await manager.enqueue(requests(1), profiles, defaults);
  runner.sessions[0]?.emit({ type: "output", text: "PRIVATE_DISCARDED_OUTPUT" });
  runner.sessions[0]?.emit({
    type: "settled",
    result: {
      output: "PRIVATE_DISCARDED_OUTPUT",
      stderr: "PRIVATE_DISCARDED_STDERR",
      errorMessage: "PRIVATE_DISCARDED_ERROR",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
      malformedEventCount: 0,
    },
  });
  await flush();

  assert.equal(retainedCapture(manager, "job-1")?.output, "PRIVATE_DISCARDED_OUTPUT");
  manager.discard("job-1");
  assert.equal(retainedCapture(manager, "job-1"), undefined);

  runner.sessions[0]?.exit({ exitCode: 1, expected: false, error: "child lost after discard", stderr: "" });
  await flush();

  const failed = manager.get("job-1");
  assert.equal(failed?.state, "failed");
  assert.equal(failed?.generation.resultState, "discarded");
  assert.doesNotMatch(JSON.stringify(failed), /PRIVATE_DISCARDED_(?:OUTPUT|STDERR|ERROR)/u);
  assert.throws(() => manager.collect("job-1"), rejectionKind("no_ready_result"));
});

test("discard releases a ready result without exposing it or closing its session", async () => {
  const runner = new ControlledSessionRunner();
  let formatterCalls = 0;
  const manager = new SubagentManager({ runner, formatResult: (session: SubagentSession) => {
    formatterCalls += 1;
    return formatCollectedResult(session);
  } });

  await manager.enqueue(requests(1), profiles, defaults);
  await manager.send("job-1", "Follow up");
  runner.sessions[0]?.emit({
    type: "settled",
    result: {
      output: "discarded result",
      stderr: "private stderr",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
      errorMessage: "private error",
      malformedEventCount: 0,
    },
  });
  await flush();

  const discarded = manager.discard("job-1");
  assert.equal(formatterCalls, 0);
  assert.equal(discarded.state, "open");
  assert.deepEqual([discarded.generation.number, discarded.queuedFollowUp, discarded.generation.state], [1, true, "completed"]);
  assert.equal(discarded.generation.resultState, "discarded");
  assert.equal(manager.get("job-1")?.generation.number, 2);
  assert.equal("result" in discarded.generation, false);
  assert.equal("resultPreview" in discarded.generation, false);
  assert.deepEqual(runner.sessions[0]?.prompts, ["Task 1", "Follow up"]);
  assert.equal(runner.sessions[0]?.abortCalls, 0);
  assert.equal(runner.sessions[0]?.closeCalls, 0);

  assert.throws(() => manager.collect("job-1"), rejectionKind("no_ready_result"));
  assert.throws(() => manager.discard("job-1"), rejectionKind("no_ready_result"));
});

test("pending prompt rejection yields to an unexpected close before scheduling its queued follow-up", async () => {
  const runner = new PromptRejectedBeforeCloseRunner();
  const manager = new SubagentManager({ runner, now: () => 100 });

  await manager.enqueue(requests(1), profiles, defaults);
  await manager.send("job-1", "Follow up after the failed prompt");
  runner.sessions[0]?.exit({ exitCode: 1, expected: false, error: "child lost", stderr: "" });
  await flush();

  assert.equal(manager.get("job-1")?.state, "failed");
  assert.deepEqual(runner.sessions[0]?.prompts, ["Task 1"]);
});

class RpcChild extends EventEmitter {
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  readonly writes: string[] = [];
  readonly stdin = Object.assign(new EventEmitter(), {
    write: (data: string): boolean => {
      this.writes.push(data);
      const command = JSON.parse(data) as { id: string; type: string };
      if (command.type === "get_state" || (command.type === "prompt" && !this.silentPrompt)) {
        queueMicrotask(() => this.emitRecords({
          id: command.id,
          type: "response",
          command: command.type,
          success: true,
        }));
      }
      return true;
    },
  });

  constructor(readonly pid: number, private readonly silentPrompt: boolean) { super(); }

  emitRecords(...records: object[]): void {
    this.stdout.emit("data", Buffer.from(records.map((record) => `${JSON.stringify(record)}\n`).join("")));
  }

  kill(_signal: NodeJS.Signals): boolean {
    return true;
  }

  close(code: number | null, signal?: NodeJS.Signals): void {
    this.emit("close", code, signal);
  }
}

test("silent RPC prompt timeout keeps the fifth generation queued until the child actually exits", async () => {
  const children = Array.from({ length: 5 }, (_, index) => new RpcChild(index + 1, index === 0));
  const timers: Array<{ callback: () => void; delay: number; cleared: boolean }> = [];
  const treeSignals: Array<{ target: number; signal: NodeJS.Signals }> = [];
  let childIndex = 0;
  const runner = new PiRpcSessionRunner({
    platform: "linux",
    spawnProcess: () => children[childIndex++]!,
    signalProcessTree(target, signal) {
      treeSignals.push({ target, signal });
      return true;
    },
    setTimer(callback, delay) {
      const timer = { callback, delay, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimer(timer) {
      (timer as { cleared: boolean }).cleared = true;
    },
  });
  const manager = capturingManager({ runner, now: () => 100 });
  const publicProfile = { ...profile, systemPrompt: "" };

  await manager.enqueue(requests(5), new Map([[publicProfile.name, publicProfile]]), defaults);
  await flush();
  const first = children[0]!;
  const fifth = children[4]!;
  const firstPrompt = first.writes.map((write) => JSON.parse(write) as { id: string; type: string })
    .find((command) => command.type === "prompt");
  assert.ok(firstPrompt);
  assert.equal(fifth.writes.filter((write) => (JSON.parse(write) as { type: string }).type === "prompt").length, 0);

  const promptTimeout = timers.find((timer) => !timer.cleared && timer.delay === 10_000);
  assert.ok(promptTimeout);
  promptTimeout.callback();
  await flush();

  assert.deepEqual(treeSignals, [{ target: -1, signal: "SIGTERM" }]);
  assert.equal(manager.get("job-1")?.generation.state, "running");
  assert.equal(manager.get("job-1")?.generation.resultState, "none");
  assert.equal(fifth.writes.filter((write) => (JSON.parse(write) as { type: string }).type === "prompt").length, 0);

  first.stdout.emit("data", Buffer.from(`${JSON.stringify({
    id: firstPrompt.id,
    type: "response",
    command: "prompt",
    success: true,
  })}\n${JSON.stringify({
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", delta: "late output" },
  })}\n${JSON.stringify({ type: "agent_settled" })}\n`));
  await flush();

  assert.equal(manager.get("job-1")?.generation.state, "running");
  assert.equal(manager.get("job-1")?.generation.resultState, "none");
  assert.equal(fifth.writes.filter((write) => (JSON.parse(write) as { type: string }).type === "prompt").length, 0);

  first.close(null, "SIGTERM");
  await flush();

  assert.equal(manager.get("job-1")?.state, "failed");
  assert.equal(collectCaptured(manager, "job-1")?.output, "");
  assert.deepEqual(
    fifth.writes
      .map((write) => JSON.parse(write) as { type: string; message?: string })
      .filter((command) => command.type === "prompt")
      .map((command) => command.message),
    ["Task 5"],
  );

  for (const child of children.slice(1)) child.close(1);
  await flush();
  assert.ok(timers.every((timer) => timer.cleared));
});

for (const [first, expectedState, expectedResult] of [
  ["abort acknowledgement", "cancelling", "none"],
  ["settlement", "cancelled", "ready"],
] as const) {
  test(`cancel reports the outcome when ${first} comes first in one RPC stdout chunk`, async (t) => {
    const child = new RpcChild(1, false);
    const runner = new PiRpcSessionRunner({ spawnProcess: () => child });
    const manager = new SubagentManager({ runner });
    t.after(() => child.close(0));
    await manager.enqueue(requests(1), new Map([[profile.name, { ...profile, systemPrompt: "" }]]), defaults);

    const cancellation = manager.cancel("job-1");
    const joined = manager.cancel("job-1");
    const commands = child.writes.map((write) => JSON.parse(write) as { id: string; type: string });
    assert.deepEqual(commands.map(({ type }) => type), ["get_state", "prompt", "abort"]);
    const acknowledgement = { type: "response", id: commands[2]!.id, command: "abort", success: true };
    const settlement = { type: "agent_settled" };
    child.emitRecords(...(first === "settlement" ? [settlement, acknowledgement] : [acknowledgement, settlement]));

    const [outcome, repeated] = await Promise.all([cancellation, joined]);
    assert.deepEqual([outcome.generation.number, outcome.generation.state, outcome.generation.resultState], [1, expectedState, expectedResult]);
    assert.deepEqual(repeated, outcome);
    const live = manager.get("job-1")!.generation;
    assert.deepEqual([live.state, live.resultState], ["cancelled", "ready"]);
    assert.equal(child.writes.length, 3);
  });
}

test("prompt rejections keep eight opened sessions at capacity", async () => {
  const runner = new PromptFailingRunner(Array.from({ length: 8 }, (_, index) => index));
  const manager = new SubagentManager({ runner, now: () => 100 });

  await manager.enqueue(requests(8), profiles, defaults);
  await flush();

  assert.deepEqual(runner.sessions.map((session) => session.prompts), [
    ["Task 1"], ["Task 2"], ["Task 3"], ["Task 4"], ["Task 5"], ["Task 6"], ["Task 7"], ["Task 8"],
  ]);
  assert.deepEqual(manager.list().map((session) => session.state), Array(8).fill("open"));
  assert.deepEqual(manager.list().map((session) => session.generation.state), Array(8).fill("failed"));
  await assert.rejects(manager.enqueue(requests(1), profiles, defaults), /eight open sessions/i);
  assert.equal(runner.sessions.length, 8);
});

test("synchronous prompt settlement records a started generation before completion", async () => {
  const result = {
    output: "done",
    stderr: "",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
    malformedEventCount: 0,
  };
  const runner = new ControlledSessionRunner({ settleOnPrompt: result });
  const manager = new SubagentManager({ runner, now: () => 100 });

  await manager.enqueue(requests(1), profiles, defaults);

  const generation = manager.get("job-1")?.generation;
  assert.equal(generation?.state, "completed");
  assert.equal(generation?.resultState, "ready");
  assert.equal(generation?.startedAt, 100);
  assert.equal(generation?.finishedAt, 100);
});

test("cancel aborts running work once, retains its slot, and keeps the session open after settlement", async () => {
  const runner = new ControlledSessionRunner({ deferOpens: true });
  const manager = capturingManager({ runner });

  const enqueued = manager.enqueue(requests(5), profiles, defaults);
  for (let index = 0; index < 4; index += 1) runner.resolveOpen(index);
  await flush();

  assert.equal(manager.get("job-1")?.cancellable, true);
  assert.equal(manager.get("job-5")?.cancellable, true);
  await manager.cancel("job-1");
  await manager.cancel("job-1");
  const first = runner.sessions.find((session) => session.prompts[0] === "Task 1");
  assert.ok(first);
  assert.equal(first.abortCalls, 1);
  assert.equal(first.closeCalls, 0);
  assert.equal(manager.get("job-1")?.generation.state, "cancelling");
  assert.equal(manager.get("job-1")?.cancellable, true);

  const fifth = runner.resolveOpen(4);
  await flush();
  assert.deepEqual(fifth.prompts, []);

  first.emit({
    type: "settled",
    result: {
      output: "partial result",
      stderr: "",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
      malformedEventCount: 0,
    },
  });
  await enqueued;

  assert.equal(manager.get("job-1")?.state, "open");
  assert.equal(manager.get("job-1")?.generation.state, "cancelled");
  assert.equal(manager.get("job-1")?.generation.resultState, "ready");
  assert.equal(manager.get("job-1")?.cancellable, false);
  assert.equal(collectCaptured(manager, "job-1")?.output, "partial result");
  assert.deepEqual(fifth.prompts, ["Task 5"]);
});

for (const resuming of [false, true]) for (const first of ["prompt rejection", "abort acknowledgement"] as const) {
  test(`cancel reconciles an idle abort and a rejected ${resuming ? "help reply" : "fresh prompt"} (${first} first)`, async () => {
    const runner = new ControlledSessionRunner({ deferOpens: true });
    const manager = new SubagentManager({ runner });
    const opening = manager.enqueue(requests(5), profiles, defaults);
    const child = runner.resolveOpen(0);
    const prompt = child.prompt.bind(child);
    let rejectPrompt!: (error: Error) => void;
    child.prompt = (message) => {
      if (resuming && message === "Task 1") return prompt(message);
      return new Promise<void>((_, reject) => { rejectPrompt = reject; });
    };
    let acknowledgeAbort!: () => void;
    child.abort = (onAcknowledged?: () => void) => new Promise<void>((resolve) => {
      acknowledgeAbort = () => { onAcknowledged?.(); resolve(); };
    });
    const others = [1, 2, 3, 4].map((index) => runner.resolveOpen(index));
    await opening;
    if (resuming) {
      child.emit({ type: "report", reportId: "A", kind: "help_request", message: "Question A", timestamp: 1 });
      child.emit({ type: "settled", result: sendResult });
      // The fifth job gets the slot when help settles; free one before resuming.
      others[0]!.emit({ type: "settled", result: sendResult });
      await manager.send("job-1", "Answer A");
      await manager.send("job-2", "Next queued work");
      manager.discard("job-2");
    }
    const queued = resuming ? others[0]! : others[3]!;
    const queuedPrompts = resuming ? ["Task 2"] : [];
    const cancellation = manager.cancel("job-1");
    const error = new Error("Child rejected prompt");

    if (first === "prompt rejection") rejectPrompt(error);
    else acknowledgeAbort();
    await flush();
    assert.equal(manager.get("job-1")?.generation.state, "cancelling");
    assert.deepEqual(queued.prompts, queuedPrompts);

    if (first === "prompt rejection") acknowledgeAbort();
    else rejectPrompt(error);
    assert.equal((await cancellation).generation.state, "cancelling");
    await flush();
    const job = manager.get("job-1")!;
    assert.equal(job.generation.state, resuming ? "waiting_for_parent" : "failed");
    assert.equal(job.generation.resultState, "none");
    assert.equal(job.pendingHelpQuestion, resuming ? "Question A" : undefined);
    assert.equal(job.errorMessage, resuming ? undefined : error.message);
    assert.deepEqual(queued.prompts, [...queuedPrompts, resuming ? "Next queued work" : "Task 5"]);
  });
}

for (const response of ["acknowledgement", "rejection", "synchronous throw"] as const) {
  const name = "cancel joins from the cancelling notification";
  test(response === "acknowledgement" ? name : `${name} (${response})`, async () => {
    const runner = new ControlledSessionRunner();
    const manager = new SubagentManager({ runner });
    await manager.enqueue(requests(1), profiles, defaults);
    const child = runner.sessions[0]!;
    const error = new Error("abort rejected");
    let acknowledge!: () => void;
    let reject!: (error: Error) => void;
    const abort = new Promise<void>((resolve, rejectAbort) => { acknowledge = resolve; reject = rejectAbort; });
    child.abort = () => {
      child.abortCalls += 1;
      if (response === "synchronous throw") throw error;
      return abort;
    };

    let completed = 0;
    const observeCancel = () => manager.cancel("job-1").then(
      (value) => { completed += 1; return { status: "fulfilled", value } as const; },
      (reason: unknown) => { completed += 1; return { status: "rejected", reason } as const; },
    );
    let joined: ReturnType<typeof observeCancel> | undefined;
    let callsAtNotification: number | undefined;
    const unsubscribe = manager.subscribe(([job]) => {
      if (callsAtNotification !== undefined || job?.generation.state !== "cancelling") return;
      callsAtNotification = child.abortCalls;
      joined = observeCancel();
    });
    const first = observeCancel();
    unsubscribe();
    assert.equal(callsAtNotification, 0);
    assert.ok(joined);
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    assert.equal(child.abortCalls, 1);
    let joinedAtAcknowledgement: ReturnType<typeof observeCancel> | undefined;
    if (response !== "synchronous throw") {
      assert.equal(completed, 0);
      if (response === "acknowledgement") {
        acknowledge();
        queueMicrotask(() => {
          child.emit({ type: "telemetry", usage: sendResult.usage });
          joinedAtAcknowledgement = observeCancel();
        });
      } else reject(error);
    }

    const [original, repeated] = await Promise.all([first, joined]);
    if (response === "acknowledgement") {
      assert.equal(original.status, "fulfilled");
      assert.deepEqual(repeated, original);
      assert.deepEqual(await joinedAtAcknowledgement, original);
      assert.equal(original.value.generation.number, 1);
      assert.equal(original.value.generation.state, "cancelling");
      assert.equal(original.value.generation.usage.turns, 0);
      assert.equal(manager.get("job-1")?.generation.usage.turns, 1);
    } else {
      assert.equal(original.status, "rejected");
      assert.equal(repeated.status, "rejected");
      assert.equal(original.reason, error);
      assert.equal(repeated.reason, error);
      assert.equal(manager.get("job-1")?.generation.state, "running");
    }
  });
}

for (const rejectOldAbort of [false, true]) {
  const name = "cancel preserves the settled generation across a second active abort";
  test(rejectOldAbort ? `${name} (old abort rejects)` : name, async () => {
    let now = 100;
    const runner = new ControlledSessionRunner();
    const manager = new SubagentManager({ runner, now: () => now });
    await manager.enqueue(requests(1), profiles, defaults);
    await manager.send("job-1", "follow-up");
    const child = runner.sessions[0]!;
    const aborts: Array<{ acknowledge: () => void; reject: (error: Error) => void }> = [];
    child.abort = () => {
      child.abortCalls += 1;
      return new Promise<void>((acknowledge, reject) => { aborts.push({ acknowledge, reject }); });
    };
    let discarded = false;
    const unsubscribe = manager.subscribe(([job]) => {
      if (discarded || job?.generation.number !== 1 || job.generation.resultState !== "ready") return;
      discarded = true;
      manager.discard("job-1");
    });

    const first = manager.cancel("job-1");
    now = 200;
    child.emit({ type: "settled", result: { ...sendResult, model: "child-model" } });
    unsubscribe();
    assert.equal(discarded, true);
    assert.equal(manager.get("job-1")?.generation.number, 2);
    assert.equal(manager.get("job-1")?.generation.state, "running");
    assert.deepEqual(child.prompts, ["Task 1", "follow-up"]);

    const second = manager.cancel("job-1");
    assert.equal(child.abortCalls, 2);
    if (rejectOldAbort) {
      const error = new Error("old abort rejected");
      const rejected = assert.rejects(first, (failure: unknown) => failure === error);
      aborts[0]!.reject(error);
      await rejected;
    } else {
      aborts[0]!.acknowledge();
      const cancelled = await first;
      assert.deepEqual([cancelled.generation.number, cancelled.queuedFollowUp, cancelled.generation.state, cancelled.generation.resultState], [1, true, "cancelled", "ready"]);
      assert.equal(cancelled.generation.usage.turns, 1);
      assert.equal(cancelled.generation.finishedAt, 200);
      assert.equal(cancelled.generation.reportedModel, "child-model");
      assert.equal("result" in cancelled.generation, false);
    }
    assert.equal(manager.get("job-1")?.generation.state, "cancelling");
    assert.equal(manager.get("job-1")?.errorMessage, undefined);
    let joinedCompleted = false;
    const joined = manager.cancel("job-1");
    void joined.then(() => { joinedCompleted = true; });
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    assert.equal(child.abortCalls, 2);
    assert.equal(joinedCompleted, false);
    aborts[1]!.acknowledge();
    const [cancelling, repeated] = await Promise.all([second, joined]);
    assert.deepEqual(repeated, cancelling);
    assert.equal(cancelling.generation.number, 2);
    assert.equal(cancelling.generation.state, "cancelling");
  });
}

test("cancel does not abort a successor started by a cancelling subscriber", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  await manager.enqueue(requests(1), profiles, defaults);
  await manager.send("job-1", "follow-up");
  const child = runner.sessions[0]!;
  let settled = false;
  const unsubscribe = manager.subscribe(([job]) => {
    if (settled || job?.generation.state !== "cancelling") return;
    settled = true;
    child.emit({ type: "settled", result: sendResult });
    manager.discard("job-1");
  });

  const cancelled = await manager.cancel("job-1");
  unsubscribe();
  assert.equal(settled, true);
  assert.deepEqual([cancelled.generation.number, cancelled.generation.state, cancelled.generation.resultState], [1, "cancelled", "ready"]);
  assert.deepEqual(child.prompts, ["Task 1", "follow-up"]);
  assert.equal(manager.get("job-1")?.generation.number, 2);
  assert.equal(manager.get("job-1")?.generation.state, "running");
  assert.equal(child.abortCalls, 0);
});

test("cancel from a running notification publishes cancelling and sends the prompt before abort", async () => {
  const child = new ControlledSession();
  const manager = new SubagentManager({ runner: { open: async () => child } });
  let published = false;
  const observedAtAbort: Array<[boolean, string | undefined]> = [];
  child.abort = async () => { observedAtAbort.push([published, child.prompts.at(-1)]); };
  let cancellation: ReturnType<typeof manager.cancel> | undefined;
  const unsubscribe = manager.subscribe(([job]) => {
    if (!cancellation && job?.generation.state === "running") cancellation = manager.cancel(job.id);
  });
  const unsubscribeObserver = manager.subscribe(([job]) => {
    if (job?.generation.state === "cancelling") published = true;
  });

  await manager.enqueue(requests(1), profiles, defaults);
  assert.ok(cancellation);
  const cancelling = await cancellation;
  unsubscribe();
  unsubscribeObserver();
  assert.equal(cancelling.generation.state, "cancelling");
  assert.deepEqual(observedAtAbort, [[true, "Task 1"]]);
});

for (const settlesBeforeDispatch of [false, true]) {
  test(`reentrant close waits until the pending abort is ${settlesBeforeDispatch ? "skipped" : "sent, not acknowledged"}`, async () => {
    const child = new ControlledSession();
    const manager = new SubagentManager({ runner: { open: async () => child } });
    const commands: string[] = [];
    let acknowledge!: () => void;
    child.abort = () => {
      commands.push("abort");
      return new Promise<void>((resolve) => { acknowledge = resolve; });
    };
    const closeChild = child.close.bind(child);
    child.close = () => { commands.push("shutdown"); return closeChild(); };

    let cancelling: ReturnType<typeof manager.cancel> | undefined;
    let closing: ReturnType<typeof manager.close> | undefined;
    const unsubscribe = manager.subscribe(([job]) => {
      if (!cancelling && job?.generation.state === "running") cancelling = manager.cancel(job.id);
      if (!closing && job?.generation.state === "cancelling") {
        if (settlesBeforeDispatch) child.emit({ type: "settled", result: sendResult });
        closing = manager.close(job.id);
        commands.push("close requested");
      }
    });

    await manager.enqueue(requests(1), profiles, defaults);
    unsubscribe();
    assert.ok(cancelling && closing);
    assert.deepEqual(commands, settlesBeforeDispatch ? ["close requested", "shutdown"] : ["close requested", "abort", "shutdown"]);
    assert.equal((await closing).state, "closed");
    if (!settlesBeforeDispatch) acknowledge();
    const cancelled = await cancelling;
    assert.equal(cancelled.generation.state, "cancelled");
    assert.equal(cancelled.generation.resultState, settlesBeforeDispatch ? "ready" : "none");
  });
}

for (const rejects of [false, true]) {
  test(`cancel joins a settled current generation with an abort pending (${rejects ? "rejection" : "acknowledgement"})`, async () => {
    const runner = new ControlledSessionRunner();
    const manager = new SubagentManager({ runner });
    await manager.enqueue(requests(1), profiles, defaults);
    const child = runner.sessions[0]!;
    let acknowledge!: () => void;
    let reject!: (error: Error) => void;
    child.abort = () => {
      child.abortCalls += 1;
      return new Promise<void>((resolve, rejectAbort) => { acknowledge = resolve; reject = rejectAbort; });
    };

    const first = manager.cancel("job-1");
    child.emit({ type: "settled", result: sendResult });
    const joined = manager.cancel("job-1");
    const outcomes = Promise.allSettled([first, joined]);
    let joinedFinished = false;
    const markFinished = () => { joinedFinished = true; };
    void joined.then(markFinished, markFinished);
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    assert.equal(child.abortCalls, 1);
    assert.equal(joinedFinished, false);
    const error = new Error("abort rejected after settlement");
    if (rejects) reject(error);
    else acknowledge();

    const [original, repeated] = await outcomes;
    if (rejects) {
      assert.equal(original?.status, "rejected");
      assert.equal(repeated?.status, "rejected");
      assert.equal(original.reason, error);
      assert.equal(repeated.reason, error);
    } else {
      assert.equal(original?.status, "fulfilled");
      assert.deepEqual(repeated, original);
      const { generation } = original.value;
      assert.deepEqual([generation.number, generation.state, generation.resultState], [1, "cancelled", "ready"]);
    }
    await assert.rejects(manager.cancel("job-1"), rejectionKind("no_cancellable_work"));
    assert.equal(child.abortCalls, 1);
  });
}

test("cancel removes the queued follow-up after settlement even while the old abort is pending", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  await manager.enqueue(requests(1), profiles, defaults);
  await manager.send("job-1", "follow-up");
  const child = runner.sessions[0]!;
  let acknowledge!: () => void;
  child.abort = () => {
    child.abortCalls += 1;
    return new Promise<void>((resolve) => { acknowledge = resolve; });
  };

  const first = manager.cancel("job-1");
  const joined = manager.cancel("job-1");
  child.emit({ type: "settled", result: sendResult });
  const removed = await Promise.race([manager.cancel("job-1"), flush()]);
  manager.discard("job-1");
  acknowledge();
  const [original, repeated] = await Promise.all([first, joined]);

  assert.deepEqual(child.prompts, ["Task 1"]);
  assert.equal(child.abortCalls, 1);
  assert.equal(removed?.queuedFollowUp, false);
  assert.deepEqual(repeated, original);
  assert.equal(original.queuedFollowUp, true);
});

test("cancel rejects a closing session with cancelling work without a second abort or state change", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });

  await manager.enqueue(requests(1), profiles, defaults);
  const child = runner.sessions[0];
  assert.ok(child);
  let releaseClose!: () => void;
  child.close = () => {
    child.closeCalls += 1;
    return new Promise<void>((resolve) => {
      releaseClose = () => {
        child.exit({ exitCode: 0, expected: true, stderr: "" });
        resolve();
      };
    });
  };

  const closing = manager.close("job-1");
  assert.equal(manager.get("job-1")?.state, "closing");
  assert.equal(manager.get("job-1")?.generation.state, "cancelling");
  assert.equal(manager.get("job-1")?.cancellable, false);
  await assert.rejects(manager.cancel("job-1"), rejectionKind("session_state"));
  assert.equal(child.abortCalls, 1);
  assert.equal(manager.get("job-1")?.state, "closing");
  assert.equal(manager.get("job-1")?.generation.state, "cancelling");

  releaseClose();
  await closing;
});

test("unexpected child exit during cancellation fails work and releases one active slot", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner, now: () => 100 });

  await manager.enqueue(requests(6), profiles, defaults);
  const first = runner.sessions[0];
  const fifth = runner.sessions[4];
  const sixth = runner.sessions[5];
  assert.ok(first && fifth && sixth);
  assert.deepEqual(runner.sessions.slice(0, 4).map((session) => session.prompts), [
    ["Task 1"], ["Task 2"], ["Task 3"], ["Task 4"],
  ]);
  assert.deepEqual(fifth.prompts, []);
  assert.deepEqual(sixth.prompts, []);

  await manager.cancel("job-1");
  first.exit({ exitCode: 1, expected: false, stderr: "" });
  await flush();

  assert.equal(manager.get("job-1")?.state, "failed");
  assert.equal(manager.get("job-1")?.generation.state, "failed");
  assert.equal(manager.get("job-1")?.generation.finishedAt, 100);
  assert.deepEqual(fifth.prompts, ["Task 5"]);
  assert.deepEqual(sixth.prompts, []);

  first.emit({
    type: "settled",
    result: {
      output: "late result",
      stderr: "",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
      malformedEventCount: 0,
    },
  });
  first.exit({ exitCode: 1, expected: false, stderr: "" });
  await flush();

  assert.deepEqual(fifth.prompts, ["Task 5"]);
  assert.deepEqual(sixth.prompts, []);
});

test("unexpected child exit during a pending abort rejects cancellation and fails work", async () => {
  const runner = new ControlledSessionRunner({ rejectAbortOnExit: true });
  const manager = new SubagentManager({ runner, now: () => 100 });

  await manager.enqueue(requests(6), profiles, defaults);
  const first = runner.sessions[0];
  const fifth = runner.sessions[4];
  const sixth = runner.sessions[5];
  assert.ok(first && fifth && sixth);

  const cancellation = manager.cancel("job-1");
  await flush();
  assert.equal(manager.get("job-1")?.generation.state, "cancelling");

  const closed = first.closed;
  first.exit({ exitCode: 1, expected: false, stderr: "" });
  await Promise.all([
    assert.rejects(cancellation, /Child exited before abort response/),
    closed,
  ]);
  await flush();

  assert.equal(manager.get("job-1")?.state, "failed");
  assert.equal(manager.get("job-1")?.generation.state, "failed");
  assert.equal(manager.get("job-1")?.generation.finishedAt, 100);
  assert.deepEqual(fifth.prompts, ["Task 5"]);
  assert.deepEqual(sixth.prompts, []);

  first.emit({
    type: "settled",
    result: {
      output: "late result",
      stderr: "",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
      malformedEventCount: 0,
    },
  });
  first.exit({ exitCode: 1, expected: false, stderr: "" });
  await flush();

  assert.deepEqual(fifth.prompts, ["Task 5"]);
  assert.deepEqual(sixth.prompts, []);
});

test("fatal abort channel failure keeps cancelling work active until confirmed close", async () => {
  const runner = new ControlledSessionRunner({ deferOpens: true });
  const manager = new SubagentManager({ runner, now: () => 100 });

  const enqueued = manager.enqueue(requests(5), profiles, defaults);
  for (let index = 0; index < 5; index += 1) runner.resolveOpen(index);
  await enqueued;
  const first = runner.sessions.find((session) => session.prompts[0] === "Task 1");
  const fifth = runner.sessions.find((session) => session.prompts.length === 0);
  assert.ok(first && fifth);
  first.abort = async () => {
    first.abortCalls += 1;
    throw new SessionChannelFailureError("command_timeout");
  };

  await assert.rejects(manager.cancel("job-1"), (error: unknown) =>
    error instanceof SessionChannelFailureError,
  );
  assert.equal(manager.get("job-1")?.generation.state, "cancelling");
  assert.equal(manager.get("job-1")?.errorMessage, "Child Pi RPC channel failed");
  assert.deepEqual(fifth.prompts, []);

  first.emit({
    type: "settled",
    result: {
      output: "late cancellation result",
      stderr: "",
      usage: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1, cost: 1, turns: 1 },
      malformedEventCount: 0,
    },
  });
  await flush();
  assert.equal(manager.get("job-1")?.generation.state, "cancelling");
  assert.equal(manager.get("job-1")?.generation.resultState, "none");
  assert.deepEqual(fifth.prompts, []);

  first.exit({ exitCode: 1, expected: false, error: "Child Pi RPC channel failed", stderr: "" });
  await flush();
  assert.equal(manager.get("job-1")?.state, "failed");
  assert.deepEqual(fifth.prompts, ["Task 5"]);
});

test("cancel rolls back running work when the child rejects abort with a safe diagnostic", async () => {
  const runner = new ControlledSessionRunner({ deferOpens: true });
  const manager = new SubagentManager({ runner });

  const enqueued = manager.enqueue(requests(5), profiles, defaults);
  for (let index = 0; index < 4; index += 1) runner.resolveOpen(index);
  await flush();

  const first = runner.sessions.find((session) => session.prompts[0] === "Task 1");
  assert.ok(first);
  let abortCalls = 0;
  first.abort = async () => {
    abortCalls += 1;
    throw new Error("Child rejected abort command");
  };

  await assert.rejects(manager.cancel("job-1"), /Child rejected abort command/);
  assert.equal(abortCalls, 1);
  const snapshot = manager.get("job-1");
  assert.equal(snapshot?.generation.state, "running");
  assert.equal(snapshot?.errorMessage, "Child rejected abort command");
  assert.doesNotMatch(JSON.stringify(snapshot), /PRIVATE_CHILD_REJECTION|\\u001b/u);

  const fifth = runner.resolveOpen(4);
  await flush();
  assert.deepEqual(fifth.prompts, []);
  await enqueued;
});

for (const fatal of [undefined, "abort", "prompt"] as const) {
  test(`prompt rejection while cancelling reconciles the active help reply (${fatal ? `fatal ${fatal}` : "both ordinary"})`, async () => {
    const runner = new ControlledSessionRunner();
    const manager = new SubagentManager({ runner });
    await manager.enqueue(requests(4), profiles, defaults);
    const child = runner.sessions[0]!;
    const prompt = child.prompt.bind(child);
    let rejectPrompt!: (error: Error) => void;
    const pendingPrompt = new Promise<void>((_resolve, reject) => { rejectPrompt = reject; });
    void pendingPrompt.catch(() => {});
    child.prompt = (message) => {
      const accepted = prompt(message);
      return message === "Answer A" ? accepted.then(() => pendingPrompt) : accepted;
    };
    let rejectAbort!: (error: Error) => void;
    child.abort = () => {
      child.abortCalls += 1;
      return new Promise<void>((_resolve, reject) => { rejectAbort = reject; });
    };
    const report = (reportId: string) => child.emit({ type: "report", kind: "help_request", reportId, message: `Question ${reportId}`, timestamp: 101 });
    report("A");
    child.emit({ type: "settled", result: sendResult });
    await manager.send("job-1", "Answer A");
    await manager.enqueue(requests(6).slice(4), profiles, defaults);
    const queuedPrompts = () => runner.sessions.slice(4).map((session) => session.prompts);
    const abortError = fatal === "abort" ? new SessionChannelFailureError("command_timeout") : new Error("Child rejected abort");
    const cancelled = assert.rejects(manager.cancel("job-1"), (error: unknown) => error === abortError);
    const joined = assert.rejects(manager.cancel("job-1"), (error: unknown) => error === abortError);
    report("B");
    rejectPrompt(fatal === "prompt" ? new SessionChannelFailureError("command_timeout") : new Error("Child rejected reply"));
    await flush();
    assert.equal(manager.get("job-1")?.generation.state, "cancelling");
    assert.deepEqual(queuedPrompts(), [[], []]);
    assert.equal(child.abortCalls, 1);

    rejectAbort(abortError);
    await Promise.all([cancelled, joined]);
    if (fatal) {
      assert.equal(manager.get("job-1")?.generation.state, "cancelling");
      assert.equal(manager.get("job-1")?.errorMessage, "Child Pi RPC channel failed");
      child.emit({ type: "settled", result: sendResult });
      assert.deepEqual(queuedPrompts(), [[], []]);
      child.exit({ exitCode: 1, expected: false, stderr: "" });
      await flush();
      assert.deepEqual(queuedPrompts(), [["Task 5"], []]);
      return;
    }

    assert.equal(manager.get("job-1")?.generation.state, "waiting_for_parent");
    assert.equal(manager.get("job-1")?.pendingHelpQuestion, "Question A");
    assert.deepEqual(queuedPrompts(), [["Task 5"], []]);
    assert.deepEqual(manager.readInbox("job-1").map((report) => report.reportId), ["A", "B"]);
    const retry = await manager.send("job-1", "Retry A");
    assert.equal(retry.disposition, "help_reply_queued");
    assert.equal(retry.session.generation.number, 1);
    runner.sessions[1]!.emit({ type: "settled", result: sendResult }); // Job 6 is first in the queue.
    runner.sessions[2]!.emit({ type: "settled", result: sendResult });
    assert.deepEqual(child.prompts, ["Task 1", "Answer A", "Retry A"]);
    report("C");
    child.emit({ type: "settled", result: sendResult });
    assert.equal(manager.get("job-1")?.pendingHelpQuestion, "Question C");
  });
}

test("cancel removes a queued follow-up while preserving the ready current result", async () => {
  const runner = new ControlledSessionRunner();
  const manager = capturingManager({ runner });

  await manager.enqueue(requests(1), profiles, defaults);
  await manager.send("job-1", "Do another review");
  runner.sessions[0]?.emit({
    type: "settled",
    result: {
      output: "first result",
      stderr: "",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
      malformedEventCount: 0,
    },
  });
  await flush();

  assert.equal(manager.get("job-1")?.cancellable, true);
  let replacement: ReturnType<typeof manager.send> | undefined;
  const unsubscribe = manager.subscribe(([job]) => {
    if (!replacement && job && !job.queuedFollowUp) replacement = manager.send("job-1", "Replacement follow-up");
  });
  const cancelled = await manager.cancel("job-1");
  unsubscribe();
  assert.ok(replacement);
  await replacement;

  assert.equal(cancelled.state, "open");
  assert.deepEqual([cancelled.generation.number, cancelled.queuedFollowUp, cancelled.generation.state], [1, false, "completed"]);
  assert.equal(cancelled.cancellable, false);
  assert.equal(cancelled.generation.resultState, "ready");
  assert.equal(manager.get("job-1")?.queuedFollowUp, true);
  assert.deepEqual(runner.sessions[0]?.prompts, ["Task 1"]);
  assert.equal(collectCaptured(manager, "job-1")?.output, "first result");
  assert.deepEqual(runner.sessions[0]?.prompts, ["Task 1", "Replacement follow-up"]);
  assert.equal(runner.sessions[0]?.abortCalls, 0);
  assert.equal(runner.sessions[0]?.closeCalls, 0);
});

test("cancel removes a generation queued in the scheduler without prompting it", async () => {
  const runner = new ControlledSessionRunner({ deferOpens: true });
  const manager = new SubagentManager({ runner });

  const enqueued = manager.enqueue(requests(5), profiles, defaults);
  for (let index = 0; index < 5; index += 1) runner.resolveOpen(index);
  await enqueued;

  assert.equal(manager.get("job-5")?.cancellable, true);
  let replacement: ReturnType<typeof manager.send> | undefined;
  const unsubscribe = manager.subscribe((sessions) => {
    if (!replacement && sessions.find((job) => job.id === "job-5")?.generation.state === "cancelled") {
      replacement = manager.send("job-5", "Replacement work");
    }
  });
  const cancelled = await manager.cancel("job-5");
  unsubscribe();
  assert.ok(replacement);
  await replacement;

  assert.equal(cancelled.state, "open");
  assert.deepEqual([cancelled.generation.number, cancelled.queuedFollowUp, cancelled.generation.state], [1, false, "cancelled"]);
  assert.equal(cancelled.generation.resultState, "none");
  assert.equal(manager.get("job-5")?.generation.number, 2);
  assert.equal(manager.get("job-5")?.generation.state, "queued");
  assert.deepEqual(runner.sessions[4]?.prompts, []);
  assert.equal(runner.sessions[4]?.abortCalls, 0);
  assert.equal(runner.sessions[4]?.closeCalls, 0);
});

test("cancelling the queued generation preserves its follow-up", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });

  await manager.enqueue(requests(5), profiles, defaults);
  const child = runner.sessions[0]!;
  child.emit({ type: "settled", result: sendResult }); // Job 5 takes job 1's slot.
  manager.discard("job-1");
  await manager.send("job-1", "Blocked generation");
  await manager.send("job-1", "Preserved follow-up");
  assert.equal(manager.get("job-1")?.generation.state, "queued");
  assert.equal(manager.get("job-1")?.cancellable, true);

  const cancelled = await manager.cancel("job-1");
  assert.equal(cancelled.generation.number, 2);
  assert.equal(cancelled.generation.state, "cancelled");
  assert.equal(cancelled.queuedFollowUp, true);
  assert.equal(cancelled.cancellable, true);
  assert.equal(manager.get("job-1")?.generation.number, 3);
  assert.equal(manager.get("job-1")?.generation.state, "queued");
  assert.equal(manager.get("job-1")?.cancellable, true);
  assert.deepEqual(child.prompts, ["Task 1"]);

  runner.sessions[1]!.emit({ type: "settled", result: sendResult });
  assert.equal(manager.get("job-1")?.generation.state, "running");
  assert.deepEqual(child.prompts, ["Task 1", "Preserved follow-up"]);
});

test("cancel rejects an open session with no active or queued work", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });

  await manager.enqueue(requests(1), profiles, defaults);
  runner.sessions[0]?.emit({
    type: "settled",
    result: {
      output: "done",
      stderr: "",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
      malformedEventCount: 0,
    },
  });
  await flush();

  assert.equal(manager.get("job-1")?.cancellable, false);
  await assert.rejects(manager.cancel("job-1"), rejectionKind("no_cancellable_work"));
  assert.equal(manager.get("job-1")?.generation.resultState, "ready");
  assert.equal(runner.sessions[0]?.abortCalls, 0);
  assert.equal(runner.sessions[0]?.closeCalls, 0);
});

test("open session opening state reserves capacity until its deferred open settles", async () => {
  const runner = new ControlledSessionRunner({ deferOpens: true });
  const manager = new SubagentManager({ runner });

  const initial = manager.enqueue(requests(8), profiles, defaults);

  assert.deepEqual(manager.list().map((session) => session.state), Array(8).fill("opening"));
  assert.deepEqual(manager.list().map((session) => session.cancellable), Array(8).fill(true));
  await assert.rejects(manager.enqueue(requests(1), profiles, defaults), /eight open sessions/i);
  assert.equal(runner.openCalls.length, 8);

  runner.resolveOpen(0);
  runner.rejectOpen(1, new Error("child could not open"));
  await new Promise<void>((resolve) => setImmediate(resolve));

  const partiallySettled = manager.list();
  assert.equal(partiallySettled[0]?.state, "open");
  assert.equal(partiallySettled[1]?.state, "failed");
  assert.equal(partiallySettled[1]?.generation.state, "failed");
  assert.equal(partiallySettled.filter((session) => session.state === "opening").length, 6);

  const replacement = manager.enqueue(requests(1), profiles, defaults);
  assert.equal(runner.openCalls.length, 9);

  for (let index = 2; index < 9; index += 1) runner.resolveOpen(index);

  const opened = await initial;
  const [replacementSession] = await replacement;
  assert.equal(opened[0]?.state, "open");
  assert.equal(opened[1]?.state, "failed");
  assert.equal(replacementSession?.state, "open");
});

test("open limit accepts eight sessions and rejects a ninth batch before any runner open", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });

  const accepted = await manager.enqueue(requests(8), profiles, defaults);
  await assert.rejects(manager.enqueue(requests(1), profiles, defaults), /eight open sessions/i);

  assert.equal(accepted.length, 8);
  assert.equal(manager.list().length, 8);
  assert.equal(runner.openCalls.length, 8);
});

test("open session failure marks only that session failed and releases its open capacity", async () => {
  const runner = new ControlledSessionRunner();
  runner.failNextOpen(new Error("child could not open"));
  const manager = new SubagentManager({ runner });

  const [failed, open] = await manager.enqueue(requests(2), profiles, defaults);
  const later = await manager.enqueue(requests(7), profiles, defaults);

  assert.equal(failed?.state, "failed");
  assert.equal(failed?.generation.state, "failed");
  assert.equal(failed?.errorMessage, "child could not open");
  assert.equal(open?.state, "open");
  assert.equal(later.length, 7);
  assert.equal(manager.list().filter((session) => session.state === "open").length, 8);
  assert.equal(runner.openCalls.length, 9);
});

test("follow-up starts the next numbered generation only after its result barrier is released", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner, now: () => 100 });

  await manager.enqueue(requests(1), profiles, defaults);
  await manager.send("job-1", "Review the error path next");
  runner.sessions[0]?.emit({
    type: "settled",
    result: {
      output: "first result",
      stderr: "",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
      malformedEventCount: 0,
    },
  });
  await flush();

  assert.equal(manager.get("job-1")?.generation.number, 1);
  assert.equal(manager.get("job-1")?.generation.resultState, "ready");
  assert.deepEqual(runner.sessions[0]?.prompts, ["Task 1"]);

  manager.discard("job-1");
  await flush();

  assert.equal(manager.get("job-1")?.generation.number, 2);
  assert.equal(manager.get("job-1")?.generation.state, "running");
  assert.deepEqual(runner.sessions[0]?.prompts, ["Task 1", "Review the error path next"]);
});

test("eligible follow-ups behind a ready result barrier start in FIFO order", async () => {
  const prompted: string[] = [];
  const runner = new PromptFailingRunner([1, 2], prompted);
  const manager = new SubagentManager({ runner });

  await manager.enqueue(requests(3), profiles, defaults);
  await flush();
  await manager.send("job-1", "Blocked follow-up");
  await manager.send("job-2", "Second follow-up");
  await manager.send("job-3", "Third follow-up");
  runner.sessions[0]?.emit({
    type: "settled",
    result: {
      output: "first result",
      stderr: "",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
      malformedEventCount: 0,
    },
  });
  await flush();

  assert.equal(manager.get("job-1")?.generation.resultState, "ready");
  assert.deepEqual(prompted.slice(-2), ["Second follow-up", "Third follow-up"]);
  assert.deepEqual(runner.sessions[1]?.prompts, ["Task 2", "Second follow-up"]);
  assert.deepEqual(runner.sessions[2]?.prompts, ["Task 3", "Third follow-up"]);
});

test("follow-up after a prompt failure clears the prior error for its next generation", async () => {
  const runner = new PromptFailOnceRunner();
  const manager = new SubagentManager({ runner });

  await manager.enqueue(requests(1), profiles, defaults);
  await flush();
  assert.equal(manager.get("job-1")?.errorMessage, "first generation rejected");

  await manager.send("job-1", "Try again");
  await flush();
  runner.sessions[0]?.emit({
    type: "settled",
    result: {
      output: "second result",
      stderr: "",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
      malformedEventCount: 0,
    },
  });

  assert.equal(manager.get("job-1")?.generation.number, 2);
  assert.equal(manager.get("job-1")?.generation.state, "completed");
  assert.equal(manager.get("job-1")?.errorMessage, undefined);
  assert.deepEqual(runner.sessions[0]?.prompts, ["Task 1", "Try again"]);
});

test("follow-up retains only one queued prompt", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });

  await manager.enqueue(requests(1), profiles, defaults);
  await manager.send("job-1", "First follow-up");

  await assert.rejects(
    manager.send("job-1", "Second follow-up"),
    /queued follow-up/i,
  );
  assert.deepEqual(runner.sessions[0]?.prompts, ["Task 1"]);
});

test("follow-up waits for scheduler capacity behind earlier queued work", async () => {
  const runner = new ControlledSessionRunner({ deferOpens: true });
  const manager = new SubagentManager({ runner });

  const enqueued = manager.enqueue(requests(5), profiles, defaults);
  for (let index = 0; index < 5; index += 1) runner.resolveOpen(index);
  await enqueued;
  await manager.send("job-1", "Follow up after the first result");
  runner.sessions[0]?.emit({
    type: "settled",
    result: {
      output: "done",
      stderr: "",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
      malformedEventCount: 0,
    },
  });
  await flush();

  manager.discard("job-1");
  await flush();

  assert.deepEqual(runner.sessions[4]?.prompts, ["Task 5"]);
  assert.equal(manager.get("job-1")?.generation.state, "queued");
  assert.deepEqual(runner.sessions[0]?.prompts, ["Task 1"]);

  runner.sessions[1]?.emit({
    type: "settled",
    result: {
      output: "done",
      stderr: "",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
      malformedEventCount: 0,
    },
  });
  await flush();

  assert.equal(manager.get("job-1")?.generation.state, "running");
  assert.deepEqual(runner.sessions[0]?.prompts, ["Task 1", "Follow up after the first result"]);
});

test("redirect steers running work without changing its generation or instruction", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner, now: () => 100 });

  await manager.enqueue(requests(1), profiles, defaults);
  await manager.send("job-1", "Prioritize the failing test", "redirect");

  const session = manager.get("job-1");
  assert.equal(session?.generation.number, 1);
  assert.equal(session?.generation.state, "running");
  assert.equal(session?.request.task, "Task 1");
  assert.deepEqual(runner.sessions[0]?.steers, ["Prioritize the failing test"]);
});

test("redirect rejects queued and completed work with follow_up guidance", async () => {
  const runner = new ControlledSessionRunner({ deferOpens: true });
  const manager = new SubagentManager({ runner });

  const enqueued = manager.enqueue(requests(5), profiles, defaults);
  for (let index = 0; index < 5; index += 1) runner.resolveOpen(index);
  await enqueued;

  await assert.rejects(manager.send("job-5", "Change course", "redirect"), rejectionKind("redirect_not_running"));
  runner.sessions[0]?.emit({
    type: "settled",
    result: {
      output: "done",
      stderr: "",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
      malformedEventCount: 0,
    },
  });
  await flush();

  await assert.rejects(manager.send("job-1", "Change course", "redirect"), rejectionKind("redirect_not_running"));
  assert.deepEqual(runner.sessions[0]?.steers, []);
  assert.deepEqual(runner.sessions[4]?.steers, []);
});

test("rejected redirect leaves running work unchanged", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner, now: () => 100 });

  await manager.enqueue(requests(1), profiles, defaults);
  const running = runner.sessions[0];
  assert.ok(running);
  running.steer = async () => {
    throw new Error("child rejected steer");
  };

  await assert.rejects(manager.send("job-1", "Change course", "redirect"), /child rejected steer/);
  assert.deepEqual(manager.get("job-1")?.generation, {
    number: 1,
    state: "running",
    resultState: "none",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
    activity: [],
    createdAt: 100,
    startedAt: 100,
  });
  assert.equal(manager.get("job-1")?.request.task, "Task 1");
});

test("sequential closes retain only the newest bounded tombstones without reusing IDs or capacity", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  const total = SESSION_TOMBSTONE_MAX_ITEMS + 3;

  for (let index = 1; index <= total; index += 1) {
    const [opened] = await manager.enqueue(requests(1), profiles, defaults);
    assert.equal(opened?.id, `job-${index}`);
    const closed = await manager.close(opened!.id);
    assert.equal(closed.id, `job-${index}`);
    assert.equal(closed.state, "closed");
  }

  assert.equal(manager.list().length, SESSION_TOMBSTONE_MAX_ITEMS);
  assert.equal(manager.get("job-3"), undefined);
  assert.equal(manager.get("job-4")?.state, "closed");
  assert.equal(manager.get(`job-${total}`)?.state, "closed");
  await assert.rejects(manager.close("job-1"), rejectionKind("unknown_session"));

  const retained = await manager.close(`job-${total}`);
  assert.equal(retained.id, `job-${total}`);
  assert.equal(runner.sessions.at(-1)?.closeCalls, 1);

  const replacements = await manager.enqueue(requests(8), profiles, defaults);
  assert.deepEqual(
    replacements.map((session) => session.id),
    Array.from({ length: 8 }, (_, index) => `job-${total + index + 1}`),
  );
  assert.equal(manager.list().length, SESSION_TOMBSTONE_MAX_ITEMS + 8);
  await manager.closeAll();

  assert.equal(manager.list().length, SESSION_TOMBSTONE_MAX_ITEMS);
  assert.equal(manager.hasOpenChildren(), false);
  assert.ok(runner.sessions.every((session) => session.closeCalls === 1));
});

test("dead failures retain bounded reports and partial results only for the newest tombstones", async () => {
  const runner = new ControlledSessionRunner();
  const manager = capturingManager({ runner });
  const total = SESSION_TOMBSTONE_MAX_ITEMS + 2;

  for (let index = 1; index <= total; index += 1) {
    const [opened] = await manager.enqueue(
      [{ task: `Failure ${index}`, agent: profile.name, writeAccess: false }],
      profiles,
      defaults,
    );
    const child = runner.sessions[index - 1];
    assert.ok(opened && child);
    child.emit({
      type: "report",
      reportId: `report-${index}`,
      kind: "progress",
      message: `partial report ${index}`,
      timestamp: index,
    });
    child.emit({ type: "output", text: `partial result ${index}` });
    child.exit({ exitCode: 1, expected: false, error: `failure ${index}`, stderr: `stderr ${index}` });
    await flush();
  }

  assert.equal(manager.list().length, SESSION_TOMBSTONE_MAX_ITEMS);
  assert.equal(manager.get("job-2"), undefined);
  assert.equal(manager.get("job-3")?.reports[0]?.message, "partial report 3");
  const newest = manager.get(`job-${total}`);
  assert.equal(newest?.state, "failed");
  assert.equal(newest?.generation.resultState, "ready");
  assert.equal(newest?.reports[0]?.message, `partial report ${total}`);
  assert.equal(collectCaptured(manager, `job-${total}`)?.output, `partial result ${total}`);
  assert.equal(manager.list().length, SESSION_TOMBSTONE_MAX_ITEMS);
  assert.equal(manager.hasOpenChildren(), false);
  assert.ok(runner.sessions.every((session) => session.closeCalls === 0));
});

test("an old close returns its snapshot before eviction at the tombstone boundary", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  const [oldest] = await manager.enqueue(requests(1), profiles, defaults);
  assert.ok(oldest);

  for (let index = 0; index < SESSION_TOMBSTONE_MAX_ITEMS; index += 1) {
    const [opened] = await manager.enqueue(requests(1), profiles, defaults);
    await manager.close(opened!.id);
  }

  const closed = await manager.close(oldest.id);

  assert.equal(closed.id, oldest.id);
  assert.equal(closed.state, "closed");
  assert.equal(manager.get(oldest.id), undefined);
  assert.equal(manager.list().length, SESSION_TOMBSTONE_MAX_ITEMS);
  assert.equal(runner.sessions[0]?.closeCalls, 1);
});

test("wait protects an eviction-boundary ID through throwing and reentrant terminal subscribers", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  const [oldest] = await manager.enqueue(requests(1), profiles, defaults);
  assert.ok(oldest);

  for (let index = 0; index < SESSION_TOMBSTONE_MAX_ITEMS; index += 1) {
    const [opened] = await manager.enqueue(requests(1), profiles, defaults);
    await manager.close(opened!.id);
  }

  const observed: string[] = [];
  let reentered = false;
  manager.subscribe((sessions) => {
    if (sessions.find((session) => session.id === oldest.id)?.state === "failed") {
      throw new Error("terminal subscriber failed");
    }
  });
  manager.subscribe((sessions) => {
    if (reentered || sessions.find((session) => session.id === oldest.id)?.state !== "failed") return;
    reentered = true;
    void manager.close("job-2");
  });
  manager.subscribe((sessions) => {
    const target = sessions.find((session) => session.id === oldest.id);
    if (target?.state === "failed") observed.push("failed");
    else if (!target && observed.at(-1) === "failed") observed.push("removed");
  });

  const waiting = manager.waitFor({ ids: [oldest.id], until: "all", timeoutMs: 1_000 });
  runner.sessions[0]?.exit({ exitCode: 1, expected: false, error: "oldest failed", stderr: "" });
  const result = await waiting;

  assert.equal(result.outcome, "completed");
  assert.deepEqual(result.jobs, [{
    id: oldest.id,
    generation: 1,
    state: "failed",
    resultReady: true,
    queuedFollowUp: false,
    blockedByResult: false,
  }]);
  assert.deepEqual(observed, ["failed", "removed"]);
  assert.equal(manager.get(oldest.id), undefined);
  assert.equal(manager.list().length, SESSION_TOMBSTONE_MAX_ITEMS);
  assert.equal(manager.hasOpenChildren(), false);
});

test("a wait-protected terminal tombstone does not let later closed records exceed the global bound", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  const [oldest, blocker] = await manager.enqueue(requests(2), profiles, defaults);
  assert.ok(oldest && blocker);

  for (let index = 0; index < SESSION_TOMBSTONE_MAX_ITEMS; index += 1) {
    const [opened] = await manager.enqueue(requests(1), profiles, defaults);
    await manager.close(opened!.id);
  }

  let resolved = false;
  const waiting = manager.waitFor({ ids: [oldest.id, blocker.id], until: "all", timeoutMs: 1_000 });
  void waiting.then(() => { resolved = true; });
  runner.sessions[0]?.exit({ exitCode: 1, expected: false, error: "oldest failed", stderr: "" });
  await flush();
  assert.equal(resolved, false);
  assert.equal(manager.get(oldest.id)?.state, "failed");

  for (let index = 0; index < 10; index += 1) {
    const [opened] = await manager.enqueue(requests(1), profiles, defaults);
    await manager.close(opened!.id);
    assert.ok(manager.list().length <= SESSION_TOMBSTONE_MAX_ITEMS + 1);
  }

  runner.sessions[1]?.exit({ exitCode: 1, expected: false, error: "blocker failed", stderr: "" });
  const result = await waiting;

  assert.deepEqual(result.jobs.map((job) => [job.id, job.state]), [
    [oldest.id, "failed"],
    [blocker.id, "failed"],
  ]);
  assert.equal(manager.list().length, SESSION_TOMBSTONE_MAX_ITEMS);
  assert.equal(manager.hasOpenChildren(), false);
});

test("explicit close of an open session with a failed generation closes the session", async () => {
  const runner = new PromptFailingRunner([0]);
  const manager = new SubagentManager({ runner });

  await manager.enqueue(requests(1), profiles, defaults);
  await flush();
  assert.equal(manager.get("job-1")?.state, "open");
  assert.equal(manager.get("job-1")?.generation.state, "failed");

  const closed = await manager.close("job-1");

  assert.equal(closed.state, "closed");
  assert.equal(closed.generation.state, "failed");
  assert.equal(runner.sessions[0]?.abortCalls, 0);
  assert.equal(runner.sessions[0]?.closeCalls, 1);
});

test("explicit close clears a ready generation private capture", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });

  await manager.enqueue(requests(1), profiles, defaults);
  runner.sessions[0]?.emit({ type: "output", text: "PRIVATE_CLOSED_OUTPUT" });
  runner.sessions[0]?.emit({
    type: "settled",
    result: {
      output: "PRIVATE_CLOSED_OUTPUT",
      stderr: "PRIVATE_CLOSED_STDERR",
      errorMessage: "PRIVATE_CLOSED_ERROR",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
      malformedEventCount: 0,
    },
  });
  await flush();

  assert.equal(retainedCapture(manager, "job-1")?.output, "PRIVATE_CLOSED_OUTPUT");
  const closing = manager.close("job-1");
  assert.equal(retainedCapture(manager, "job-1"), undefined);
  const closed = await closing;
  assert.equal(closed.state, "closed");
  assert.equal(closed.generation.resultState, "discarded");
  assert.equal(retainedCapture(manager, "job-1"), undefined);
  assert.throws(() => manager.collect("job-1"), rejectionKind("no_ready_result"));
  assert.doesNotMatch(JSON.stringify(closed), /PRIVATE_CLOSED_(?:OUTPUT|STDERR|ERROR)/u);
});

test("explicit close of an idle session releases its ready result and open slot", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });

  await manager.enqueue(requests(1), profiles, defaults);
  runner.sessions[0]?.emit({
    type: "settled",
    result: {
      output: "ready result",
      stderr: "",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
      malformedEventCount: 0,
    },
  });
  await flush();

  const closed = await manager.close("job-1");

  assert.equal(closed.state, "closed");
  assert.deepEqual([closed.generation.number, closed.queuedFollowUp, closed.generation.state], [1, false, "completed"]);
  assert.equal(closed.generation.resultState, "discarded");
  assert.deepEqual(await manager.close("job-1"), closed);
  assert.equal("resultPreview" in closed.generation, false);
  assert.throws(() => manager.collect("job-1"), rejectionKind("no_ready_result"));
  assert.equal(runner.sessions[0]?.abortCalls, 0);
  assert.equal(runner.sessions[0]?.closeCalls, 1);
  await manager.enqueue(requests(8), profiles, defaults);
});

test("explicit close of active work aborts once and closes without waiting for settlement", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });

  await manager.enqueue(requests(1), profiles, defaults);
  const closed = await manager.close("job-1");

  assert.equal(closed.state, "closed");
  assert.equal(closed.generation.state, "cancelled");
  assert.equal(closed.generation.resultState, "none");
  assert.equal(runner.sessions[0]?.abortCalls, 1);
  assert.equal(runner.sessions[0]?.closeCalls, 1);
});

for (const closeFails of [false, true]) {
  test(`cancel captures pending abort settlement when close ${closeFails ? "fails" : "succeeds"}`, async () => {
    const closeError = new Error("close rejected");
    const runner = new ControlledSessionRunner({ closeRejects: closeFails ? closeError : undefined });
    const manager = new SubagentManager({ runner, now: () => 100 });
    await manager.enqueue(requests(1), profiles, defaults);
    const child = runner.sessions[0]!;
    let acknowledge!: () => void;
    child.abort = () => {
      child.abortCalls += 1;
      return new Promise<void>((resolve) => { acknowledge = resolve; });
    };

    const cancellation = manager.cancel("job-1");
    const closing = manager.close("job-1");
    if (closeFails) {
      await assert.rejects(closing, (error: unknown) => error === closeError);
      assert.equal(manager.get("job-1")?.state, "failed");
      child.exit({ exitCode: 0, expected: true, stderr: "" });
      await child.closed;
    } else {
      assert.equal((await closing).generation.state, "cancelled");
    }
    assert.equal(manager.get("job-1")?.state, "closed");
    acknowledge();
    const cancelled = await cancellation;
    assert.equal(cancelled.state, closeFails ? "failed" : "closed");
    assert.deepEqual([cancelled.generation.number, cancelled.queuedFollowUp, cancelled.generation.state, cancelled.generation.resultState], [1, false, "cancelled", "none"]);
    assert.equal(cancelled.generation.finishedAt, 100);
    assert.equal(child.abortCalls, 1);
  });
}

test("closing state rejects sends and closes a child obtained by a deferred open without prompting", async () => {
  const runner = new ControlledSessionRunner({ deferOpens: true });
  const manager = new SubagentManager({ runner });

  const enqueued = manager.enqueue(requests(1), profiles, defaults);
  const closing = manager.close("job-1");

  assert.equal(manager.get("job-1")?.state, "closing");
  await assert.rejects(manager.send("job-1", "Continue"), rejectionKind("session_state"));
  const child = runner.resolveOpen(0);
  const [[created], closed] = await Promise.all([enqueued, closing]);

  assert.equal(created?.state, "closed");
  assert.equal(closed.state, "closed");
  assert.deepEqual(child.prompts, []);
  assert.equal(child.closeCalls, 1);
});

test("repeated explicit close calls share one close operation", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });

  await manager.enqueue(requests(1), profiles, defaults);
  const first = manager.close("job-1");
  const second = manager.close("job-1");

  assert.equal(first, second);
  await first;
  assert.equal(runner.sessions[0]?.abortCalls, 1);
  assert.equal(runner.sessions[0]?.closeCalls, 1);
});

test("explicit close rejects when child close throws synchronously instead of leaving its promise pending", async () => {
  const runner = new ControlledSessionRunner({ closeThrows: new Error("child close threw") });
  const manager = new SubagentManager({ runner });

  await manager.enqueue(requests(1), profiles, defaults);

  await assert.rejects(manager.close("job-1"), /child close threw/);

  assert.equal(manager.get("job-1")?.state, "failed");
  assert.equal(manager.get("job-1")?.errorMessage, "child close threw");
  assert.equal(runner.sessions[0]?.closeCalls, 1);
});

for (const expected of [true, false]) {
  test(`failed active close retains its slot until a later ${expected ? "closed event" : "unexpected exit"}`, async () => {
    const runner = new ControlledSessionRunner({ closeRejects: new Error("child close rejected") });
    const manager = new SubagentManager({ runner });

    await manager.enqueue(requests(6), profiles, defaults);
    await assert.rejects(manager.close("job-1"), /child close rejected/);

    assert.equal(manager.get("job-1")?.state, "failed");
    assert.deepEqual(runner.sessions[4]?.prompts, []);
    assert.deepEqual(runner.sessions[5]?.prompts, []);

    runner.sessions[0]?.exit({
      exitCode: expected ? 0 : 1,
      expected,
      ...(expected ? {} : { error: "child exited after close failure" }),
      stderr: "",
    });
    await flush();

    assert.deepEqual(runner.sessions[4]?.prompts, ["Task 5"]);
    assert.deepEqual(runner.sessions[5]?.prompts, []);
  });
}

test("failed close after work is inactive does not reserve a phantom active slot", async () => {
  const runner = new ControlledSessionRunner({ closeRejects: new Error("child close rejected") });
  const manager = new SubagentManager({ runner });
  const settled = {
    output: "done",
    stderr: "",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
    malformedEventCount: 0,
  };

  await manager.enqueue(requests(6), profiles, defaults);
  runner.sessions[0]?.emit({ type: "settled", result: settled });
  await flush();
  assert.deepEqual(runner.sessions[4]?.prompts, ["Task 5"]);

  await assert.rejects(manager.close("job-1"), /child close rejected/);
  runner.sessions[1]?.emit({ type: "settled", result: settled });
  await flush();

  assert.equal(manager.get("job-1")?.state, "failed");
  assert.deepEqual(runner.sessions[5]?.prompts, ["Task 6"]);
});

test("hasOpenChildren treats opening and close-rejected children as potentially live until exit", async () => {
  const runner = new ControlledSessionRunner({ deferOpens: true, closeRejects: new Error("child close rejected") });
  const manager = new SubagentManager({ runner });

  assert.equal(manager.hasOpenChildren(), false);
  const opening = manager.enqueue(requests(1), profiles, defaults);
  assert.equal(manager.hasOpenChildren(), true);

  const closing = manager.closeAll();
  assert.equal(manager.hasOpenChildren(), true);
  const child = runner.resolveOpen(0);
  await Promise.all([opening, closing]);

  assert.equal(manager.get("job-1")?.state, "failed");
  assert.equal(manager.hasOpenChildren(), true);

  child.exit({ exitCode: 0, expected: true, stderr: "" });
  await flush();
  assert.equal(manager.hasOpenChildren(), false);
});

test("tracked readiness failure reserves open capacity until its resistant child closes", async () => {
  class ReadinessChild extends EventEmitter {
    readonly stdin = Object.assign(new EventEmitter(), {
      write: (_data: string, _callback?: (error?: Error | null) => void) => true,
    });
    readonly stdout = new EventEmitter();
    readonly stderr = new EventEmitter();
    readonly signals: NodeJS.Signals[] = [];

    kill(signal: NodeJS.Signals): boolean {
      this.signals.push(signal);
      return true;
    }
  }

  const child = new ReadinessChild();
  const timers: Array<{ callback: () => void; cleared: boolean }> = [];
  const realRunner = new PiRpcSessionRunner({
    spawnProcess: () => child,
    setTimer(callback) {
      const timer = { callback, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimer(timer) {
      (timer as { cleared: boolean }).cleared = true;
    },
  });
  const controlledRunner = new ControlledSessionRunner();
  let useRealRunner = true;
  const runner: SessionRunner = {
    open(options) {
      if (!useRealRunner) return controlledRunner.open(options);
      useRealRunner = false;
      return realRunner.open(options);
    },
  };
  const manager = new SubagentManager({ runner });
  let notifications = 0;
  manager.subscribe(() => { notifications += 1; });

  const opening = manager.enqueue(requests(1), profiles, defaults);
  const readinessTimer = timers[0];
  assert.ok(readinessTimer);
  readinessTimer.callback();
  const [failed] = await opening;

  assert.equal(failed?.state, "failed");
  assert.equal(manager.hasOpenChildren(), true);
  assert.deepEqual(child.signals, ["SIGTERM"]);
  await assert.rejects(manager.enqueue(requests(8), profiles, defaults), /eight open sessions/i);
  assert.equal(manager.list().length, 1);
  assert.equal(controlledRunner.openCalls.length, 0);

  const admitted = await manager.enqueue(requests(7), profiles, defaults);
  assert.equal(admitted.length, 7);
  await assert.rejects(manager.enqueue(requests(1), profiles, defaults), /eight open sessions/i);
  assert.equal(manager.list().length, 8);
  assert.equal(controlledRunner.openCalls.length, 7);

  const notificationsBeforeExit = notifications;
  const killTimer = timers.find((timer) => !timer.cleared);
  assert.ok(killTimer);
  killTimer.callback();
  assert.deepEqual(child.signals, ["SIGTERM", "SIGKILL"]);
  assert.doesNotThrow(() => child.emit("error", new Error("late transport error")));
  assert.equal(manager.hasOpenChildren(), true);

  child.emit("close", 0, null);
  await flush();
  assert.ok(notifications > notificationsBeforeExit);

  const [replacement] = await manager.enqueue(requests(1), profiles, defaults);
  assert.equal(replacement?.state, "open");
  assert.equal(controlledRunner.openCalls.length, 8);
});

test("hasOpenChildren clears on open failure and successful close", async () => {
  const failedRunner = new ControlledSessionRunner();
  failedRunner.failNextOpen(new Error("open failed"));
  const failedManager = new SubagentManager({ runner: failedRunner });

  await failedManager.enqueue(requests(1), profiles, defaults);
  assert.equal(failedManager.hasOpenChildren(), false);

  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  await manager.enqueue(requests(1), profiles, defaults);
  assert.equal(manager.hasOpenChildren(), true);

  await manager.closeAll();
  assert.equal(manager.hasOpenChildren(), false);
});

test("repeated shutdown calls share one mixed-state close without starting queued work", async () => {
  const runner = new ControlledSessionRunner({ deferOpens: true });
  const manager = new SubagentManager({ runner });
  const opening = manager.enqueue(requests(8), profiles, defaults);
  const children = Array.from({ length: 5 }, (_, index) => runner.resolveOpen(index));
  let rejectPrompt!: (error: Error) => void;
  children[3]!.prompt = () => new Promise<void>((_, reject) => { rejectPrompt = reject; });
  await flush();

  // Hold dispatch while setting up mixed work states, including an opened, queued child.
  const internals = manager as unknown as { pumping: boolean };
  internals.pumping = true;
  children[1]!.emit({ type: "report", reportId: "help", kind: "help_request", message: "Question?", timestamp: 1 });
  children[1]!.emit({ type: "settled", result: sendResult });
  children[2]!.emit({ type: "settled", result: sendResult });
  rejectPrompt(new Error("fresh prompt rejected"));
  await flush();
  internals.pumping = false;
  assert.deepEqual(manager.list().slice(0, 5).map(({ generation }) => generation.state), [
    "running", "waiting_for_parent", "completed", "failed", "queued",
  ]);

  const first = manager.shutdown();
  const second = manager.shutdown();
  assert.equal(first, second);

  const deferredChildren = [runner.resolveOpen(5), runner.resolveOpen(6), runner.resolveOpen(7)];
  const [[created]] = await Promise.all([opening, first]);

  assert.equal(created?.state, "closed");
  assert.deepEqual(manager.list().map((session) => session.state), Array(8).fill("closed"));
  assert.deepEqual([...children, ...deferredChildren].map((child) => child.closeCalls), Array(8).fill(1));
  assert.equal(children[0]?.abortCalls, 1);
  assert.deepEqual(children[4]?.prompts, []);
  assert.deepEqual(deferredChildren.map((child) => child.prompts), [[], [], []]);

  const replacement = manager.enqueue(requests(8), profiles, defaults);
  for (let index = 8; index < 16; index += 1) runner.resolveOpen(index);
  await replacement;
});

test("closeAll publishes its shared shutdown before close notifications can reenter", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  await manager.enqueue(requests(1), profiles, defaults);
  const child = runner.sessions[0];
  assert.ok(child);

  let releaseClose!: () => void;
  child.close = () => {
    child.closeCalls += 1;
    return new Promise<void>((resolve) => {
      releaseClose = () => {
        child.exit({ exitCode: 0, expected: true, stderr: "" });
        resolve();
      };
    });
  };

  let reentrant: Promise<void> | undefined;
  const unsubscribe = manager.subscribe((sessions) => {
    if (!reentrant && sessions[0]?.state === "closing") reentrant = manager.closeAll();
  });
  const closing = manager.closeAll();
  unsubscribe();

  assert.equal(reentrant, closing);
  const shutdown = manager.shutdown();
  assert.notEqual(shutdown, closing);
  assert.equal(manager.shutdown(), shutdown);
  await assert.rejects(manager.enqueue(requests(1), profiles, defaults), /shutting down/i);
  assert.equal(manager.list().length, 1);
  assert.equal(runner.openCalls.length, 1);

  releaseClose();
  await Promise.all([closing, shutdown]);

  const [replacement] = await manager.enqueue(requests(1), profiles, defaults);
  assert.equal(replacement?.id, "job-2");
  assert.equal(replacement?.state, "open");
  assert.equal(manager.list().length, 2);
  assert.equal(runner.openCalls.length, 2);
});

test("closeAll rejects enqueues until its shared shutdown settles without leaking sessions or IDs", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  await manager.enqueue(requests(1), profiles, defaults);
  const child = runner.sessions[0];
  assert.ok(child);

  let releaseClose!: () => void;
  child.close = () => {
    child.closeCalls += 1;
    return new Promise<void>((resolve) => {
      releaseClose = () => {
        child.exit({ exitCode: 0, expected: true, stderr: "" });
        resolve();
      };
    });
  };

  const closing = manager.closeAll();
  const shutdown = manager.shutdown();
  assert.notEqual(shutdown, closing);
  assert.equal(manager.shutdown(), shutdown);

  await assert.rejects(manager.enqueue(requests(2), profiles, defaults), /shutting down/i);
  assert.equal(manager.list().length, 1);
  assert.equal(runner.openCalls.length, 1);

  releaseClose();
  await Promise.all([closing, shutdown]);

  const [replacement] = await manager.enqueue(requests(1), profiles, defaults);
  assert.equal(replacement?.id, "job-2");
  assert.equal(replacement?.state, "open");
  assert.equal(manager.list().length, 2);
  assert.equal(runner.openCalls.length, 2);
});

test("closeAll and shutdown resolve without sessions", async () => {
  const manager = new SubagentManager({ runner: new ControlledSessionRunner() });

  const closeAll = manager.closeAll();
  const shutdown = manager.shutdown();
  assert.notEqual(closeAll, shutdown);
  assert.equal(manager.shutdown(), shutdown);
  await Promise.all([closeAll, shutdown]);
});

test("shutdown waits after a rejected close until the child reports its late exit", async () => {
  const clock = new WaitClock();
  const runner = new ControlledSessionRunner({ closeRejects: new Error("child close rejected") });
  const manager = new SubagentManager({
    runner,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  await manager.enqueue(requests(1), profiles, defaults);
  const child = runner.sessions[0];
  assert.ok(child);

  let settled = false;
  const first = manager.shutdown();
  const second = manager.shutdown();
  void first.then(() => { settled = true; });
  await flush();

  assert.equal(first, second);
  assert.equal(settled, false);
  assert.equal(manager.get("job-1")?.state, "failed");
  assert.equal(manager.hasOpenChildren(), true);
  assert.equal((manager as unknown as { subscribers: Set<unknown> }).subscribers.size, 1);
  assert.equal(clock.timers.size, 0);

  child.exit({ exitCode: 0, expected: true, stderr: "" });
  await first;

  assert.equal(settled, true);
  assert.equal(manager.hasOpenChildren(), false);
  assert.equal((manager as unknown as { subscribers: Set<unknown> }).subscribers.size, 0);
  assert.equal(clock.timers.size, 0);
});

test("shutdown waits for a tracked failed open and resolves when process exit is confirmed", async () => {
  let confirmExit!: () => void;
  const processExit = new Promise<void>((resolve) => { confirmExit = resolve; });
  const runner: SessionRunner = {
    open: async () => { throw new TrackedSessionOpenError("readiness failed", processExit); },
  };
  const manager = new SubagentManager({ runner });
  await manager.enqueue(requests(1), profiles, defaults);

  let settled = false;
  const shutdown = manager.shutdown().then(() => { settled = true; });
  await flush();

  assert.equal(settled, false);
  assert.equal(manager.hasOpenChildren(), true);

  confirmExit();
  await shutdown;

  assert.equal(settled, true);
  assert.equal(manager.hasOpenChildren(), false);
  assert.equal((manager as unknown as { subscribers: Set<unknown> }).subscribers.size, 0);
});

test("shutdown resolves for a confirmed-dead open failure", async () => {
  const runner = new ControlledSessionRunner();
  runner.failNextOpen(new Error("open failed"));
  const manager = new SubagentManager({ runner });
  await manager.enqueue(requests(1), profiles, defaults);

  await manager.shutdown();

  assert.equal(manager.hasOpenChildren(), false);
  assert.equal(manager.get("job-1")?.state, "failed");
});

test("closeAll settles failed closes, closes the remaining children, and resets for later sessions", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  await manager.enqueue(requests(2), profiles, defaults);
  const rejected = runner.sessions[0];
  assert.ok(rejected);
  rejected.close = async () => {
    rejected.closeCalls += 1;
    throw new Error("child close rejected");
  };

  await manager.closeAll();

  assert.equal(manager.get("job-1")?.state, "failed");
  assert.equal(manager.get("job-1")?.errorMessage, "child close rejected");
  assert.equal(manager.get("job-2")?.state, "closed");
  assert.equal(rejected.closeCalls, 1);
  assert.equal(runner.sessions[1]?.closeCalls, 1);

  const [replacement] = await manager.enqueue(requests(1), profiles, defaults);
  await manager.closeAll();

  assert.equal(manager.get(replacement!.id)?.state, "closed");
  assert.equal(runner.sessions[2]?.closeCalls, 1);
});

test("explicit close becomes idempotent after a rejected close later exits", async () => {
  const runner = new ControlledSessionRunner({ closeRejects: new Error("child close rejected") });
  const manager = new SubagentManager({ runner });

  await manager.enqueue(requests(6), profiles, defaults);
  const child = runner.sessions[0];
  assert.ok(child);

  await assert.rejects(manager.close("job-1"), /child close rejected/);
  child.exit({ exitCode: 0, expected: true, stderr: "" });
  await flush();

  assert.equal(manager.get("job-1")?.state, "closed");
  assert.deepEqual(runner.sessions[4]?.prompts, ["Task 5"]);

  const closed = await manager.close("job-1");

  assert.equal(closed.state, "closed");
  assert.equal(child.closeCalls, 1);
  assert.deepEqual(runner.sessions[5]?.prompts, []);
});

test("explicit close removes queued follow-up and ready work without prompting", async () => {
  const runner = new ControlledSessionRunner({ deferOpens: true });
  const manager = new SubagentManager({ runner });

  const enqueued = manager.enqueue(requests(5), profiles, defaults);
  for (let index = 0; index < 5; index += 1) runner.resolveOpen(index);
  await enqueued;
  await manager.send("job-5", "Do not run this follow-up");

  await manager.close("job-5");
  runner.sessions[0]?.emit({
    type: "settled",
    result: {
      output: "done",
      stderr: "",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
      malformedEventCount: 0,
    },
  });
  await flush();

  assert.equal(manager.get("job-5")?.state, "closed");
  assert.deepEqual(runner.sessions[4]?.prompts, []);
  assert.equal(runner.sessions[4]?.abortCalls, 0);
  assert.equal(runner.sessions[4]?.closeCalls, 1);
});

test("send rejects closing, closed, and failed sessions", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  await manager.enqueue(requests(1), profiles, defaults);

  const internals = manager as unknown as { sessions: Map<string, { session: SubagentSession }> };
  const entry = internals.sessions.get("job-1");
  assert.ok(entry);
  for (const state of ["closing", "closed", "failed"] as const) {
    entry.session.state = state;
    await assert.rejects(manager.send("job-1", "Continue"), (error: unknown) => error instanceof ManagerCommandRejection && error.reason.kind === "session_state" && error.reason.state === state);
  }
});

test("child failure while opening bounds its error and releases open capacity", async () => {
  const runner = new ControlledSessionRunner({ deferOpens: true });
  const manager = new SubagentManager({ runner, now: () => 100 });
  const opening = manager.enqueue(requests(1), profiles, defaults);
  const error = new Error("x".repeat(CAPTURED_TEXT_MAX_BYTES + 10));

  runner.rejectOpen(0, error);
  const [failed] = await opening;
  const replacements = manager.enqueue(requests(8), profiles, defaults);
  for (let index = 1; index <= 8; index += 1) runner.resolveOpen(index);
  await replacements;

  assert.equal(failed?.state, "failed");
  assert.equal(failed?.generation.state, "failed");
  assert.equal(Buffer.byteLength(failed?.errorMessage ?? "", "utf8"), CAPTURED_TEXT_MAX_BYTES);
  assert.equal(runner.openCalls.length, 9);
});

test("unexpected close during running work retains bounded partial output and releases capacity", async () => {
  const runner = new ControlledSessionRunner();
  const manager = capturingManager({ runner, now: () => 100 });
  const error = "e".repeat(CAPTURED_TEXT_MAX_BYTES + 10);
  const stderr = "s".repeat(CAPTURED_TEXT_MAX_BYTES + 10);

  await manager.enqueue(requests(6), profiles, defaults);
  await manager.send("job-1", "Do not run this follow-up");
  const first = runner.sessions[0];
  assert.ok(first);
  first.emit({ type: "progress", text: "private reasoning", timestamp: 100 });
  first.emit({ type: "output", text: "partial output", truncation: { originalBytes: 100, keptBytes: 14 } });
  first.emit({
    type: "telemetry",
    usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, cost: 5, turns: 6 },
    model: "openai/test",
  });
  first.exit({ exitCode: 1, expected: false, error, stderr });
  await flush();

  const failed = manager.get("job-1");
  assert.equal(failed?.state, "failed");
  assert.equal(failed?.generation.state, "failed");
  assert.equal(failed?.generation.resultState, "ready");
  assert.equal(failed?.errorMessage, truncateUtf8(error, CAPTURED_TEXT_MAX_BYTES).text);
  assert.deepEqual(runner.sessions[4]?.prompts, ["Task 5"]);
  assert.equal(runner.sessions[0]?.prompts.includes("Do not run this follow-up"), false);
  assert.equal(JSON.stringify(failed).includes("private reasoning"), false);

  const collected = collectCaptured(manager, "job-1");
  assert.equal(collected?.output, "partial output");
  assert.deepEqual(collected?.usage, { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, cost: 5, turns: 6 });
  assert.equal(collected?.model, "openai/test");
  assert.deepEqual(collected?.outputTruncation, { originalBytes: 100, keptBytes: 14 });
  assert.equal(Buffer.byteLength(collected?.stderr ?? "", "utf8"), CAPTURED_TEXT_MAX_BYTES);
  assert.equal(Buffer.byteLength(collected?.errorMessage ?? "", "utf8"), CAPTURED_TEXT_MAX_BYTES);
});

test("child loss after a capacity-blocked follow-up excludes the prior generation partial result", async () => {
  const runner = new ControlledSessionRunner({ deferOpens: true });
  const manager = capturingManager({ runner, now: () => 100 });
  const enqueued = manager.enqueue(requests(5), profiles, defaults);
  for (let index = 0; index < 5; index += 1) runner.resolveOpen(index);
  await enqueued;

  const first = runner.sessions[0];
  assert.ok(first);
  first.emit({ type: "output", text: "old generation partial output" });
  first.emit({
    type: "telemetry",
    usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, cost: 5, turns: 6 },
    model: "openai/old-model",
  });
  await manager.send("job-1", "Capacity-blocked follow-up");
  first.emit({
    type: "settled",
    result: {
      output: "first result",
      stderr: "",
      usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, cost: 5, turns: 6 },
      malformedEventCount: 0,
    },
  });
  await flush();

  manager.collect("job-1");
  await flush();
  assert.equal(manager.get("job-1")?.generation.number, 2);
  assert.equal(manager.get("job-1")?.generation.state, "queued");

  first.exit({ exitCode: 1, expected: false, error: "child lost", stderr: "" });
  await flush();

  const failed = collectCaptured(manager, "job-1");
  assert.equal(failed?.output, "");
  assert.deepEqual(failed?.usage, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 });
  assert.equal(failed?.model, undefined);
});

test("unexpected close retains runner-provided bounded truncation metadata", async () => {
  const runner = new ControlledSessionRunner();
  const manager = capturingManager({ runner, now: () => 100 });
  const boundedError = "e".repeat(CAPTURED_TEXT_MAX_BYTES);
  const boundedStderr = "s".repeat(CAPTURED_TEXT_MAX_BYTES);

  await manager.enqueue(requests(1), profiles, defaults);
  runner.sessions[0]?.exit({
    exitCode: 1,
    expected: false,
    error: boundedError,
    errorTruncation: { originalBytes: CAPTURED_TEXT_MAX_BYTES + 10, keptBytes: CAPTURED_TEXT_MAX_BYTES },
    stderr: boundedStderr,
    stderrTruncation: { originalBytes: CAPTURED_TEXT_MAX_BYTES + 20, keptBytes: CAPTURED_TEXT_MAX_BYTES },
  });
  await flush();

  const result = collectCaptured(manager, "job-1");
  assert.equal(result?.errorMessage, boundedError);
  assert.deepEqual(result?.errorTruncation, { originalBytes: CAPTURED_TEXT_MAX_BYTES + 10, keptBytes: CAPTURED_TEXT_MAX_BYTES });
  assert.equal(result?.stderr, boundedStderr);
  assert.deepEqual(result?.stderrTruncation, { originalBytes: CAPTURED_TEXT_MAX_BYTES + 20, keptBytes: CAPTURED_TEXT_MAX_BYTES });
});

test("unexpected close during cancellation fails the session instead of marking work cancelled", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner, now: () => 100 });

  await manager.enqueue(requests(6), profiles, defaults);
  const first = runner.sessions[0];
  assert.ok(first);
  const cancellation = manager.cancel("job-1");
  first.exit({ exitCode: 1, expected: false, error: "child lost", stderr: "" });
  await cancellation;
  await flush();

  assert.equal(manager.get("job-1")?.state, "failed");
  assert.equal(manager.get("job-1")?.generation.state, "failed");
  assert.equal(manager.get("job-1")?.generation.resultState, "ready");
  assert.deepEqual(runner.sessions[4]?.prompts, ["Task 5"]);
});

test("unexpected close while idle preserves its ready result and records failure metadata", async () => {
  const runner = new ControlledSessionRunner();
  const manager = capturingManager({ runner, now: () => 100 });

  await manager.enqueue(requests(1), profiles, defaults);
  runner.sessions[0]?.emit({
    type: "settled",
    result: {
      output: "ready result",
      stderr: "",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
      malformedEventCount: 0,
    },
  });
  await flush();
  runner.sessions[0]?.exit({ exitCode: 1, expected: false, error: "child lost while idle", stderr: "" });
  await flush();

  assert.equal(manager.get("job-1")?.state, "failed");
  assert.equal(manager.get("job-1")?.generation.state, "completed");
  assert.equal(manager.get("job-1")?.generation.resultState, "ready");
  assert.equal(manager.get("job-1")?.errorMessage, "child lost while idle");
  assert.equal(collectCaptured(manager, "job-1")?.output, "ready result");
});

test("unexpected exit preserves released results and makes only missing results ready", async (t) => {
  const cases = [
    { before: "ready", after: "ready", work: "completed" },
    { before: "collected", after: "collected", work: "completed" },
    { before: "discarded", after: "discarded", work: "completed" },
    { before: "none", after: "ready", work: "failed", priorWork: "cancelled" },
    { before: "none", after: "ready", work: "failed", priorWork: "failed" },
    { before: "none", after: "ready", work: "failed", priorWork: "waiting_for_parent" },
  ] as const;
  for (const { before, after, work, ...scenario } of cases) {
    const priorWork = "priorWork" in scenario ? scenario.priorWork : undefined;
    await t.test(priorWork ?? before, async () => {
      const runner = new ControlledSessionRunner({ deferOpens: true });
      const manager = capturingManager({ runner });
      const failures: unknown[] = [];
      const help: string[] = [];
      manager.subscribeEvents((event) => {
        if (event.type === "session_failed") failures.push(event);
        if (event.type === "help_waiting") help.push(event.report.reportId);
      });
      const index = priorWork === "cancelled" ? 4 : 0;
      const id = `job-${index + 1}`;
      const opening = manager.enqueue(requests(index + 1), profiles, defaults);
      for (let blocker = 0; blocker < index; blocker += 1) runner.resolveOpen(blocker);
      const child = runner.resolveOpen(index);
      let rejectPrompt!: (error: Error) => void;
      if (priorWork === "failed") child.prompt = () => new Promise<void>((_, reject) => { rejectPrompt = reject; });
      await opening;
      const retained = { ...sendResult, output: "original output", stderr: "original stderr" };
      const partial = "captured partial";
      const candidate = { type: "report", reportId: "question", kind: "help_request", message: "Question?", timestamp: 1 } as const;
      if (priorWork === "cancelled") {
        await manager.cancel(id);
      } else if (priorWork === "failed") {
        child.emit({ type: "output", text: partial });
        child.emit(candidate);
        rejectPrompt(new Error("fresh prompt rejected"));
        await flush();
      } else {
        if (priorWork === "waiting_for_parent") child.emit(candidate);
        child.emit({ type: "settled", result: retained });
        if (before === "collected") assert.deepEqual(collectCaptured(manager, id), retained);
        if (before === "discarded") manager.discard(id);
      }
      const original = manager.get(id)!;
      assert.equal(original.generation.state, priorWork ?? "completed");
      assert.equal(original.generation.resultState, before);
      assert.equal(original.pendingHelpReportId, priorWork === "waiting_for_parent" ? "question" : undefined);

      const oversized = "x".repeat(CAPTURED_TEXT_MAX_BYTES + 1);
      child.exit({ exitCode: 1, expected: false, error: oversized, stderr: oversized });
      await flush();
      child.emit({ ...candidate, reportId: "late question" });
      child.emit({ type: "settled", result: sendResult });
      await flush();

      const failed = manager.get(id)!;
      assert.equal(failed.state, "failed");
      assert.equal(failed.generation.state, work);
      assert.equal(failed.generation.resultState, after);
      assert.equal(failed.pendingHelpReportId, undefined);
      assert.equal(failed.pendingHelpQuestion, undefined);
      assert.deepEqual(failed.reports, original.reports);
      assert.deepEqual(help, priorWork === "waiting_for_parent" ? ["question"] : []);
      assert.deepEqual(failures, [{ type: "session_failed", sessionId: id, generation: 1, reason: "unexpected_child_exit", partialResultReady: after === "ready" }]);
      if (before === "ready") {
        assert.deepEqual(collectCaptured(manager, id), retained);
      } else if (before === "none") {
        const result = collectCaptured(manager, id)!;
        assert.equal(result.output, priorWork === "cancelled" ? "" : priorWork === "failed" ? partial : retained.output);
        assert.equal(Buffer.byteLength(result.stderr), CAPTURED_TEXT_MAX_BYTES);
        assert.equal(Buffer.byteLength(result.errorMessage!), CAPTURED_TEXT_MAX_BYTES);
        assert.deepEqual(result.stderrTruncation, { originalBytes: CAPTURED_TEXT_MAX_BYTES + 1, keptBytes: CAPTURED_TEXT_MAX_BYTES });
        assert.deepEqual(result.errorTruncation, result.stderrTruncation);
      } else {
        assert.equal(failed.generation.resultPreview, before === "collected" ? retained.output : undefined);
        assert.throws(() => manager.collect(id), rejectionKind("no_ready_result"));
      }
    });
  }
});

test("child failure from a rejected closed promise releases capacity without an unhandled rejection", async () => {
  const runner = new ControlledSessionRunner();
  const manager = capturingManager({ runner, now: () => 100 });

  await manager.enqueue(requests(6), profiles, defaults);
  runner.sessions[0]?.failClosed(new Error("closed promise rejected"));
  await flush();

  assert.equal(manager.get("job-1")?.state, "failed");
  assert.equal(manager.get("job-1")?.generation.state, "failed");
  assert.equal(manager.get("job-1")?.generation.resultState, "ready");
  assert.equal(manager.get("job-1")?.errorMessage, "closed promise rejected");
  assert.equal(collectCaptured(manager, "job-1")?.errorMessage, "closed promise rejected");
  assert.deepEqual(runner.sessions[4]?.prompts, ["Task 5"]);
});

test("duplicate RPC process exit notifications emit one bounded session_failed event without private child data", async () => {
  const child = new RpcChild(1, false);
  const runner = new PiRpcSessionRunner({ spawnProcess: () => child });
  const manager = capturingManager({ runner, now: () => 100 });
  const events: unknown[] = [];
  manager.subscribeEvents((event) => events.push(event));

  await manager.enqueue(requests(1), new Map([[profile.name, { ...profile, systemPrompt: "" }]]), defaults);
  child.emitRecords({
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", delta: "PRIVATE_OUTPUT" },
  });
  child.stderr.emit("data", Buffer.from("PRIVATE_STDERR"));
  child.emit("error", new Error("PRIVATE_EXIT_ERROR"));
  child.emit("exit", 1, null);
  await flush();
  assert.deepEqual(events, []); // Only process close confirms exit.

  child.close(1);
  await flush();
  child.close(2);
  await flush();

  assert.deepEqual(events, [{
    type: "session_failed",
    sessionId: "job-1",
    generation: 1,
    reason: "unexpected_child_exit",
    partialResultReady: true,
  }]);
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE_OUTPUT|PRIVATE_EXIT_ERROR|PRIVATE_STDERR/u);
  const captured = collectCaptured(manager, "job-1");
  assert.equal(captured?.output, "PRIVATE_OUTPUT");
  assert.equal(captured?.stderr, "PRIVATE_STDERR");
  assert.equal(captured?.errorMessage, "PRIVATE_EXIT_ERROR");
});

test("session_failed events exclude prompt failures, cancellation settlement, explicit close, and open failure", async () => {
  const promptRunner = new PromptFailingRunner([0]);
  const promptManager = new SubagentManager({ runner: promptRunner });
  const promptEvents: unknown[] = [];
  promptManager.subscribeEvents((event) => promptEvents.push(event));
  await promptManager.enqueue(requests(1), profiles, defaults);
  await flush();
  await promptManager.close("job-1");
  assert.deepEqual(promptEvents, []);

  const rejectedCloseRunner = new ControlledSessionRunner({ closeRejects: new Error("PRIVATE_CLOSE_FAILURE") });
  const rejectedCloseManager = new SubagentManager({ runner: rejectedCloseRunner });
  const rejectedCloseEvents: unknown[] = [];
  rejectedCloseManager.subscribeEvents((event) => rejectedCloseEvents.push(event));
  await rejectedCloseManager.enqueue(requests(1), profiles, defaults);
  await assert.rejects(rejectedCloseManager.close("job-1"), /PRIVATE_CLOSE_FAILURE/);
  rejectedCloseRunner.sessions[0]?.exit({ exitCode: 1, expected: false, error: "PRIVATE_LATE_CLOSE", stderr: "PRIVATE_STDERR" });
  await flush();
  assert.deepEqual(rejectedCloseEvents, []);

  const cancelRunner = new ControlledSessionRunner();
  const cancelManager = new SubagentManager({ runner: cancelRunner });
  const cancelEvents: unknown[] = [];
  cancelManager.subscribeEvents((event) => cancelEvents.push(event));
  await cancelManager.enqueue(requests(1), profiles, defaults);
  await cancelManager.cancel("job-1");
  cancelRunner.sessions[0]?.emit({
    type: "settled",
    result: { output: "cancelled", stderr: "", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 }, malformedEventCount: 0 },
  });
  await flush();
  assert.deepEqual(cancelEvents, []);

  const openRunner = new ControlledSessionRunner();
  openRunner.failNextOpen(new Error("PRIVATE_OPEN_FAILURE"));
  const openManager = new SubagentManager({ runner: openRunner });
  const openEvents: unknown[] = [];
  openManager.subscribeEvents((event) => openEvents.push(event));
  await openManager.enqueue(requests(1), profiles, defaults);
  assert.deepEqual(openEvents, []);
});

test("progress inbox returns unread reports once without changing work state", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner, now: () => 100 });
  const events: unknown[] = [];
  manager.subscribeEvents(() => {
    throw new Error("ignored listener failure");
  });
  manager.subscribeEvents((event) => events.push(event));

  await manager.enqueue(requests(2), profiles, defaults);
  runner.sessions[1]?.emit({ type: "report", reportId: "second", kind: "progress", message: "second session", timestamp: 20 });
  runner.sessions[0]?.emit({ type: "report", reportId: "first", kind: "progress", message: "first session", timestamp: 10 });
  runner.sessions[0]?.emit({ type: "report", reportId: "later", kind: "progress", message: "later first session", timestamp: 20 });

  const beforeRead = manager.get("job-1");
  assert.deepEqual(beforeRead?.reports, [
    { sessionId: "job-1", generation: 1, reportId: "first", kind: "progress", message: "first session", timestamp: 10 },
    { sessionId: "job-1", generation: 1, reportId: "later", kind: "progress", message: "later first session", timestamp: 20 },
  ]);
  assert.equal(beforeRead?.reportBytes, retainedReportBytes(beforeRead?.reports ?? []));
  assert.equal(beforeRead?.omittedReports, 0);
  assert.equal(beforeRead?.generation.state, "running");
  assert.deepEqual(runner.sessions[0]?.prompts, ["Task 1"]);
  assert.deepEqual(events, [
    { type: "report_added", report: { sessionId: "job-2", generation: 1, reportId: "second", kind: "progress", message: "second session", timestamp: 20 } },
    { type: "report_added", report: { sessionId: "job-1", generation: 1, reportId: "first", kind: "progress", message: "first session", timestamp: 10 } },
    { type: "report_added", report: { sessionId: "job-1", generation: 1, reportId: "later", kind: "progress", message: "later first session", timestamp: 20 } },
  ]);

  const allReports = manager.readInbox();
  assert.deepEqual(allReports, [
    { sessionId: "job-1", generation: 1, reportId: "first", kind: "progress", message: "first session", timestamp: 10 },
    { sessionId: "job-1", generation: 1, reportId: "later", kind: "progress", message: "later first session", timestamp: 20 },
    { sessionId: "job-2", generation: 1, reportId: "second", kind: "progress", message: "second session", timestamp: 20 },
  ]);
  allReports[0]!.message = "mutated clone";
  assert.deepEqual(manager.get("job-1")?.reports, []);
  assert.equal(manager.get("job-1")?.reportBytes, 0);

  runner.sessions[1]?.emit({ type: "report", reportId: "second-again", kind: "progress", message: "second again", timestamp: 50 });
  runner.sessions[0]?.emit({ type: "report", reportId: "first-again", kind: "progress", message: "first again", timestamp: 40 });
  assert.deepEqual(manager.readInbox("job-1"), [
    { sessionId: "job-1", generation: 1, reportId: "first-again", kind: "progress", message: "first again", timestamp: 40 },
  ]);
  assert.deepEqual(manager.readInbox(), [
    { sessionId: "job-2", generation: 1, reportId: "second-again", kind: "progress", message: "second again", timestamp: 50 },
  ]);
  assert.deepEqual(manager.readInbox(), []);
  assert.equal(manager.get("job-2")?.generation.state, "running");
});

test("bounded inbox reads remove only a complete oldest global prefix", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });

  await manager.enqueue(requests(2), profiles, defaults);
  runner.sessions[1]?.emit({
    type: "report",
    reportId: "second",
    kind: "progress",
    message: "b".repeat(REPORT_MAX_BYTES),
    timestamp: 20,
  });
  runner.sessions[0]?.emit({
    type: "report",
    reportId: "oldest",
    kind: "progress",
    message: "a".repeat(REPORT_MAX_BYTES),
    timestamp: 10,
  });
  runner.sessions[0]?.emit({
    type: "report",
    reportId: "third",
    kind: "progress",
    message: "third",
    timestamp: 30,
  });

  const first = manager.readInbox(undefined, { maxReports: 64, maxMessageBytes: REPORT_MAX_BYTES });

  assert.deepEqual(first.map((report) => report.reportId), ["oldest"]);
  assert.equal(Buffer.byteLength(first[0]?.message ?? "", "utf8"), REPORT_MAX_BYTES);
  assert.deepEqual(manager.get("job-1")?.reports.map((report) => report.reportId), ["third"]);
  assert.equal(manager.get("job-1")?.reportBytes, retainedReportBytes(manager.get("job-1")?.reports ?? []));
  assert.deepEqual(manager.get("job-2")?.reports.map((report) => report.reportId), ["second"]);
  assert.equal(manager.get("job-2")?.reportBytes, retainedReportBytes(manager.get("job-2")?.reports ?? []));
  assert.deepEqual(manager.list().map((session) => session.omittedReports), [0, 0]);

  const second = manager.readInbox(undefined, { maxReports: 1, maxMessageBytes: 40 * 1024 });

  assert.deepEqual(second.map((report) => report.reportId), ["second"]);
  assert.deepEqual(manager.get("job-1")?.reports.map((report) => report.reportId), ["third"]);
  assert.equal(manager.get("job-1")?.reportBytes, retainedReportBytes(manager.get("job-1")?.reports ?? []));
  assert.equal(manager.get("job-2")?.reportBytes, 0);
  assert.deepEqual(manager.list().map((session) => session.omittedReports), [0, 0]);
});

test("progress inbox report bounds truncate messages, deduplicate IDs, and evict oldest reports", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  const events: unknown[] = [];
  manager.subscribeEvents((event) => events.push(event));

  await manager.enqueue(requests(1), profiles, defaults);
  const child = runner.sessions[0];
  assert.ok(child);
  child.emit({ type: "report", reportId: "oversized", kind: "progress", message: `${"a".repeat(REPORT_MAX_BYTES)}😀tail`, timestamp: 1 });
  child.emit({ type: "report", reportId: "oversized", kind: "progress", message: "duplicate", timestamp: 2 });
  for (let index = 1; index <= 13; index += 1) {
    child.emit({ type: "report", reportId: `report-${index}`, kind: "progress", message: "x".repeat(REPORT_MAX_BYTES), timestamp: index + 3 });
  }

  const oversizedEvent = events[0] as { type: string; report: { message: string } };
  assert.equal(Buffer.byteLength(oversizedEvent.report.message, "utf8"), REPORT_MAX_BYTES);

  const session = manager.get("job-1");
  assert.equal(session?.reports.length, 12);
  assert.deepEqual(session?.reports.map((report) => report.reportId), Array.from({ length: 12 }, (_, index) => `report-${index + 2}`));
  assert.equal(session?.reports.some((report) => report.message === "duplicate"), false);
  assert.equal(session?.reports.some((report) => report.reportId === "help"), false);
  assert.equal(Buffer.byteLength(session?.reports[0]?.message ?? "", "utf8"), REPORT_MAX_BYTES);
  assert.ok(session?.reports.every((report) => Buffer.byteLength(report.message, "utf8") <= REPORT_MAX_BYTES));
  assert.equal(session?.reportBytes, retainedReportBytes(session?.reports ?? []));
  assert.ok((session?.reportBytes ?? Infinity) <= REPORT_INBOX_MAX_BYTES);
  assert.equal(session?.omittedReports, 2);
  assert.equal(events.length, 14);
  assert.equal(session?.generation.state, "running");
  assert.equal(runner.sessions[0]?.abortCalls, 0);
});

test("tiny-report floods retain bounded full records and protect active help", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  let emittedReports = 0;
  manager.subscribeEvents((event) => {
    if (event.type !== "report_added") return;
    emittedReports += 1;
    assert.ok(Buffer.byteLength(event.report.reportId, "utf8") <= REPORT_ID_MAX_BYTES);
    assert.doesNotMatch(event.report.reportId, /[\u0000-\u001f\u007f-\u009f]/u);
  });

  await manager.enqueue(requests(1), profiles, defaults);
  const child = runner.sessions[0];
  assert.ok(child);
  const hugeHelpId = `help\u001b[2J\n${"😀".repeat(100_000)}`;
  child.emit({ type: "report", reportId: hugeHelpId, kind: "help_request", message: "h", timestamp: 1 });
  child.emit({ type: "report", reportId: hugeHelpId, kind: "help_request", message: "duplicate", timestamp: 2 });
  for (let index = 0; index < 3_000; index += 1) {
    child.emit({ type: "report", reportId: `progress-${index}`, kind: "progress", message: "x", timestamp: index + 3 });
  }

  const retained = manager.get("job-1");
  assert.ok(retained);
  assert.ok(retained.reports.length <= REPORT_INBOX_MAX_ITEMS);
  assert.ok(retained.reportBytes <= REPORT_INBOX_MAX_BYTES);
  assert.ok(retained.reports.every((report) => Buffer.byteLength(report.reportId, "utf8") <= REPORT_ID_MAX_BYTES));
  assert.doesNotMatch(JSON.stringify(retained.reports.map((report) => report.reportId)), /[\u0000-\u001f\u007f-\u009f]/u);
  assert.equal(retained.reports.some((report) => report.kind === "help_request" && report.message === "h"), true);
  assert.equal(retained.reports.some((report) => report.message === "duplicate"), false);
  assert.equal(retained.omittedReports, 3_001 - retained.reports.length);
  assert.equal(retained.reportBytes, retainedReportBytes(retained.reports));

  const lastId = "progress-2999";
  manager.readInbox("job-1");
  assert.equal(manager.get("job-1")?.reportBytes, 0);
  child.emit({ type: "report", reportId: lastId, kind: "progress", message: "immediate duplicate", timestamp: 4_000 });
  assert.deepEqual(manager.get("job-1")?.reports, [], "reading must not clear generation dedupe");
  for (let cycle = 0; cycle < 3; cycle += 1) {
    for (let index = 0; index < 1_000; index += 1) {
      child.emit({
        type: "report",
        reportId: `cycle-${cycle}-${index}`,
        kind: "progress",
        message: "z",
        timestamp: 5_000 + cycle * 1_000 + index,
      });
    }
    const cycleSnapshot = manager.get("job-1");
    assert.ok(cycleSnapshot);
    assert.ok(cycleSnapshot.reports.length <= REPORT_INBOX_MAX_ITEMS);
    assert.ok(cycleSnapshot.reportBytes <= REPORT_INBOX_MAX_BYTES);
    manager.readInbox("job-1");
    assert.equal(manager.get("job-1")?.reportBytes, 0);
    child.emit({
      type: "report",
      reportId: `cycle-${cycle}-999`,
      kind: "progress",
      message: "duplicate after read",
      timestamp: 9_000 + cycle,
    });
    assert.deepEqual(manager.get("job-1")?.reports, []);
  }
  assert.equal(emittedReports, 6_001);
  assert.ok(REPORT_DEDUPE_MAX_ITEMS < 3_000);
  assert.ok(REPORT_DEDUPE_MAX_BYTES < 3_000 * 10);
});

test("manager report dedupe survives help replies and resets for a new generation", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  const events: unknown[] = [];
  manager.subscribeEvents((event) => events.push(event));

  await manager.enqueue(requests(1), profiles, defaults);
  const child = runner.sessions[0];
  assert.ok(child);
  const report = (message: string): void => child.emit({
    type: "report",
    reportId: "generation-scoped",
    kind: "progress",
    message,
    timestamp: events.length + 1,
  });
  const reportMessages = (): string[] => events.flatMap((event) =>
    (event as { type?: string; report?: { message?: string } }).type === "report_added"
      ? [(event as { report: { message: string } }).report.message]
      : []);

  report("first");
  report("immediate duplicate");
  child.emit({ type: "report", reportId: "help", kind: "help_request", message: "question", timestamp: 3 });
  child.emit({
    type: "settled",
    result: {
      output: "paused",
      stderr: "",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
      malformedEventCount: 0,
    },
  });
  await flush();
  await manager.send("job-1", "answer");
  report("duplicate after help");

  assert.deepEqual(reportMessages().filter((message) => message.includes("duplicate")), []);
  child.emit({
    type: "settled",
    result: {
      output: "done",
      stderr: "",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
      malformedEventCount: 0,
    },
  });
  await flush();
  manager.discard("job-1");
  await manager.send("job-1", "next generation");
  await flush();
  report("second generation");
  report("second immediate duplicate");

  assert.equal(manager.get("job-1")?.generation.number, 2);
  assert.deepEqual(reportMessages(), ["first", "question", "second generation"]);
});

test("help request enters the unread inbox before settlement without changing running work", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner, now: () => 100 });
  const events: unknown[] = [];
  manager.subscribeEvents((event) => events.push(event));

  await manager.enqueue(requests(1), profiles, defaults);
  runner.sessions[0]?.emit({ type: "report", reportId: "need-guidance", kind: "help_request", message: "Which API should I use?", timestamp: 101 });

  const session = manager.get("job-1");
  assert.equal(session?.generation.state, "running");
  assert.equal(session?.pendingHelpReportId, undefined);
  assert.deepEqual(session?.reports, [
    { sessionId: "job-1", generation: 1, reportId: "need-guidance", kind: "help_request", message: "Which API should I use?", timestamp: 101 },
  ]);
  assert.deepEqual(events, [
    { type: "report_added", report: { sessionId: "job-1", generation: 1, reportId: "need-guidance", kind: "help_request", message: "Which API should I use?", timestamp: 101 } },
  ]);
});

test("waiting for parent begins after a help request settles and releases its active slot", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner, now: () => 100 });

  await manager.enqueue(requests(5), profiles, defaults);
  const child = runner.sessions[0];
  assert.ok(child);
  child.emit({ type: "report", reportId: "need-guidance", kind: "help_request", message: "Which API should I use?", timestamp: 101 });
  child.emit({
    type: "settled",
    result: {
      output: "stopped for help",
      stderr: "",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
      malformedEventCount: 0,
    },
  });
  await flush();

  const session = manager.get("job-1");
  assert.equal(session?.generation.number, 1);
  assert.equal(session?.generation.state, "waiting_for_parent");
  assert.equal(session?.generation.resultState, "none");
  assert.equal(session?.pendingHelpReportId, "need-guidance");
  assert.equal(session?.pendingHelpQuestion, "Which API should I use?");
  assert.deepEqual(runner.sessions[4]?.prompts, ["Task 5"]);
  assert.throws(() => manager.collect("job-1"), rejectionKind("no_ready_result"));
});

test("help_waiting emits once only after the selected report settles and an immediate reply resumes that generation", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner, now: () => 100 });
  const events: unknown[] = [];
  manager.subscribeEvents((event) => events.push(event));

  await manager.enqueue(requests(1), profiles, defaults);
  const child = runner.sessions[0];
  assert.ok(child);
  child.emit({ type: "report", reportId: "need-guidance", kind: "help_request", message: "Which API should I use?", timestamp: 101 });

  await manager.send("job-1", "Independent follow-up before settlement");
  assert.equal(manager.get("job-1")?.generation.state, "running");
  assert.equal(manager.get("job-1")?.queuedFollowUp, true);
  assert.deepEqual(child.prompts, ["Task 1"]);
  assert.deepEqual(events, [
    { type: "report_added", report: { sessionId: "job-1", generation: 1, reportId: "need-guidance", kind: "help_request", message: "Which API should I use?", timestamp: 101 } },
  ]);

  const paused = {
    type: "settled" as const,
    result: {
      output: "stopped for help",
      stderr: "",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
      malformedEventCount: 0,
    },
  };
  child.emit(paused);
  child.emit(paused);
  await flush();

  assert.equal(manager.get("job-1")?.generation.state, "waiting_for_parent");
  assert.deepEqual(events, [
    { type: "report_added", report: { sessionId: "job-1", generation: 1, reportId: "need-guidance", kind: "help_request", message: "Which API should I use?", timestamp: 101 } },
    { type: "help_waiting", report: { sessionId: "job-1", generation: 1, reportId: "need-guidance", kind: "help_request", message: "Which API should I use?", timestamp: 101 } },
  ]);

  await manager.send("job-1", "Use the stable API");
  await flush();
  assert.equal(manager.get("job-1")?.generation.number, 1);
  assert.equal(manager.get("job-1")?.generation.state, "running");
  assert.deepEqual(child.prompts, ["Task 1", "Use the stable API"]);
});

test("two help resumes use settled prompt-local usage once each", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  await manager.enqueue(requests(1), profiles, defaults);
  const child = runner.sessions[0]!;
  const usage = (input: number) => ({ input, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 });
  const report = (reportId: string) => child.emit({ type: "report", kind: "help_request", reportId, message: reportId, timestamp: 101 });
  const settle = (input: number) => child.emit({ type: "settled", result: { ...sendResult, usage: usage(input) } });
  report("A");
  settle(10);
  assert.equal(manager.get("job-1")?.generation.state, "waiting_for_parent");
  assert.equal(manager.get("job-1")?.generation.number, 1);
  assert.equal(manager.get("job-1")?.generation.usage.input, 10);
  await manager.send("job-1", "Answer A");
  child.emit({ type: "telemetry", usage: usage(7) });
  report("B");
  settle(20);
  assert.equal(manager.get("job-1")?.generation.state, "waiting_for_parent");
  assert.equal(manager.get("job-1")?.generation.number, 1);
  assert.equal(manager.get("job-1")?.generation.usage.input, 30);
  await manager.send("job-1", "Answer B");
  child.emit({ type: "telemetry", usage: usage(13) });
  settle(30);
  assert.equal(manager.get("job-1")?.generation.number, 1);
  assert.equal(manager.get("job-1")?.generation.state, "completed");
  assert.equal(manager.get("job-1")?.generation.usage.input, 60);
});

for (const outcome of ["success", "rejection", "fatal rejection"]) {
  test(`published next help accepts an immediate reply before prior acknowledgement (${outcome})`, async () => {
    const runner = new ControlledSessionRunner();
    const manager = new SubagentManager({ runner, now: () => 100 });
    await manager.enqueue(requests(4), profiles, defaults);
    const child = runner.sessions[0]!;
    const report = (reportId: string) => child.emit({ type: "report", kind: "help_request", reportId, message: reportId, timestamp: 101 });
    const settle = () => child.emit({ type: "settled", result: sendResult });
    const prompt = child.prompt.bind(child);
    let acknowledgeA!: () => void;
    let rejectA!: (error: Error) => void;
    const pendingA = new Promise<void>((resolve, reject) => { acknowledgeA = resolve; rejectA = reject; });
    void pendingA.catch(() => {});
    let acknowledgeB!: () => void;
    const pendingB = new Promise<void>((resolve) => { acknowledgeB = resolve; });
    child.prompt = (message) => {
      const accepted = prompt(message);
      if (message === "Answer A") {
        report("B");
        settle();
        return accepted.then(() => pendingA);
      }
      return message === "Answer B" ? accepted.then(() => pendingB) : accepted;
    };
    report("A");
    settle();
    let replyB: ReturnType<typeof manager.send> | undefined;
    manager.subscribeEvents((event) => {
      if (event.type === "help_waiting" && event.report.reportId === "B") {
        replyB = manager.send("job-1", "Answer B");
        void replyB.catch(() => {});
      }
    });
    await manager.send("job-1", "Answer A");
    assert.equal((await replyB)?.session.generation.number, 1);
    assert.deepEqual(child.prompts, ["Task 1", "Answer A", "Answer B"]);

    await manager.enqueue(requests(6).slice(4), profiles, defaults);
    const assertAtCapacity = () => {
      assert.equal(manager.get("job-1")?.generation.state, "running");
      assert.deepEqual(runner.sessions.slice(4).map((session) => session.prompts), [[], []]);
    };
    assertAtCapacity();
    if (outcome === "success") acknowledgeA();
    else rejectA(outcome === "fatal rejection" ? new SessionChannelFailureError("command_timeout") : new Error("late rejection"));
    await flush();
    assertAtCapacity();
    assert.equal(manager.get("job-1")?.pendingHelpReportId, "B");

    acknowledgeB();
    await flush();
    settle();
    if (outcome === "fatal rejection") {
      assertAtCapacity();
      assert.equal(manager.get("job-1")?.errorMessage, "Child Pi RPC channel failed");
      child.exit({ exitCode: 1, expected: false, stderr: "" });
      await flush();
      assert.equal(manager.get("job-1")?.state, "failed");
    } else {
      assert.equal(manager.get("job-1")?.generation.state, "completed");
      assert.equal(manager.get("job-1")?.pendingHelpReportId, undefined);
    }
    assert.deepEqual(runner.sessions.slice(4).map((session) => session.prompts), [["Task 5"], []]);
    assert.deepEqual(child.prompts, ["Task 1", "Answer A", "Answer B"]);
  });
}

test("a rejected run leaves its help report inbox-only", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  const waiting: string[] = [];
  manager.subscribeEvents((event) => {
    if (event.type === "help_waiting") waiting.push(event.report.reportId);
  });
  await manager.enqueue(requests(1), profiles, defaults);
  const child = runner.sessions[0]!;
  const report = (reportId: string) => child.emit({ type: "report", kind: "help_request", reportId, message: `Question ${reportId}`, timestamp: 101 });
  const prompt = child.prompt.bind(child);
  let rejectReply!: (error: Error) => void;
  const pending = new Promise<void>((_resolve, reject) => { rejectReply = reject; });
  void pending.catch(() => {});
  child.prompt = (message) => {
    const accepted = prompt(message);
    if (message === "Answer A") {
      report("B");
      return accepted.then(() => pending);
    }
    return accepted;
  };

  report("A");
  child.emit({ type: "settled", result: sendResult });
  await manager.send("job-1", "Answer A");
  rejectReply(new Error("child rejected help reply"));
  await flush();
  assert.equal(manager.get("job-1")?.generation.state, "waiting_for_parent");
  assert.equal(manager.get("job-1")?.pendingHelpReportId, "A");
  assert.equal(manager.get("job-1")?.pendingHelpQuestion, "Question A");
  assert.deepEqual(manager.readInbox("job-1").map((report) => report.message), ["Question A", "Question B"]);

  const retry = await manager.send("job-1", "Retry A");
  assert.equal(retry.disposition, "help_reply_sent");
  assert.equal(retry.session.generation.number, 1);
  report("B"); // The rejected run's report is still deduplicated after read.
  report("C");
  child.emit({ type: "settled", result: sendResult });
  assert.deepEqual(waiting, ["A", "C"]);
  assert.equal(manager.get("job-1")?.pendingHelpQuestion, "Question C");
  assert.deepEqual(manager.readInbox("job-1").map((report) => report.reportId), ["C"]);
});

test("each resumed run selects one bounded help report without promoting prior inbox reports", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner, now: () => 100 });
  const events: Array<{ type: string; report?: { reportId: string; message: string } }> = [];
  manager.subscribeEvents((event) => events.push(event as typeof events[number]));

  await manager.enqueue(requests(1), profiles, defaults);
  const child = runner.sessions[0];
  assert.ok(child);
  const largeMessage = (id: string): string => `${id}: ${"x".repeat(REPORT_MAX_BYTES)}`;
  for (let index = 0; index < 20; index += 1) {
    child.emit({
      type: "report",
      reportId: `help-${index}`,
      kind: "help_request",
      message: largeMessage(`help-${index}`),
      timestamp: index + 1,
    });
  }
  child.emit({ type: "report", reportId: "help-0", kind: "help_request", message: "duplicate", timestamp: 21 });

  const beforeSettlement = manager.get("job-1");
  assert.ok(beforeSettlement);
  assert.equal(beforeSettlement.generation.state, "running");
  assert.equal(beforeSettlement.pendingHelpReportId, undefined);
  assert.ok(beforeSettlement.reports.length < 20);
  assert.ok(beforeSettlement.reports.length > 0);
  assert.ok(beforeSettlement.reports.every((report) => Buffer.byteLength(report.message, "utf8") <= REPORT_MAX_BYTES));
  assert.ok(beforeSettlement.reportBytes <= REPORT_INBOX_MAX_BYTES);
  const boundedIds = beforeSettlement.reports.map((report) => report.reportId);
  assert.equal(new Set(boundedIds).size, boundedIds.length);

  child.emit({
    type: "settled",
    result: {
      output: "paused for help",
      stderr: "",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
      malformedEventCount: 0,
    },
  });
  child.emit({
    type: "settled",
    result: {
      output: "duplicate settlement",
      stderr: "",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
      malformedEventCount: 0,
    },
  });
  await flush();

  assert.equal(manager.get("job-1")?.pendingHelpReportId, "help-0");
  assert.equal(manager.get("job-1")?.pendingHelpQuestion?.startsWith("help-0: "), true);
  assert.equal(events.filter((event) => event.type === "report_added").length, 20);
  assert.equal(events.filter((event) => event.type === "help_waiting").length, 1);
  assert.deepEqual(manager.readInbox("job-1").map((report) => report.reportId), boundedIds);

  await manager.send("job-1", "parent answer");
  await flush();
  assert.equal(manager.get("job-1")?.generation.state, "running");
  assert.equal(manager.get("job-1")?.pendingHelpReportId, undefined);

  child.emit({ type: "report", reportId: "help-after-answer", kind: "help_request", message: largeMessage("help-after-answer"), timestamp: 30 });
  child.emit({
    type: "settled",
    result: {
      output: "completed after answer",
      stderr: "",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
      malformedEventCount: 0,
    },
  });
  await flush();

  assert.equal(manager.get("job-1")?.generation.state, "waiting_for_parent");
  assert.equal(manager.get("job-1")?.pendingHelpReportId, "help-after-answer");
  assert.equal(events.filter((event) => event.type === "help_waiting").length, 2);
  assert.equal(events.filter((event) => event.type === "report_added").length, 21);
  assert.deepEqual(manager.readInbox("job-1").map((report) => report.reportId), ["help-after-answer"]);

  await manager.send("job-1", "second parent answer");
  await flush();
  child.emit({
    type: "settled",
    result: {
      output: "completed after second answer",
      stderr: "",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
      malformedEventCount: 0,
    },
  });
  await flush();

  assert.equal(manager.get("job-1")?.generation.state, "completed");
  assert.equal(manager.get("job-1")?.pendingHelpReportId, undefined);
  assert.equal(events.filter((event) => event.type === "help_waiting").length, 2);

  manager.discard("job-1");
  await manager.send("job-1", "new generation");
  await flush();
  child.emit({ type: "report", reportId: "help-generation-2", kind: "help_request", message: largeMessage("help-generation-2"), timestamp: 40 });
  child.emit({
    type: "settled",
    result: {
      output: "paused again",
      stderr: "",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
      malformedEventCount: 0,
    },
  });
  await flush();

  assert.equal(manager.get("job-1")?.generation.number, 2);
  assert.equal(manager.get("job-1")?.pendingHelpReportId, "help-generation-2");
  assert.equal(events.filter((event) => event.type === "help_waiting").length, 3);
});

test("help request remains in the inbox when later progress exceeds its bound", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });

  await manager.enqueue(requests(1), profiles, defaults);
  const child = runner.sessions[0];
  assert.ok(child);
  child.emit({ type: "report", reportId: "need-guidance", kind: "help_request", message: "h".repeat(REPORT_MAX_BYTES), timestamp: 1 });
  for (let index = 1; index <= 13; index += 1) {
    child.emit({ type: "report", reportId: `progress-${index}`, kind: "progress", message: "p".repeat(REPORT_MAX_BYTES), timestamp: index + 1 });
  }

  const session = manager.get("job-1");
  assert.deepEqual(session?.reports.map((report) => report.reportId), [
    "need-guidance",
    ...Array.from({ length: 11 }, (_, index) => `progress-${index + 3}`),
  ]);
  assert.equal(session?.pendingHelpReportId, undefined);
  assert.equal(session?.reportBytes, retainedReportBytes(session?.reports ?? []));
  assert.equal(session?.omittedReports, 2);
});

test("help resume adds prompt-local telemetry and settled usage to the same generation", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner, now: () => 100 });
  const observedUsage: UsageStats[] = [];
  manager.subscribe((sessions) => {
    const usage = sessions[0]?.generation.usage;
    if (usage) observedUsage.push(structuredClone(usage));
  });

  await manager.enqueue(requests(1), profiles, defaults);
  const child = runner.sessions[0];
  assert.ok(child);
  const beforeHelp = { input: 2, output: 3, cacheRead: 5, cacheWrite: 7, cost: 1, turns: 1 };
  const afterHelp = { input: 11, output: 13, cacheRead: 17, cacheWrite: 19, cost: 2, turns: 2 };
  const total = { input: 13, output: 16, cacheRead: 22, cacheWrite: 26, cost: 3, turns: 3 };
  child.emit({ type: "telemetry", usage: beforeHelp, model: "openai/before-help" });
  child.emit({ type: "report", reportId: "need-guidance", kind: "help_request", message: "Which API?", timestamp: 101 });
  child.emit({
    type: "settled",
    result: { output: "paused", stderr: "", usage: beforeHelp, model: "openai/before-help", malformedEventCount: 0 },
  });
  await flush();

  await manager.send("job-1", "Use the stable API");
  child.emit({ type: "telemetry", usage: afterHelp, model: "openai/after-help" });
  assert.deepEqual(manager.get("job-1")?.generation.usage, total);
  child.emit({
    type: "settled",
    result: { output: "final answer", stderr: "", usage: afterHelp, model: "openai/after-help", malformedEventCount: 0 },
  });
  await flush();

  assert.deepEqual(manager.get("job-1")?.generation.usage, total);
  const collected = manager.collect("job-1");
  assert.match(collected.content, /final answer/u);
  assert.deepEqual(manager.get("job-1")?.generation.usage, total);
  for (let index = 1; index < observedUsage.length; index += 1) {
    for (const field of ["input", "output", "cacheRead", "cacheWrite", "cost", "turns"] as const) {
      assert.ok(observedUsage[index]![field]! >= observedUsage[index - 1]![field]!, `${field} decreased`);
    }
  }
});

test("a rejected help reply retry does not add the pre-help usage twice", async () => {
  const runner = new HelpReplyRejectOnceRunner();
  const manager = new SubagentManager({ runner, now: () => 100 });

  await manager.enqueue(requests(1), profiles, defaults);
  const child = runner.sessions[0];
  assert.ok(child);
  const beforeHelp = { input: 2, output: 3, cacheRead: 5, cacheWrite: 7, cost: 1, turns: 1 };
  const afterHelp = { input: 11, output: 13, cacheRead: 17, cacheWrite: 19, cost: 2, turns: 2 };
  child.emit({ type: "report", reportId: "need-guidance", kind: "help_request", message: "Which API?", timestamp: 101 });
  child.emit({ type: "settled", result: { output: "paused", stderr: "", usage: beforeHelp, malformedEventCount: 0 } });
  await flush();

  await manager.send("job-1", "Parent answer");
  await flush();
  assert.deepEqual(manager.get("job-1")?.generation.usage, beforeHelp);

  await manager.send("job-1", "Parent answer");
  child.emit({ type: "telemetry", usage: afterHelp });
  child.emit({ type: "settled", result: { output: "done", stderr: "", usage: afterHelp, malformedEventCount: 0 } });
  await flush();

  assert.deepEqual(manager.get("job-1")?.generation.usage, {
    input: 13, output: 16, cacheRead: 22, cacheWrite: 26, cost: 3, turns: 3,
  });
});

test("a rejected help reply preserves the pre-help partial result if the child exits", async () => {
  const runner = new HelpReplyRejectOnceRunner();
  const manager = capturingManager({ runner, now: () => 100 });
  const beforeHelp = {
    output: "partial before help",
    stderr: "pre-help stderr",
    usage: { input: 2, output: 3, cacheRead: 5, cacheWrite: 7, cost: 1, turns: 1 },
    model: "openai/pre-help",
    stopReason: "error",
    errorMessage: "pre-help error",
    errorTruncation: { originalBytes: 20, keptBytes: 10 },
    malformedEventCount: 4,
    outputTruncation: { originalBytes: 30, keptBytes: 15 },
    stderrTruncation: { originalBytes: 40, keptBytes: 20 },
  };

  await manager.enqueue(requests(1), profiles, defaults);
  const child = runner.sessions[0];
  assert.ok(child);
  child.emit({ type: "report", reportId: "need-guidance", kind: "help_request", message: "Which API?", timestamp: 101 });
  child.emit({ type: "settled", result: beforeHelp });
  await flush();

  await manager.send("job-1", "Parent answer");
  await flush();
  child.exit({ exitCode: 1, expected: false, stderr: "" });
  await flush();

  assert.deepEqual(collectCaptured(manager, "job-1"), beforeHelp);
});

test("an accepted help reply preserves the pre-help partial result if the child exits before output", async () => {
  const runner = new ControlledSessionRunner();
  const manager = capturingManager({ runner, now: () => 100 });
  const beforeHelp = {
    output: "partial before help",
    stderr: "pre-help stderr",
    usage: { input: 2, output: 3, cacheRead: 5, cacheWrite: 7, cost: 1, turns: 1 },
    malformedEventCount: 4,
    outputTruncation: { originalBytes: 30, keptBytes: 15 },
    stderrTruncation: { originalBytes: 40, keptBytes: 20 },
  };

  await manager.enqueue(requests(1), profiles, defaults);
  const child = runner.sessions[0];
  assert.ok(child);
  child.emit({ type: "report", reportId: "need-guidance", kind: "help_request", message: "Which API?", timestamp: 101 });
  child.emit({ type: "settled", result: beforeHelp });
  await flush();

  await manager.send("job-1", "Parent answer");
  await flush();
  child.exit({ exitCode: 1, expected: false, stderr: "" });
  await flush();

  const result = collectCaptured(manager, "job-1");
  assert.equal(result?.output, beforeHelp.output);
  assert.equal(result?.stderr, beforeHelp.stderr);
  assert.deepEqual(result?.outputTruncation, beforeHelp.outputTruncation);
  assert.deepEqual(result?.stderrTruncation, beforeHelp.stderrTruncation);
  assert.equal(result?.malformedEventCount, beforeHelp.malformedEventCount);
});

test("resumed output and stderr replace rather than concatenate the pre-help partial result", async () => {
  const runner = new ControlledSessionRunner();
  const manager = capturingManager({ runner, now: () => 100 });

  await manager.enqueue(requests(1), profiles, defaults);
  const child = runner.sessions[0];
  assert.ok(child);
  child.emit({ type: "report", reportId: "need-guidance", kind: "help_request", message: "Which API?", timestamp: 101 });
  child.emit({
    type: "settled",
    result: {
      output: "partial before help",
      stderr: "pre-help stderr",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
      malformedEventCount: 0,
      outputTruncation: { originalBytes: 30, keptBytes: 15 },
      stderrTruncation: { originalBytes: 40, keptBytes: 20 },
    },
  });
  await flush();

  await manager.send("job-1", "Parent answer");
  await flush();
  child.emit({ type: "output", text: "resumed answer" });
  child.exit({ exitCode: 1, expected: false, stderr: "resumed stderr" });
  await flush();

  const result = collectCaptured(manager, "job-1");
  assert.equal(result?.output, "resumed answer");
  assert.equal(result?.stderr, "resumed stderr");
  assert.equal(result?.outputTruncation, undefined);
  assert.equal(result?.stderrTruncation, undefined);
});

test("each accepted help reply starts one new actionable-help run in the same generation", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner, now: () => 100 });
  const helpWaiting: string[] = [];
  manager.subscribeEvents((event) => {
    if (event.type === "help_waiting") helpWaiting.push(event.report.reportId);
  });

  await manager.enqueue(requests(1), profiles, defaults);
  const child = runner.sessions[0];
  assert.ok(child);
  const first = { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, cost: 1, turns: 1 };
  const second = { input: 5, output: 6, cacheRead: 7, cacheWrite: 8, cost: 2, turns: 2 };
  const third = { input: 9, output: 10, cacheRead: 11, cacheWrite: 12, cost: 3, turns: 3 };

  await manager.send("job-1", "Preserved normal follow-up");
  child.emit({ type: "report", reportId: "help-a", kind: "help_request", message: "Question A", timestamp: 101 });
  child.emit({ type: "report", reportId: "help-a2", kind: "help_request", message: "Extra question A2", timestamp: 102 });
  child.emit({ type: "settled", result: { output: "paused one", stderr: "", usage: first, malformedEventCount: 0 } });
  await flush();

  assert.equal(manager.get("job-1")?.generation.number, 1);
  assert.equal(manager.get("job-1")?.generation.state, "waiting_for_parent");
  assert.equal(manager.get("job-1")?.pendingHelpReportId, "help-a");
  assert.equal(manager.get("job-1")?.queuedFollowUp, true);
  assert.deepEqual(helpWaiting, ["help-a"]);

  await manager.send("job-1", "Answer A");
  await flush();
  assert.equal(manager.get("job-1")?.generation.state, "running");
  assert.equal(manager.get("job-1")?.pendingHelpReportId, undefined);
  assert.deepEqual(helpWaiting, ["help-a"]);

  child.emit({ type: "report", reportId: "help-b", kind: "help_request", message: "Question B", timestamp: 103 });
  child.emit({ type: "settled", result: { output: "paused two", stderr: "", usage: second, malformedEventCount: 0 } });
  await flush();

  assert.equal(manager.get("job-1")?.generation.number, 1);
  assert.equal(manager.get("job-1")?.generation.state, "waiting_for_parent");
  assert.equal(manager.get("job-1")?.pendingHelpReportId, "help-b");
  assert.equal(manager.get("job-1")?.queuedFollowUp, true);
  assert.deepEqual(helpWaiting, ["help-a", "help-b"]);

  await manager.send("job-1", "Answer B");
  await flush();
  child.emit({ type: "settled", result: { output: "complete", stderr: "", usage: third, malformedEventCount: 0 } });
  await flush();

  assert.equal(manager.get("job-1")?.generation.number, 1);
  assert.equal(manager.get("job-1")?.generation.state, "completed");
  assert.equal(manager.get("job-1")?.queuedFollowUp, true);
  assert.deepEqual(manager.get("job-1")?.generation.usage, {
    input: 15, output: 18, cacheRead: 21, cacheWrite: 24, cost: 6, turns: 6,
  });
  assert.deepEqual(child.prompts, ["Task 1", "Answer A", "Answer B"]);
  assert.deepEqual(helpWaiting, ["help-a", "help-b"]);
  assert.deepEqual(manager.readInbox("job-1").map((report) => report.reportId), ["help-a", "help-a2", "help-b"]);
});

test("help reply resumes the same generation after prompt acceptance for follow-up and redirect", async () => {
  for (const delivery of ["follow_up", "redirect"] as const) {
    const runner = new ControlledSessionRunner();
    const manager = new SubagentManager({ runner, now: () => 100 });

    await manager.enqueue(requests(1), profiles, defaults);
    const child = runner.sessions[0];
    assert.ok(child);
    child.emit({ type: "report", reportId: "need-guidance", kind: "help_request", message: "Which API should I use?", timestamp: 101 });
    child.emit({
      type: "settled",
      result: {
        output: "stopped for help",
        stderr: "",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
        malformedEventCount: 0,
      },
    });
    await flush();

    await manager.send("job-1", "Use the stable API", delivery);
    await flush();

    const session = manager.get("job-1");
    assert.equal(session?.generation.number, 1);
    assert.equal(session?.generation.state, "running");
    assert.equal(session?.generation.resultState, "none");
    assert.equal(session?.pendingHelpReportId, undefined);
    assert.equal(session?.errorMessage, undefined);
    assert.deepEqual(child.prompts, ["Task 1", "Use the stable API"]);
    assert.deepEqual(child.steers, []);
  }
});

test("help reply rejection keeps pending help waiting and permits a retry", async () => {
  const runner = new HelpReplyRejectOnceRunner();
  const manager = new SubagentManager({ runner, now: () => 100 });

  await manager.enqueue(requests(1), profiles, defaults);
  const child = runner.sessions[0];
  assert.ok(child);
  child.emit({ type: "report", reportId: "need-guidance", kind: "help_request", message: "Which API should I use?", timestamp: 101 });
  child.emit({
    type: "settled",
    result: {
      output: "stopped for help",
      stderr: "",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
      malformedEventCount: 0,
    },
  });
  await flush();

  await manager.send("job-1", "Parent answer");
  await flush();

  assert.equal(manager.get("job-1")?.generation.state, "waiting_for_parent");
  assert.equal(manager.get("job-1")?.pendingHelpReportId, "need-guidance");
  assert.equal(manager.get("job-1")?.errorMessage, undefined);

  await manager.send("job-1", "Parent answer");
  await flush();

  assert.equal(manager.get("job-1")?.generation.number, 1);
  assert.equal(manager.get("job-1")?.generation.state, "running");
  assert.equal(manager.get("job-1")?.pendingHelpReportId, undefined);
  assert.deepEqual(child.prompts, ["Task 1", "Parent answer", "Parent answer"]);
});

test("duplicate help request IDs emit one report and one waiting event while leaving queued follow-up work out of the reply", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner, now: () => 100 });
  const events: unknown[] = [];
  manager.subscribeEvents((event) => events.push(event));

  await manager.enqueue(requests(1), profiles, defaults);
  await manager.send("job-1", "Ordinary follow-up");
  const child = runner.sessions[0];
  assert.ok(child);
  child.emit({ type: "report", reportId: "need-guidance", kind: "help_request", message: "First question", timestamp: 101 });
  child.emit({ type: "report", reportId: "need-guidance", kind: "help_request", message: "Duplicate question", timestamp: 102 });
  child.emit({
    type: "settled",
    result: {
      output: "stopped for help",
      stderr: "",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
      malformedEventCount: 0,
    },
  });
  await flush();

  assert.deepEqual(manager.get("job-1")?.reports, [
    { sessionId: "job-1", generation: 1, reportId: "need-guidance", kind: "help_request", message: "First question", timestamp: 101 },
  ]);
  assert.deepEqual(events, [
    { type: "report_added", report: { sessionId: "job-1", generation: 1, reportId: "need-guidance", kind: "help_request", message: "First question", timestamp: 101 } },
    { type: "help_waiting", report: { sessionId: "job-1", generation: 1, reportId: "need-guidance", kind: "help_request", message: "First question", timestamp: 101 } },
  ]);

  await manager.send("job-1", "Parent answer");
  await flush();
  assert.deepEqual(child.prompts, ["Task 1", "Parent answer"]);
});

test("cancelled help request does not pause a later follow-up generation", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner, now: () => 100 });

  await manager.enqueue(requests(1), profiles, defaults);
  await manager.send("job-1", "Ordinary follow-up");
  const child = runner.sessions[0];
  assert.ok(child);
  child.emit({ type: "report", reportId: "need-guidance", kind: "help_request", message: "Which API should I use?", timestamp: 101 });
  await manager.cancel("job-1");
  child.emit({
    type: "settled",
    result: {
      output: "cancelled before help",
      stderr: "",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
      malformedEventCount: 0,
    },
  });
  await flush();

  manager.collect("job-1");
  await flush();
  child.emit({
    type: "settled",
    result: {
      output: "ordinary follow-up complete",
      stderr: "",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
      malformedEventCount: 0,
    },
  });
  await flush();

  assert.equal(manager.get("job-1")?.generation.number, 2);
  assert.equal(manager.get("job-1")?.generation.state, "completed");
  assert.equal(manager.get("job-1")?.pendingHelpReportId, undefined);
  assert.deepEqual(child.prompts, ["Task 1", "Ordinary follow-up"]);
});

test("synchronous settled help reply clears only the answered pending help", async () => {
  const runner = new SynchronousHelpReplyRunner(false);
  const manager = new SubagentManager({ runner, now: () => 100 });

  await manager.enqueue(requests(1), profiles, defaults);
  const child = runner.sessions[0];
  assert.ok(child);
  child.emit({ type: "report", reportId: "old-help", kind: "help_request", message: "Old question", timestamp: 101 });
  child.emit({
    type: "settled",
    result: {
      output: "stopped for help",
      stderr: "",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
      malformedEventCount: 0,
    },
  });
  await flush();

  await manager.send("job-1", "Parent answer");
  await flush();

  const session = manager.get("job-1");
  assert.equal(session?.generation.state, "completed");
  assert.equal(session?.generation.resultState, "ready");
  assert.equal(session?.pendingHelpReportId, undefined);
  assert.equal(session?.pendingHelpQuestion, undefined);
});

test("resumed settlement before prompt acknowledgement clears an obsolete abort diagnostic", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  await manager.enqueue(requests(1), profiles, defaults);
  const child = runner.sessions[0]!;
  const prompt = child.prompt.bind(child);
  let acknowledge!: () => void;
  const pending = new Promise<void>((resolve) => { acknowledge = resolve; });
  child.prompt = (message) => prompt(message).then(() => pending);
  child.abort = async () => { throw new Error("Child rejected abort"); };
  child.emit({ type: "report", kind: "help_request", reportId: "A", message: "Question A", timestamp: 101 });
  child.emit({ type: "settled", result: sendResult });
  await manager.send("job-1", "Answer A");
  await assert.rejects(manager.cancel("job-1"), /Child rejected abort/);
  assert.equal(manager.get("job-1")?.errorMessage, "Child rejected abort");

  child.emit({ type: "settled", result: sendResult });
  assert.equal(manager.get("job-1")?.generation.state, "completed");
  assert.equal(manager.get("job-1")?.errorMessage, undefined);
  acknowledge();
  await flush();
  assert.equal(manager.get("job-1")?.errorMessage, undefined);
});

test("synchronous later help after a reply becomes the next pending question", async () => {
  const runner = new SynchronousHelpReplyRunner(true);
  const manager = new SubagentManager({ runner, now: () => 100 });

  await manager.enqueue(requests(1), profiles, defaults);
  const child = runner.sessions[0];
  assert.ok(child);
  child.emit({ type: "report", reportId: "old-help", kind: "help_request", message: "Old question", timestamp: 101 });
  child.emit({
    type: "settled",
    result: {
      output: "stopped for help",
      stderr: "",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
      malformedEventCount: 0,
    },
  });
  await flush();

  await manager.send("job-1", "Parent answer");
  await flush();

  const session = manager.get("job-1");
  assert.equal(session?.generation.state, "waiting_for_parent");
  assert.equal(session?.generation.resultState, "none");
  assert.equal(session?.pendingHelpReportId, "new-help");
  assert.equal(session?.pendingHelpQuestion, "A new question");
  assert.deepEqual(manager.readInbox("job-1").map((report) => report.reportId), ["old-help", "new-help"]);
});

for (const pressure of ["item", "byte"]) {
  test(`inbox pressure evicts old reports with the active help ID (${pressure})`, async () => {
    const runner = new ControlledSessionRunner();
    const manager = new SubagentManager({ runner });
    await manager.enqueue(requests(1), profiles, defaults);
    const child = runner.sessions[0]!;
    const message = (generation: number) => pressure === "item"
      ? `Question ${generation}`
      : `Question ${generation}`.padEnd(REPORT_MAX_BYTES, "x");
    const generations = 2 + (pressure === "item" ? REPORT_INBOX_MAX_ITEMS : Math.floor(REPORT_INBOX_MAX_BYTES / REPORT_MAX_BYTES));
    const assertBounded = () => {
      const snapshot = manager.get("job-1")!;
      assert.ok(snapshot.reports.length <= REPORT_INBOX_MAX_ITEMS, `item bound in generation ${snapshot.generation.number}`);
      assert.ok(snapshot.reportBytes <= REPORT_INBOX_MAX_BYTES, `byte bound in generation ${snapshot.generation.number}`);
      assert.equal(snapshot.reportBytes, retainedReportBytes(snapshot.reports));
      return snapshot;
    };

    for (let generation = 1; generation <= generations; generation += 1) {
      child.emit({ type: "report", kind: "help_request", reportId: " reused help ID ", message: message(generation), timestamp: generation });
      assertBounded();
      child.emit({ type: "settled", result: sendResult });
      const waiting = assertBounded();
      assert.equal(waiting.generation.number, generation);
      assert.equal(waiting.pendingHelpQuestion, message(generation));
      if (generation === generations) break;
      await manager.send("job-1", "Parent answer");
      child.emit({ type: "settled", result: sendResult });
      manager.discard("job-1");
      await manager.send("job-1", "Next generation");
    }

    const snapshot = assertBounded();
    const reports = manager.readInbox("job-1");
    assert.equal(snapshot.omittedReports, generations - reports.length);
    assert.ok(!reports.some((report) => report.message === message(1)));
    assert.ok(reports.every((report) => report.reportId === snapshot.pendingHelpReportId));
    assert.equal(reports.at(-1)?.message, message(generations));
    assert.equal(manager.get("job-1")?.pendingHelpQuestion, message(generations));
  });
}

test("inbox pressure protects only the selected record if its ID ages out of dedupe", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  await manager.enqueue(requests(1), profiles, defaults);
  const child = runner.sessions[0]!;
  const reportId = "h".repeat(REPORT_ID_MAX_BYTES);
  child.emit({ type: "report", kind: "help_request", reportId, message: "Selected question", timestamp: 0 });
  for (let cycle = 1; cycle <= 1 + Math.floor(REPORT_INBOX_MAX_BYTES / REPORT_MAX_BYTES); cycle += 1) {
    for (let index = 0; index < Math.ceil(REPORT_DEDUPE_MAX_BYTES / REPORT_ID_MAX_BYTES); index += 1) {
      child.emit({ type: "report", kind: "progress", reportId: `${index}`.padEnd(REPORT_ID_MAX_BYTES, "p"), message: "progress", timestamp: cycle });
    }
    child.emit({ type: "report", kind: "help_request", reportId, message: "x".repeat(REPORT_MAX_BYTES), timestamp: cycle });
    assert.ok(manager.get("job-1")!.reportBytes <= REPORT_INBOX_MAX_BYTES);
  }
  child.emit({ type: "settled", result: sendResult });
  assert.equal(manager.get("job-1")?.pendingHelpQuestion, "Selected question");
  const reports = manager.readInbox("job-1");
  assert.equal(reports[0]?.message, "Selected question");
  assert.ok(reports.some((report) => report.reportId === reportId && report.timestamp > 0));
});

test("help-only inbox evicts inactive help reports within its byte limit", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });

  await manager.enqueue(requests(1), profiles, defaults);
  const child = runner.sessions[0];
  assert.ok(child);
  for (let index = 1; index <= 13; index += 1) {
    child.emit({ type: "report", reportId: `help-${index}`, kind: "help_request", message: "h".repeat(REPORT_MAX_BYTES), timestamp: index });
  }

  const session = manager.get("job-1");
  assert.ok((session?.reportBytes ?? Infinity) <= REPORT_INBOX_MAX_BYTES);
  assert.equal(session?.omittedReports, 1);
  assert.deepEqual(session?.reports.map((report) => report.reportId), [
    "help-1",
    ...Array.from({ length: 11 }, (_, index) => `help-${index + 3}`),
  ]);
});

test("mixed help inbox protects the pending and active help while evicting inactive help", async () => {
  const runner = new HelpReplyReportsThenRejectsRunner();
  const manager = new SubagentManager({ runner, now: () => 100 });

  await manager.enqueue(requests(1), profiles, defaults);
  const child = runner.sessions[0];
  assert.ok(child);
  for (let index = 1; index <= 12; index += 1) {
    child.emit({
      type: "report",
      reportId: `help-${index}`,
      kind: "help_request",
      message: "h".repeat(REPORT_MAX_BYTES),
      timestamp: index,
    });
  }
  child.emit({
    type: "settled",
    result: {
      output: "stopped for help",
      stderr: "",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
      malformedEventCount: 0,
    },
  });
  await flush();

  await manager.send("job-1", "Parent answer");
  await flush();

  const session = manager.get("job-1");
  assert.equal(session?.generation.state, "waiting_for_parent");
  assert.equal(session?.pendingHelpReportId, "help-1");
  assert.ok((session?.reportBytes ?? Infinity) <= REPORT_INBOX_MAX_BYTES);
  assert.equal(session?.omittedReports, 1);
  assert.deepEqual(session?.reports.map((report) => report.reportId), [
    "help-1",
    ...Array.from({ length: 10 }, (_, index) => `help-${index + 3}`),
    "new-help",
  ]);
});

test("queued normal follow-up runs after the resumed generation result is released", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner, now: () => 100 });

  await manager.enqueue(requests(1), profiles, defaults);
  await manager.send("job-1", "Normal follow-up");
  const child = runner.sessions[0];
  assert.ok(child);
  child.emit({ type: "report", reportId: "need-guidance", kind: "help_request", message: "Which API?", timestamp: 101 });
  child.emit({
    type: "settled",
    result: {
      output: "stopped for help",
      stderr: "",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
      malformedEventCount: 0,
    },
  });
  await flush();

  await manager.send("job-1", "Parent answer");
  child.emit({
    type: "settled",
    result: {
      output: "resumed result",
      stderr: "",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 2 },
      malformedEventCount: 0,
    },
  });
  await flush();
  manager.collect("job-1");
  await flush();

  assert.equal(manager.get("job-1")?.generation.number, 2);
  assert.equal(manager.get("job-1")?.generation.state, "running");
  assert.deepEqual(child.prompts, ["Task 1", "Parent answer", "Normal follow-up"]);
});

test("orderly close from help waiting cancels work and clears answerable help", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner, now: () => 100 });

  await manager.enqueue(requests(1), profiles, defaults);
  const child = runner.sessions[0];
  assert.ok(child);
  child.emit({ type: "report", reportId: "need-guidance", kind: "help_request", message: "Which API?", timestamp: 101 });
  child.emit({
    type: "settled",
    result: {
      output: "stopped for help",
      stderr: "",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
      malformedEventCount: 0,
    },
  });
  await flush();

  const closed = await manager.close("job-1");
  assert.equal(closed.state, "closed");
  assert.equal(closed.generation.state, "cancelled");
  assert.equal(closed.pendingHelpReportId, undefined);
  assert.equal(closed.pendingHelpQuestion, undefined);
});

test("unexpected close from help waiting fails work and clears answerable help", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner, now: () => 100 });

  await manager.enqueue(requests(1), profiles, defaults);
  const child = runner.sessions[0];
  assert.ok(child);
  child.emit({ type: "report", reportId: "need-guidance", kind: "help_request", message: "Which API?", timestamp: 101 });
  child.emit({
    type: "settled",
    result: {
      output: "stopped for help",
      stderr: "",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
      malformedEventCount: 0,
    },
  });
  await flush();
  child.exit({ exitCode: 1, expected: false, error: "child lost", stderr: "" });
  await flush();

  const session = manager.get("job-1");
  assert.equal(session?.state, "failed");
  assert.equal(session?.generation.state, "failed");
  assert.equal(session?.pendingHelpReportId, undefined);
  assert.equal(session?.pendingHelpQuestion, undefined);
  await assert.rejects(manager.send("job-1", "Parent answer"), rejectionKind("session_state"));
});

test("waitFor validates empty, duplicate, and unknown IDs before creating wait resources", async () => {
  const runner = new ControlledSessionRunner();
  const timerDelays: number[] = [];
  const manager = new SubagentManager({
    runner,
    setTimer: (_callback, delay) => {
      timerDelays.push(delay);
      return delay;
    },
    clearTimer: () => {},
  });
  await manager.enqueue(requests(1), profiles, defaults);
  let subscribeCalls = 0;
  const subscribe = manager.subscribe.bind(manager);
  manager.subscribe = (listener) => {
    subscribeCalls += 1;
    return subscribe(listener);
  };

  await assert.rejects(manager.waitFor({ ids: [], until: "all", timeoutMs: 1_000 }), rejectionKind("invalid_wait"));
  await assert.rejects(manager.waitFor({ ids: ["job-1", "job-1"], until: "all", timeoutMs: 1_000 }), rejectionKind("duplicate_wait_id"));
  await assert.rejects(manager.waitFor({ ids: ["missing"], until: "all", timeoutMs: 1_000 }), rejectionKind("unknown_session"));
  assert.deepEqual(timerDelays, []);
  assert.equal(subscribeCalls, 0);
});

test("waitFor immediately returns bounded terminal work status without consuming ready work", async () => {
  let now = 250;
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner, now: () => now });
  await manager.enqueue(requests(1), profiles, defaults);
  await manager.send("job-1", "Queued follow-up");
  runner.sessions[0]?.emit({
    type: "report",
    reportId: "progress",
    kind: "progress",
    message: "Unread progress",
    timestamp: 260,
  });
  runner.sessions[0]?.emit({
    type: "settled",
    result: {
      output: "private completed output",
      stderr: "private stderr",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
      malformedEventCount: 0,
    },
  });
  await flush();
  now = 400;

  const result = await manager.waitFor({ ids: ["job-1"], until: "all", timeoutMs: 15_000 });

  assert.deepEqual(result, {
    operation: "wait",
    outcome: "completed",
    until: "all",
    timeoutMs: 15_000,
    elapsedMs: 0,
    jobs: [{
      id: "job-1",
      generation: 1,
      state: "completed",
      resultReady: true,
      queuedFollowUp: true,
      blockedByResult: true,
    }],
  });
  assert.equal(JSON.stringify(result).includes("private"), false);
  assert.equal(manager.get("job-1")?.generation.resultState, "ready");
  assert.deepEqual(manager.get("job-1")?.reports.map((report) => report.reportId), ["progress"]);
  assert.deepEqual(runner.sessions[0]?.prompts, ["Task 1"]);
  assert.equal(runner.sessions[0]?.abortCalls, 0);
  assert.equal(runner.sessions[0]?.closeCalls, 0);
});

test("waitFor any completes when one requested generation waits for its parent", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  await manager.enqueue(requests(2), profiles, defaults);

  const waiting = manager.waitFor({ ids: ["job-1", "job-2"], until: "any", timeoutMs: 30_000 });
  runner.sessions[1]?.emit({ type: "report", reportId: "need-help", kind: "help_request", message: "Need input", timestamp: 1 });
  runner.sessions[1]?.emit({
    type: "settled",
    result: {
      output: "paused",
      stderr: "",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
      malformedEventCount: 0,
    },
  });

  const result = await waiting;
  assert.equal(result.outcome, "completed");
  assert.deepEqual(result.jobs, [
    { id: "job-1", generation: 1, state: "running", resultReady: false, queuedFollowUp: false, blockedByResult: false },
    { id: "job-2", generation: 1, state: "waiting_for_parent", resultReady: false, queuedFollowUp: false, blockedByResult: false },
  ]);
  assert.equal(runner.sessions[0]?.abortCalls, 0);
  assert.equal(runner.sessions[1]?.abortCalls, 0);
});

test("waitFor all waits until every requested generation is terminal or waiting", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  await manager.enqueue(requests(2), profiles, defaults);

  let resolved = false;
  const waiting = manager.waitFor({ ids: ["job-2", "job-1"], until: "all", timeoutMs: 30_000 });
  void waiting.then(() => { resolved = true; });
  runner.sessions[0]?.emit({ type: "report", reportId: "need-help", kind: "help_request", message: "Need input", timestamp: 1 });
  runner.sessions[0]?.emit({
    type: "settled",
    result: {
      output: "paused",
      stderr: "",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
      malformedEventCount: 0,
    },
  });
  await flush();
  assert.equal(resolved, false);

  runner.sessions[1]?.emit({
    type: "settled",
    result: {
      output: "done",
      stderr: "",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
      malformedEventCount: 0,
    },
  });
  const result = await waiting;
  assert.deepEqual(result.jobs, [
    { id: "job-2", generation: 1, state: "completed", resultReady: true, queuedFollowUp: false, blockedByResult: false },
    { id: "job-1", generation: 1, state: "waiting_for_parent", resultReady: false, queuedFollowUp: false, blockedByResult: false },
  ]);
});

test("waitFor times out with current queued follow-up facts and removes its subscription once", async () => {
  const clock = new WaitClock();
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({
    runner,
    now: () => clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  await manager.enqueue(requests(1), profiles, defaults);
  let activeSubscriptions = 0;
  const subscribe = manager.subscribe.bind(manager);
  manager.subscribe = (listener) => {
    activeSubscriptions += 1;
    const unsubscribe = subscribe(listener);
    let removed = false;
    return () => {
      if (removed) return;
      removed = true;
      activeSubscriptions -= 1;
      unsubscribe();
    };
  };

  await manager.send("job-1", "Queued after timeout");
  const waiting = manager.waitFor({ ids: ["job-1"], until: "all", timeoutMs: 15_000 });
  assert.deepEqual([...clock.timers.values()].map(({ delay }) => delay), [15_000]);
  assert.equal(activeSubscriptions, 1);
  clock.fire();
  const result = await waiting;

  assert.deepEqual(result, {
    operation: "wait",
    outcome: "timed_out",
    until: "all",
    timeoutMs: 15_000,
    elapsedMs: 15_000,
    jobs: [{
      id: "job-1",
      generation: 1,
      state: "running",
      resultReady: false,
      queuedFollowUp: true,
      blockedByResult: false,
    }],
  });
  assert.equal(clock.timers.size, 0);
  assert.deepEqual(clock.cleared, [1]);
  assert.equal(activeSubscriptions, 0);
  assert.equal(runner.sessions[0]?.abortCalls, 0);
});

test("waitFor aborts without controlling work and removes every resource once", async () => {
  const clock = new WaitClock();
  const signal = new TrackedAbortSignal();
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({
    runner,
    now: () => clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  await manager.enqueue(requests(1), profiles, defaults);
  let activeSubscriptions = 0;
  const subscribe = manager.subscribe.bind(manager);
  manager.subscribe = (listener) => {
    activeSubscriptions += 1;
    const unsubscribe = subscribe(listener);
    let removed = false;
    return () => {
      if (removed) return;
      removed = true;
      activeSubscriptions -= 1;
      unsubscribe();
    };
  };

  const waiting = manager.waitFor({
    ids: ["job-1"],
    until: "all",
    timeoutMs: 30_000,
    signal: signal as unknown as AbortSignal,
  });
  clock.now = 25;
  signal.abort();
  const result = await waiting;

  assert.equal(result.outcome, "aborted");
  assert.equal(result.elapsedMs, 25);
  assert.deepEqual(result.jobs, [{
    id: "job-1", generation: 1, state: "running", resultReady: false, queuedFollowUp: false, blockedByResult: false,
  }]);
  assert.equal(signal.addCalls, 1);
  assert.equal(signal.removeCalls, 1);
  assert.deepEqual(clock.cleared, [1]);
  assert.equal(clock.timers.size, 0);
  assert.equal(activeSubscriptions, 0);
  assert.equal(runner.sessions[0]?.abortCalls, 0);
  assert.equal(runner.sessions[0]?.closeCalls, 0);
});

test("waitFor returns immediately for an already-aborted signal without adding wait resources", async () => {
  const clock = new WaitClock();
  const signal = new TrackedAbortSignal();
  signal.abort();
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({
    runner,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  await manager.enqueue(requests(1), profiles, defaults);
  let activeSubscriptions = 0;
  const subscribe = manager.subscribe.bind(manager);
  manager.subscribe = (listener) => {
    activeSubscriptions += 1;
    const unsubscribe = subscribe(listener);
    return () => {
      activeSubscriptions -= 1;
      unsubscribe();
    };
  };

  const result = await manager.waitFor({
    ids: ["job-1"],
    until: "all",
    timeoutMs: 100,
    signal: signal as unknown as AbortSignal,
  });

  assert.equal(result.outcome, "aborted");
  assert.equal(activeSubscriptions, 0);
  assert.equal(signal.addCalls, 0);
  assert.equal(signal.removeCalls, 0);
  assert.equal(clock.timers.size, 0);
  assert.deepEqual(clock.cleared, []);
  assert.deepEqual(runner.sessions[0]?.prompts, ["Task 1"]);
  assert.equal(runner.sessions[0]?.abortCalls, 0);
  assert.equal(runner.sessions[0]?.closeCalls, 0);
});

test("waitFor treats failed and cancelled generations as satisfied without controlling them", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  await manager.enqueue(requests(2), profiles, defaults);

  runner.sessions[0]?.exit({ exitCode: 1, expected: false, error: "child failed", stderr: "" });
  await manager.cancel("job-2");
  runner.sessions[1]?.emit({
    type: "settled",
    result: {
      output: "cancelled output",
      stderr: "",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
      malformedEventCount: 0,
    },
  });
  await flush();

  const controlsBeforeWait = runner.sessions.map(({ abortCalls, closeCalls, prompts }) => ({
    abortCalls,
    closeCalls,
    prompts: [...prompts],
  }));
  const result = await manager.waitFor({ ids: ["job-2", "job-1"], until: "all", timeoutMs: 100 });

  assert.deepEqual(result.jobs, [
    { id: "job-2", generation: 1, state: "cancelled", resultReady: true, queuedFollowUp: false, blockedByResult: false },
    { id: "job-1", generation: 1, state: "failed", resultReady: true, queuedFollowUp: false, blockedByResult: false },
  ]);
  assert.deepEqual(
    runner.sessions.map(({ abortCalls, closeCalls, prompts }) => ({ abortCalls, closeCalls, prompts })),
    controlsBeforeWait,
  );
});

test("waitFor completion cleans resources once and ignores stale timeout and abort callbacks", async () => {
  const clock = new WaitClock();
  const signal = new TrackedAbortSignal();
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({
    runner,
    now: () => clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  await manager.enqueue(requests(1), profiles, defaults);
  let activeSubscriptions = 0;
  const subscribe = manager.subscribe.bind(manager);
  manager.subscribe = (listener) => {
    activeSubscriptions += 1;
    const unsubscribe = subscribe(listener);
    let removed = false;
    return () => {
      if (removed) return;
      removed = true;
      activeSubscriptions -= 1;
      unsubscribe();
    };
  };

  const waiting = manager.waitFor({
    ids: ["job-1"],
    until: "all",
    timeoutMs: 100,
    signal: signal as unknown as AbortSignal,
  });
  const timeoutCallback = [...clock.timers.values()][0]?.callback;
  assert.ok(timeoutCallback);
  runner.sessions[0]?.emit({
    type: "settled",
    result: {
      output: "done",
      stderr: "",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
      malformedEventCount: 0,
    },
  });
  const result = await waiting;
  timeoutCallback();
  signal.fireStaleAbort();

  assert.equal(result.outcome, "completed");
  assert.equal(activeSubscriptions, 0);
  assert.deepEqual(clock.cleared, [1]);
  assert.equal(clock.timers.size, 0);
  assert.equal(signal.addCalls, 1);
  assert.equal(signal.removeCalls, 1);
  assert.deepEqual(runner.sessions[0]?.prompts, ["Task 1"]);
  assert.equal(runner.sessions[0]?.abortCalls, 0);
  assert.equal(runner.sessions[0]?.closeCalls, 0);
});

test("waitFor cleans up when its timer callback runs synchronously", async () => {
  const runner = new ControlledSessionRunner();
  let timerCalls = 0;
  let clearCalls = 0;
  const manager = new SubagentManager({
    runner,
    setTimer: (callback) => {
      timerCalls += 1;
      callback();
      return "synchronous timer";
    },
    clearTimer: () => { clearCalls += 1; },
  });
  await manager.enqueue(requests(1), profiles, defaults);
  let activeSubscriptions = 0;
  const subscribe = manager.subscribe.bind(manager);
  manager.subscribe = (listener) => {
    activeSubscriptions += 1;
    const unsubscribe = subscribe(listener);
    return () => {
      activeSubscriptions -= 1;
      unsubscribe();
    };
  };

  const result = await manager.waitFor({ ids: ["job-1"], until: "all", timeoutMs: 100 });

  assert.equal(result.outcome, "timed_out");
  assert.equal(timerCalls, 1);
  assert.equal(clearCalls, 1);
  assert.equal(activeSubscriptions, 0);
  assert.deepEqual(runner.sessions[0]?.prompts, ["Task 1"]);
  assert.equal(runner.sessions[0]?.abortCalls, 0);
  assert.equal(runner.sessions[0]?.closeCalls, 0);
});

test("waitFor leaves a queued follow-up and unread report deliverable after completion", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  await manager.enqueue(requests(1), profiles, defaults);
  await manager.send("job-1", "Follow-up after wait");
  runner.sessions[0]?.emit({ type: "report", reportId: "progress", kind: "progress", message: "Unread", timestamp: 1 });
  runner.sessions[0]?.emit({
    type: "settled",
    result: {
      output: "ready result",
      stderr: "",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
      malformedEventCount: 0,
    },
  });

  const result = await manager.waitFor({ ids: ["job-1"], until: "all", timeoutMs: 100 });

  assert.deepEqual(result.jobs, [{
    id: "job-1",
    generation: 1,
    state: "completed",
    resultReady: true,
    queuedFollowUp: true,
    blockedByResult: true,
  }]);
  assert.equal(manager.get("job-1")?.generation.resultState, "ready");
  assert.deepEqual(manager.get("job-1")?.reports.map((report) => report.reportId), ["progress"]);
  assert.deepEqual(runner.sessions[0]?.prompts, ["Task 1"]);
  assert.equal(runner.sessions[0]?.abortCalls, 0);
  assert.equal(runner.sessions[0]?.closeCalls, 0);

  manager.collect("job-1");
  await flush();
  assert.deepEqual(runner.sessions[0]?.prompts, ["Task 1", "Follow-up after wait"]);
});

test("waitFor returns the completed notification snapshot after an earlier subscriber starts a follow-up", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  await manager.enqueue(requests(1), profiles, defaults);
  await manager.send("job-1", "Follow-up started by subscriber");
  let collected = false;
  manager.subscribe((sessions) => {
    if (collected || sessions[0]?.generation.state !== "completed") return;
    collected = true;
    manager.collect("job-1");
  });

  const waiting = manager.waitFor({ ids: ["job-1"], until: "all", timeoutMs: 100 });
  runner.sessions[0]?.emit({
    type: "settled",
    result: {
      output: "completed generation",
      stderr: "",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
      malformedEventCount: 0,
    },
  });
  const result = await waiting;

  assert.equal(collected, true);
  assert.deepEqual(result.jobs, [{
    id: "job-1",
    generation: 1,
    state: "completed",
    resultReady: true,
    queuedFollowUp: true,
    blockedByResult: true,
  }]);
  assert.equal(manager.get("job-1")?.generation.state, "running");
  assert.deepEqual(runner.sessions[0]?.prompts, ["Task 1", "Follow-up started by subscriber"]);
  assert.equal(runner.sessions[0]?.abortCalls, 0);
  assert.equal(runner.sessions[0]?.closeCalls, 0);
});

test("waitFor returns the waiting notification snapshot after an earlier subscriber answers help", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  await manager.enqueue(requests(1), profiles, defaults);
  let answered = false;
  manager.subscribe((sessions) => {
    if (answered || sessions[0]?.generation.state !== "waiting_for_parent") return;
    answered = true;
    void manager.send("job-1", "Parent answer");
  });

  const waiting = manager.waitFor({ ids: ["job-1"], until: "all", timeoutMs: 100 });
  runner.sessions[0]?.emit({ type: "report", reportId: "need-help", kind: "help_request", message: "Need help", timestamp: 1 });
  runner.sessions[0]?.emit({
    type: "settled",
    result: {
      output: "paused",
      stderr: "",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
      malformedEventCount: 0,
    },
  });
  const result = await waiting;

  assert.equal(answered, true);
  assert.deepEqual(result.jobs, [{
    id: "job-1",
    generation: 1,
    state: "waiting_for_parent",
    resultReady: false,
    queuedFollowUp: false,
    blockedByResult: false,
  }]);
  assert.equal(manager.get("job-1")?.generation.state, "running");
  assert.deepEqual(manager.get("job-1")?.reports.map((report) => report.reportId), ["need-help"]);
  assert.deepEqual(runner.sessions[0]?.prompts, ["Task 1", "Parent answer"]);
  assert.equal(runner.sessions[0]?.abortCalls, 0);
  assert.equal(runner.sessions[0]?.closeCalls, 0);
});

test("invalid enqueue batches preserve IDs, sessions, and unopened writable work", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  const writable = { ...requests(1)[0]!, writeAccess: true };

  await assert.rejects(
    manager.enqueue([writable, { ...requests(1)[0]!, agent: "missing-profile" }], profiles, defaults),
    /Unknown agent profile/u,
  );
  await assert.rejects(
    manager.enqueue([writable, { ...requests(1)[0]!, model: " invalid-model" }], profiles, defaults),
    /Model must be a non-empty trimmed string/u,
  );

  assert.deepEqual(manager.list(), []);
  assert.deepEqual(runner.openCalls, []);
  assert.deepEqual(runner.sessions, []);

  const [valid] = await manager.enqueue(requests(1), profiles, defaults);
  assert.equal(valid?.id, "job-1");
  assert.equal(runner.openCalls.length, 1);
  assert.equal(runner.sessions.length, 1);
});

test("throwing snapshot listeners leave later listeners, queue pumping, and wait cleanup intact", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  let activeSubscriptions = 0;
  const subscribe = manager.subscribe.bind(manager);
  manager.subscribe = (listener) => {
    activeSubscriptions += 1;
    const unsubscribe = subscribe(listener);
    return () => {
      activeSubscriptions -= 1;
      unsubscribe();
    };
  };
  let laterNotifications = 0;
  manager.subscribe(() => {
    throw new Error("snapshot listener failed");
  });
  manager.subscribe(() => {
    laterNotifications += 1;
  });

  await manager.enqueue(requests(5), profiles, defaults);
  const waiting = manager.waitFor({ ids: ["job-1"], until: "all", timeoutMs: 15_000 });
  runner.sessions[0]?.emit({
    type: "settled",
    result: {
      output: "done",
      stderr: "",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 },
      malformedEventCount: 0,
    },
  });
  const result = await waiting;

  assert.ok(laterNotifications > 1);
  assert.deepEqual(result.jobs, [{
    id: "job-1", generation: 1, state: "completed", resultReady: true, queuedFollowUp: false, blockedByResult: false,
  }]);
  assert.deepEqual(runner.sessions[4]?.prompts, ["Task 5"]);
  assert.equal(activeSubscriptions, 2);
});

test("snapshot APIs return independent structured clones", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  const observedTasks: string[] = [];
  manager.subscribe((sessions) => {
    if (sessions[0]) sessions[0].request.task = "mutated by a listener";
  });
  manager.subscribe((sessions) => observedTasks.push(sessions[0]?.request.task ?? "empty"));

  const [created] = await manager.enqueue(requests(1), profiles, defaults);
  assert.ok(created);
  const listed = manager.list();
  const fetched = manager.get(created.id);
  assert.ok(listed[0] && fetched);

  created.request.task = "mutated created";
  listed[0].profile.name = "mutated listed";
  fetched.generation.state = "failed";

  assert.equal(manager.get(created.id)?.request.task, "Task 1");
  assert.equal(manager.get(created.id)?.profile.name, "reviewer");
  assert.equal(manager.get(created.id)?.generation.state, "running");
  assert.equal(observedTasks.at(-1), "Task 1");
});


test("command validation exposes structured reasons without changing guard precedence", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  await manager.enqueue(requests(1), profiles, defaults);
  const check = (reason: object) => (error: unknown) => {
    assert.ok(error instanceof ManagerCommandRejection);
    assert.deepEqual(error.reason, reason);
    return true;
  };
  let waitSubscriptions = 0;
  const subscribe = manager.subscribe.bind(manager);
  manager.subscribe = (listener) => { waitSubscriptions += 1; return subscribe(listener); };
  const asyncCases: Array<[() => Promise<unknown>, object]> = [
    [() => manager.send("missing", "x"), { kind: "unknown_session", id: "missing" }],
    [() => manager.cancel("missing"), { kind: "unknown_session", id: "missing" }],
    [() => manager.close("missing"), { kind: "unknown_session", id: "missing" }],
    [() => manager.send("missing", "/simple-subagent-shutdown"), { kind: "reserved_shutdown" }],
    [() => manager.send("job-1", "x", "bad" as never), { kind: "invalid_delivery" }],
    [() => manager.waitFor({ ids: [], until: "all", timeoutMs: 100 }), { kind: "invalid_wait" }],
    [() => manager.waitFor({ ids: ["missing"], until: "all", timeoutMs: 100 }), { kind: "unknown_session", id: "missing" }],
    [() => manager.waitFor({ ids: ["job-1", "job-1"], until: "all", timeoutMs: 100 }), { kind: "duplicate_wait_id", id: "job-1" }],
  ];
  for (const [run, reason] of asyncCases) await assert.rejects(run, check(reason));
  assert.equal(waitSubscriptions, 0);
  for (const action of ["collect", "discard"] as const) {
    assert.throws(() => manager[action]("missing"), check({ kind: "unknown_session", id: "missing" }));
    assert.throws(() => manager[action]("job-1"), check({ kind: "no_ready_result", id: "job-1", generation: 1, action }));
  }
  await manager.send("job-1", "queued");
  await assert.rejects(manager.send("job-1", "again"), check({ kind: "queued_follow_up" }));
  const entry = (manager as any).sessions.get("job-1");
  const running = entry.running;
  entry.running = undefined;
  await assert.rejects(manager.send("job-1", "x", "redirect"), check({ kind: "redirect_no_child" }));
  await assert.rejects(manager.cancel("job-1"), check({ kind: "no_cancellable_work" }));
  entry.running = running;
  await manager.enqueue(requests(5).slice(1), profiles, defaults);
  runner.sessions[0]!.emit({ type: "report", reportId: "help", kind: "help_request", message: "help", timestamp: 1 });
  runner.sessions[0]!.emit({ type: "settled", result: { output: "", stderr: "", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 }, malformedEventCount: 0 } });
  assert.equal((await manager.send("job-1", "already queued")).disposition, "help_reply_queued");
  await assert.rejects(manager.send("job-1", "x"), check({ kind: "queued_help_reply" }));
  await manager.cancel("job-1");
  runner.sessions[1]!.emit({ type: "settled", result: sendResult });
  await assert.rejects(manager.send("job-2", "x", "redirect"), check({ kind: "redirect_not_running" }));
  await assert.rejects(manager.cancel("job-2"), check({ kind: "no_cancellable_work" }));
  entry.session.state = "failed";
  for (const [action, run] of [["send", () => manager.send("job-1", "x")], ["cancel", () => manager.cancel("job-1")], ["close", () => manager.close("job-1")]] as const) {
    await assert.rejects(run, check({ kind: "session_state", id: "job-1", state: "failed", action }));
  }
});
