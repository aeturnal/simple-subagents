import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import fs, { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import { resolveLaunchOptions } from "../src/launch-options.ts";
import { getChildLaunchToolAllowlist } from "../src/profile-capabilities.ts";
import { PiRpcSessionRunner, type SessionOpenOptions } from "../src/session-runner.ts";
import { SubagentManager } from "../src/subagent-manager.ts";
import {
  REPORT_DEDUPE_MAX_BYTES,
  REPORT_DEDUPE_MAX_ITEMS,
  REPORT_ID_MAX_BYTES,
  REPORT_MAX_BYTES,
  type AgentProfile,
} from "../src/types.ts";

class FakeSessionInput extends EventEmitter {
  readonly writes: string[] = [];
  private synchronousError?: Error;
  private callbackError?: Error;

  write(chunk: string, callback?: (error?: Error | null) => void): boolean {
    const synchronousError = this.synchronousError;
    this.synchronousError = undefined;
    if (synchronousError) throw synchronousError;

    this.writes.push(chunk);
    const callbackError = this.callbackError;
    this.callbackError = undefined;
    if (callbackError) queueMicrotask(() => callback?.(callbackError));
    return true;
  }

  failNextWriteSynchronously(error: Error): void {
    this.synchronousError = error;
  }

  failNextWriteInCallback(error: Error): void {
    this.callbackError = error;
  }

  emitErrorAsynchronously(error: Error): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      setImmediate(() => {
        try {
          this.emit("error", error);
          resolve();
        } catch (emittedError) {
          reject(emittedError);
        }
      });
    });
  }
}

class FakeChildProcess extends EventEmitter {
  pid?: number;
  command?: string;
  args: string[] = [];
  spawnOptions?: unknown;
  readonly stdin = new FakeSessionInput();
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  readonly signals: NodeJS.Signals[] = [];
  readonly signalResults: boolean[] = [];
  readonly exits: Array<{ code: number | null; signal?: NodeJS.Signals }> = [];

  kill(signal: NodeJS.Signals): boolean {
    this.signals.push(signal);
    return this.signalResults.shift() ?? true;
  }

  close(code: number | null = 0, signal?: NodeJS.Signals): void {
    this.exits.push({ code, ...(signal ? { signal } : {}) });
    this.emit("close", code, signal);
  }
}

const CHILD_REPORTING_GUIDANCE = [
  "Child reporting protocol:",
  "- Use subagent_report with kind=progress only at meaningful milestones, not routine chatter.",
  "- When blocked, call subagent_report with kind=help_request alone, then stop/settle.",
  "- Do not combine a help_request with other tool calls.",
].join("\n");

const profile = (overrides: Partial<AgentProfile> = {}): AgentProfile => ({
  name: "reviewer",
  description: "Reviews code",
  systemPrompt: "Review carefully.",
  source: "user",
  tools: ["read", "bash", "edit"],
  ...overrides,
});

const argumentValue = (args: string[], name: string): string | undefined => {
  const index = args.indexOf(name);
  return index < 0 ? undefined : args[index + 1];
};

const assertSessionListenerCounts = (child: FakeChildProcess, expected: number) => {
  assert.equal(child.stdin.listenerCount("error"), expected);
  assert.equal(child.stdout.listenerCount("data"), expected);
  assert.equal(child.stderr.listenerCount("data"), expected);
  assert.equal(child.listenerCount("close"), expected);
  assert.equal(child.listenerCount("error"), expected);
};

const openOptions = (overrides: Partial<SessionOpenOptions> = {}): SessionOpenOptions => {
  const selectedProfile = overrides.profile ?? profile();
  return {
    cwd: overrides.cwd ?? "/workspace",
    profile: selectedProfile,
    accessMode: overrides.accessMode ?? "write",
    launchOptions: overrides.launchOptions ?? resolveLaunchOptions(
      { task: "Review the repository", agent: selectedProfile.name, writeAccess: true },
      selectedProfile,
      { parentModel: "openai-codex/gpt-5.6-terra", thinkingLevel: "high" },
    ),
  };
};

test("opens an isolated RPC child only after get_state readiness succeeds", async () => {
  const child = new FakeChildProcess();
  const runner = new PiRpcSessionRunner({
    spawnProcess(command, args, spawnOptions) {
      child.command = command;
      child.args = [...args];
      child.spawnOptions = spawnOptions;
      return child;
    },
  });

  let opened = false;
  const opening = runner.open(openOptions()).then((session) => {
    opened = true;
    return session;
  });

  assert.equal(child.command, process.execPath);
  assert.deepEqual(child.args.slice(0, 7), [
    process.argv[1],
    "--mode",
    "rpc",
    "--no-session",
    "--no-extensions",
    "--extension",
    child.args[6],
  ]);
  assert.match(child.args[6] ?? "", /src[/\\]child-extension\.ts$/u);
  assert.equal(child.args.includes("-p"), false);
  assert.equal(child.args.includes("--no-tools"), false);
  assert.equal(argumentValue(child.args, "--model"), "openai-codex/gpt-5.6-terra");
  assert.equal(argumentValue(child.args, "--thinking"), "high");
  assert.equal(argumentValue(child.args, "--tools"), getChildLaunchToolAllowlist(profile(), "write").join(","));
  assert.deepEqual(child.spawnOptions, {
    cwd: "/workspace",
    detached: process.platform !== "win32",
    shell: false,
    stdio: ["pipe", "pipe", "pipe"],
  });

  const promptPath = argumentValue(child.args, "--append-system-prompt");
  assert.ok(promptPath);
  assert.equal(readFileSync(promptPath, "utf8"), `Review carefully.\n\n${CHILD_REPORTING_GUIDANCE}`);
  assert.equal(existsSync(promptPath), true);
  assert.equal(opened, false);

  const readinessCommand = JSON.parse(child.stdin.writes[0] ?? "") as { id?: string; type?: string };
  assert.equal(readinessCommand.type, "get_state");
  assert.ok(readinessCommand.id);
  child.stdout.emit("data", Buffer.from(`${JSON.stringify({
    id: readinessCommand.id,
    type: "response",
    command: "get_state",
    success: true,
    data: { isStreaming: false },
  })}\n`));

  await opening;
  assert.equal(opened, true);
  assert.equal(existsSync(promptPath), false);
  assertSessionListenerCounts(child, 1);
});

test("appends fixed reporting guidance once for named and generic profiles", async () => {
  const children = [new FakeChildProcess(), new FakeChildProcess()];
  const spawnedChildren: FakeChildProcess[] = [];
  const prompts = [
    "  Named profile instructions exactly.\n",
    "You are a helpful coding agent.",
  ];
  const profiles = [
    profile({ name: "named", systemPrompt: prompts[0] }),
    profile({ name: "generic", systemPrompt: prompts[1] }),
  ];
  const runner = new PiRpcSessionRunner({
    spawnProcess(_command, args) {
      const child = children.shift();
      assert.ok(child);
      spawnedChildren.push(child);
      child.args = [...args];
      return child;
    },
  });

  for (const [index, selectedProfile] of profiles.entries()) {
    const opening = runner.open(openOptions({ profile: selectedProfile }));
    const child = spawnedChildren[index];
    assert.ok(child);
    const promptPath = argumentValue(child.args, "--append-system-prompt");
    assert.ok(promptPath);
    assert.equal(readFileSync(promptPath, "utf8"), `${prompts[index]}\n\n${CHILD_REPORTING_GUIDANCE}`);
    assert.equal((child.args.filter((arg) => arg === "--append-system-prompt")).length, 1);

    child.stdout.emit("data", Buffer.from('{"id":"readiness","type":"response","command":"get_state","success":true}\n'));
    const session = await opening;
    const followUp = session.prompt("Continue");
    const command = JSON.parse(child.stdin.writes[1] ?? "") as { id: string; type: string };
    assert.equal(command.type, "prompt");
    child.stdout.emit("data", Buffer.from(`${JSON.stringify({
      id: command.id,
      type: "response",
      command: "prompt",
      success: true,
    })}\n`));
    await followUp;
    assert.equal((child.args.filter((arg) => arg === "--append-system-prompt")).length, 1);
    child.close(0);
    await session.closed;
  }
});

test("uses PATH pi without a missing current script path", async () => {
  const child = new FakeChildProcess();
  const missingScript = "/launcher/missing-pi.mjs";
  const originalScript = process.argv[1];
  const runner = new PiRpcSessionRunner({
    fileExists(path) {
      assert.equal(path, missingScript);
      return false;
    },
    spawnProcess(command, args, spawnOptions) {
      child.command = command;
      child.args = [...args];
      child.spawnOptions = spawnOptions;
      return child;
    },
  });

  process.argv[1] = missingScript;
  try {
    const opening = runner.open(openOptions({ profile: profile({ systemPrompt: "" }) }));

    assert.equal(child.command, "pi");
    assert.deepEqual(child.args.slice(0, 6), [
      "--mode",
      "rpc",
      "--no-session",
      "--no-extensions",
      "--extension",
      child.args[5],
    ]);
    assert.match(child.args[5] ?? "", /src[/\\]child-extension\.ts$/u);
    assert.equal(child.args.includes(missingScript), false);
    assert.deepEqual(child.spawnOptions, {
      cwd: "/workspace",
      detached: process.platform !== "win32",
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });

    child.stdout.emit("data", Buffer.from('{"id":"readiness","type":"response","command":"get_state","success":true}\n'));
    const session = await opening;
    child.close(0);
    await session.closed;
  } finally {
    if (originalScript === undefined) process.argv.splice(1, 1);
    else process.argv[1] = originalScript;
  }
});

test("uses PATH pi without a Bun virtual current script path", async () => {
  const child = new FakeChildProcess();
  const virtualScript = "/$bunfs/root/pi.mjs";
  const originalScript = process.argv[1];
  const runner = new PiRpcSessionRunner({
    fileExists() {
      throw new Error("Bun virtual paths must not be used as executable scripts");
    },
    spawnProcess(command, args, spawnOptions) {
      child.command = command;
      child.args = [...args];
      child.spawnOptions = spawnOptions;
      return child;
    },
  });

  process.argv[1] = virtualScript;
  try {
    const opening = runner.open(openOptions({ profile: profile({ systemPrompt: "" }) }));

    assert.equal(child.command, "pi");
    assert.equal(child.args.includes(virtualScript), false);
    assert.equal(child.args[0], "--mode");
    assert.equal(child.args[1], "rpc");
    assert.deepEqual(child.spawnOptions, {
      cwd: "/workspace",
      detached: process.platform !== "win32",
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });

    child.stdout.emit("data", Buffer.from('{"id":"readiness","type":"response","command":"get_state","success":true}\n'));
    const session = await opening;
    child.close(0);
    await session.closed;
  } finally {
    if (originalScript === undefined) process.argv.splice(1, 1);
    else process.argv[1] = originalScript;
  }
});

test("cleans up the appended system prompt after readiness and checks its POSIX permissions", async () => {
  const child = new FakeChildProcess();
  const runner = new PiRpcSessionRunner({
    spawnProcess(_command, args) {
      child.args = [...args];
      return child;
    },
  });
  const opening = runner.open(openOptions());
  const promptPath = argumentValue(child.args, "--append-system-prompt");

  assert.ok(promptPath);
  assert.equal(existsSync(promptPath), true);
  if (process.platform !== "win32") assert.equal(fs.statSync(promptPath).mode & 0o777, 0o600);
  child.stdout.emit("data", Buffer.from('{"id":"readiness","type":"response","command":"get_state","success":true}\n'));
  const session = await opening;
  assert.equal(existsSync(promptPath), false);

  child.close(0);
  await session.closed;
});

test("readiness spawn errors remove prompt data and listeners without exit tracking", async () => {
  const child = new FakeChildProcess();
  const runner = new PiRpcSessionRunner({
    spawnProcess(_command, args) {
      child.args = [...args];
      return child;
    },
  });
  const opening = runner.open(openOptions());
  const promptPath = argumentValue(child.args, "--append-system-prompt");

  assert.ok(promptPath);
  assert.equal(existsSync(promptPath), true);
  assert.doesNotThrow(() => child.emit("error", new Error("spawn unavailable")));
  await assert.rejects(opening, (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /spawn unavailable/u);
    assert.notEqual(error.name, "TrackedSessionOpenError");
    return true;
  });
  assert.equal(existsSync(promptPath), false);
  assert.deepEqual(child.signals, []);
  assertSessionListenerCounts(child, 0);
});

test("asynchronous stdin error during readiness rejects safely and remains contained until tracked exit", async () => {
  const child = new FakeChildProcess();
  const timers: Array<{ callback: () => void; delay: number; cleared: boolean }> = [];
  const runner = new PiRpcSessionRunner({
    spawnProcess: () => child,
    setTimer(callback, delay) {
      const timer = { callback, delay, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimer(timer) {
      (timer as { cleared: boolean }).cleared = true;
    },
  });

  let rejectionCount = 0;
  const opening = runner.open(openOptions({ profile: profile({ systemPrompt: "" }) }));
  void opening.catch(() => { rejectionCount += 1; });
  assert.equal(child.stdin.listenerCount("error"), 1, "stdin must be guarded immediately after spawn");

  await child.stdin.emitErrorAsynchronously(new Error("write EPIPE PRIVATE_OS_DETAIL"));
  let failure: (Error & { processExit?: Promise<void> }) | undefined;
  await assert.rejects(opening, (error: unknown) => {
    assert.ok(error instanceof Error);
    failure = error as Error & { processExit?: Promise<void> };
    assert.equal(error.name, "TrackedSessionOpenError");
    assert.equal(error.message, "Child Pi RPC stdin failed");
    assert.doesNotMatch(error.message, /EPIPE|PRIVATE_OS_DETAIL/u);
    return true;
  });
  assert.equal(rejectionCount, 1);
  assert.ok(failure?.processExit);
  assert.deepEqual(child.signals, ["SIGTERM"]);
  assert.equal(child.stdin.listenerCount("error"), 1, "tracked live child must retain a stdin guard");

  await child.stdin.emitErrorAsynchronously(new Error("second EPIPE"));
  assert.equal(rejectionCount, 1);
  const killTimer = timers.find((timer) => !timer.cleared);
  assert.ok(killTimer);
  assert.equal(killTimer.delay, 5_000);
  killTimer.callback();
  assert.deepEqual(child.signals, ["SIGTERM", "SIGKILL"]);

  child.close(1);
  await failure.processExit;
  assertSessionListenerCounts(child, 0);
});

test("readiness write callback failures use the same safe tracked failure", async () => {
  const child = new FakeChildProcess();
  child.stdin.failNextWriteInCallback(new Error("callback EPIPE PRIVATE_OS_DETAIL"));
  const runner = new PiRpcSessionRunner({ spawnProcess: () => child });

  const opening = runner.open(openOptions({ profile: profile({ systemPrompt: "" }) }));
  let failure: (Error & { processExit?: Promise<void> }) | undefined;
  await assert.rejects(opening, (error: unknown) => {
    assert.ok(error instanceof Error);
    failure = error as Error & { processExit?: Promise<void> };
    assert.equal(error.message, "Child Pi RPC stdin failed");
    return true;
  });
  assert.ok(failure?.processExit);
  child.close(1);
  await failure.processExit;
  assertSessionListenerCounts(child, 0);
});

test("readiness timeout signals the POSIX tree and tracks a resistant child until its later close", async () => {
  const child = new FakeChildProcess();
  child.pid = 246;
  const treeSignals: Array<{ target: number; signal: NodeJS.Signals }> = [];
  const timers: Array<{ callback: () => void; delay: number; cleared: boolean }> = [];
  const runner = new PiRpcSessionRunner({
    spawnProcess: () => child,
    platform: "linux",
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

  const opening = runner.open(openOptions({ profile: profile({ systemPrompt: "" }) }));
  const readinessTimer = timers[0];
  assert.ok(readinessTimer);
  assert.equal(readinessTimer.delay, 10_000);
  readinessTimer.callback();

  let failure: (Error & { processExit?: Promise<void> }) | undefined;
  await assert.rejects(opening, (error: unknown) => {
    assert.ok(error instanceof Error);
    const tracked = error as Error & { processExit?: Promise<void> };
    failure = tracked;
    return tracked.name === "TrackedSessionOpenError"
      && tracked.message.includes("Timed out waiting for child Pi RPC readiness")
      && tracked.processExit instanceof Promise;
  });
  assert.ok(failure?.processExit);
  assert.deepEqual(treeSignals, [{ target: -246, signal: "SIGTERM" }]);
  assert.deepEqual(child.signals, []);
  assert.equal(child.stdout.listenerCount("data"), 0);
  assert.equal(child.stderr.listenerCount("data"), 0);
  assert.equal(child.listenerCount("close"), 1);
  assert.equal(child.listenerCount("error"), 1);

  let exited = false;
  void failure.processExit.then(() => { exited = true; });
  await Promise.resolve();
  assert.equal(exited, false);

  const killTimer = timers.find((timer) => !timer.cleared);
  assert.ok(killTimer);
  assert.equal(killTimer.delay, 5_000);
  killTimer.callback();
  assert.deepEqual(treeSignals, [
    { target: -246, signal: "SIGTERM" },
    { target: -246, signal: "SIGKILL" },
  ]);
  assert.deepEqual(child.signals, []);
  assert.doesNotThrow(() => child.emit("error", new Error("signal transport error")));
  await Promise.resolve();
  assert.equal(exited, false);

  child.close(0);
  await failure.processExit;
  assert.equal(exited, true);
  assertSessionListenerCounts(child, 0);
});

test("negative readiness response discards child rejection details and tracks child exit", async () => {
  const child = new FakeChildProcess();
  const runner = new PiRpcSessionRunner({
    spawnProcess: () => child,
    setTimer: () => "timer",
    clearTimer() {},
  });

  let failure: (Error & { processExit?: Promise<void> }) | undefined;
  const opening = runner.open(openOptions({ profile: profile({ systemPrompt: "" }) }));
  void opening.catch((error: unknown) => { failure = error as Error & { processExit?: Promise<void> }; });
  const privateDetail = "PRIVATE_CHILD_REJECTION\u001b[2J\u001b]0;secret\u0007";
  child.stdout.emit("data", Buffer.from(`${JSON.stringify({
    id: "readiness",
    type: "response",
    command: "get_state",
    success: false,
    error: privateDetail,
  })}\n`));
  await Promise.resolve();

  assert.equal(failure?.name, "TrackedSessionOpenError");
  assert.equal(failure?.message, "Child Pi RPC readiness protocol failed");
  assert.doesNotMatch(failure?.message ?? "", /PRIVATE_CHILD_REJECTION|\u001b/u);
  assert.ok(failure?.processExit);
  assert.deepEqual(child.signals, ["SIGTERM"]);
  child.close(1);
  await failure.processExit;
});

test("rejects opening on unexpected exit during readiness", async () => {
  const child = new FakeChildProcess();
  const runner = new PiRpcSessionRunner({
    spawnProcess: () => child,
    setTimer: () => "readiness-timeout",
    clearTimer() {},
  });

  let rejection: unknown;
  const opening = runner.open(openOptions({ profile: profile({ systemPrompt: "" }) }));
  void opening.catch((error: unknown) => {
    rejection = error;
  });
  child.close(17);
  await Promise.resolve();

  assert.ok(rejection instanceof Error);
  assert.match(rejection.message, /exited unexpectedly.*code 17/u);
});

test("rejects asynchronously and removes partial prompt data when prompt creation fails", async (t) => {
  const promptDirectory = mkdtempSync(join(process.cwd(), ".test-prompt-"));
  t.mock.method(fs, "mkdtempSync", () => promptDirectory);
  t.mock.method(fs, "writeFileSync", () => {
    throw new Error("prompt write failed");
  });
  syncBuiltinESMExports();

  let opening: Promise<unknown> | undefined;
  try {
    assert.doesNotThrow(() => {
      opening = new PiRpcSessionRunner().open(openOptions());
    });
    assert.ok(opening);
    await assert.rejects(opening, /prompt write failed/u);
    assert.equal(existsSync(promptDirectory), false);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(promptDirectory, { recursive: true, force: true });
  }
});

const openReadySession = async (
  child: FakeChildProcess,
  dependencies: ConstructorParameters<typeof PiRpcSessionRunner>[0] = {},
) => {
  const runner = new PiRpcSessionRunner({
    ...dependencies,
    spawnProcess: (command, args, spawnOptions) => {
      child.command = command;
      child.args = [...args];
      child.spawnOptions = spawnOptions;
      return child;
    },
  });
  const opening = runner.open(openOptions({ profile: profile({ systemPrompt: "" }) }));
  child.stdout.emit("data", Buffer.from(`${JSON.stringify({
    id: "readiness",
    type: "response",
    command: "get_state",
    success: true,
  })}\n`));
  return opening;
};

test("a queued redirect cancelled before delivery appears only if Pi delivers it in a later generation", async (t) => {
  const child = new FakeChildProcess();
  t.after(() => child.close());
  const emit = (...records: unknown[]) => child.stdout.emit("data", Buffer.from(records.map((record) => `${JSON.stringify(record)}\n`).join("")));
  const ack = (index: number, command: string, data?: { disposition: string }) => {
    const sent = JSON.parse(child.stdin.writes[index]!);
    assert.equal(sent.type, command);
    return { type: "response", id: sent.id, command, success: true, data };
  };
  const user = (text: string) => {
    const message = { role: "user", content: [{ type: "text", text }], timestamp: 1 };
    return [{ type: "message_start", message }, { type: "message_end", message }];
  };
  const manager = new SubagentManager({ runner: new PiRpcSessionRunner({ spawnProcess: () => child }) });
  const reviewer = profile();
  const opening = manager.enqueue([{ agent: reviewer.name, task: "Initial task", writeAccess: false }], new Map([[reviewer.name, reviewer]]), { cwd: "/workspace" });
  emit(ack(0, "get_state"));
  await opening;
  emit(ack(1, "prompt"), { type: "agent_start" }, { type: "turn_start" }, ...user("Initial task"));
  const redirects = () => manager.getTranscript("job-1")!.entries.filter((entry) => entry.type === "parent" && entry.label === "Redirect");
  const redirect = manager.send("job-1", "Focus here", "redirect");
  emit({ type: "queue_update", steering: ["Focus here"], followUp: [] }, ack(2, "steer", { disposition: "queued" }));
  assert.equal((await redirect).disposition, "redirected");
  assert.deepEqual(redirects(), []);
  const cancelling = manager.cancel("job-1");
  emit({ type: "agent_settled", aborted: true }, ack(3, "abort"));
  assert.equal((await cancelling).generation.state, "cancelled");
  assert.deepEqual(redirects(), []);

  manager.discard("job-1");
  await manager.send("job-1", "Focus here");
  // Pi emits the new prompt's user message before draining the retained steer queue.
  emit(ack(4, "prompt"), { type: "agent_start" }, { type: "turn_start" }, { type: "queue_update", steering: [], followUp: [] }, ...user("Focus here"));
  assert.deepEqual(redirects(), []);
  emit(...user("Focus here"));
  assert.deepEqual(redirects().map(({ text, generation }) => [text, generation]), [["Focus here", 2]]);
});

test("redirect delivery can precede its RPC response without projecting other user text", async (t) => {
  const child = new FakeChildProcess();
  const session = await openReadySession(child);
  t.after(() => child.close());
  const events: unknown[] = [];
  session.subscribe((event) => events.push(event));
  const emit = (...records: unknown[]) => child.stdout.emit("data", Buffer.from(records.map((record) => `${JSON.stringify(record)}\n`).join("")));
  const user = (text: string) => ({ role: "user", content: [{ type: "text", text }], timestamp: 1 });
  const prompt = session.prompt("Initial task");
  const promptCommand = JSON.parse(child.stdin.writes[1]!);
  emit({ type: "response", id: promptCommand.id, command: "prompt", success: true },
    { type: "message_start", message: user("Initial task") }, { type: "message_start", message: { role: "assistant" } });
  await prompt;
  const steering = session.steer("Redirect");
  void steering.catch(() => {});
  const steerCommand = JSON.parse(child.stdin.writes[2]!);
  emit({ type: "message_start", message: user("Unmatched private user text") }, { type: "message_start", message: user("Redirect") });
  assert.deepEqual(events, [{ type: "transcript_redirect", text: "Redirect" }]);
  emit({ type: "response", id: steerCommand.id, command: "steer", success: true }, { type: "message_end", message: user("Redirect") });
  await steering;
  assert.equal(events.length, 1);
});

test("a redirect after an oversized expanded prompt and an assistant event appears in the transcript", async (t) => {
  for (const type of ["message_start", "message_update", "message_end"]) {
    await t.test(type, async (t) => {
      const child = new FakeChildProcess();
      t.after(() => child.close());
      const session = await openReadySession(child);
      const events: import("../src/session-runner.ts").SessionEvent[] = [];
      session.subscribe((event) => events.push(event));
      const emit = (...records: unknown[]) => child.stdout.emit("data", Buffer.from(records.map((record) => `${JSON.stringify(record)}\n`).join("")));
      const ack = (index: number, command: string) => ({ type: "response", id: JSON.parse(child.stdin.writes[index]!).id, command, success: true });
      const user = (text: string) => ({ role: "user", content: [{ type: "text", text }], timestamp: 1 });
      const prompt = session.prompt("/template");
      const expanded = user("expanded text\n".repeat(10_000));
      const assistant = { role: "assistant", content: [] };
      emit(ack(1, "prompt"), { type: "agent_start" }, { type: "turn_start" },
        { type: "message_start", message: expanded }, { type: "message_end", message: expanded },
        type === "message_update"
          ? { type, message: assistant, assistantMessageEvent: { type: "text_start" } }
          : { type, message: assistant });
      await prompt;

      const steer = session.steer("Focus here");
      emit(ack(2, "steer"), { type: "turn_start" }, { type: "message_start", message: user("Focus here") },
        { type: "message_end", message: user("Focus here") }, { type: "agent_settled" });
      await steer;
      const settled = events.find((event) => event.type === "settled");
      assert.equal(settled?.result.malformedEventCount, 2, "both oversized records were dropped");
      assert.deepEqual(events.filter((event) => event.type === "transcript_redirect"), [{ type: "transcript_redirect", text: "Focus here" }]);
    });
  }
});

test("streams bounded transcript snapshots by assistant message", async (t) => {
  const child = new FakeChildProcess();
  const session = await openReadySession(child, { now: () => 123 });
  t.after(() => child.close());
  const events: Array<{ type: string; message: number; text: string; timestamp: number }> = [];
  session.subscribe((event) => {
    if (event.type as string === "transcript_answer") events.push(event as typeof events[number]);
  });
  const emit = (...records: unknown[]) => child.stdout.emit("data", Buffer.from(records.map((r) => `${JSON.stringify(r)}\n`).join("")));
  const delta = (text: string) => ({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: text } });
  const end = (content: unknown[]) => ({ type: "message_end", message: { role: "assistant", content } });

  emit(delta("A"), delta("B"), end([{ type: "text", text: "AB" }]), delta("partial"), end([]));
  assert.deepEqual(events.slice(0, 2).map((event) => event.text), ["A", "AB"]);
  assert.equal(events[0]?.message, events[1]?.message);
  const partial = events.find((event) => event.text === "partial");
  assert.ok(partial);
  assert.ok(partial.message > events[0]!.message);
  assert.equal(events.filter((event) => event.message === partial.message).at(-1)?.text, "partial");
  emit(delta("draft"), end([{ type: "text", text: "final" }]));
  assert.equal(events.at(-1)?.text, "final");
  assert.ok(events.at(-1)!.message > partial.message);
  emit(delta("é".repeat(30_000)));
  assert.equal(Buffer.byteLength(events.at(-1)!.text), 50 * 1024);
  assert.ok(events.every((event) => event.timestamp === 123));
});

test("transcript cutoff latches until message boundary but accepts authoritative final text", async (t) => {
  const child = new FakeChildProcess();
  const session = await openReadySession(child);
  t.after(() => child.close());
  const answers: Array<{ message: number; text: string }> = [];
  session.subscribe((event) => { if (event.type === "transcript_answer") answers.push(event); });
  const emit = (value: unknown) => child.stdout.emit("data", Buffer.from(`${JSON.stringify(value)}\n`));
  const delta = (text: string) => emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: text } });
  const prefix = "a".repeat(50 * 1024 - 1);
  delta(prefix + "😀");
  delta("z");
  assert.equal(answers[0]!.text, prefix);
  assert.equal(answers[1]!.text, prefix);
  emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "authoritative" }] } });
  assert.equal(answers.at(-1)!.text, "authoritative");
  delta("next");
  assert.equal(answers.at(-1)!.text, "next");
  assert.ok(answers.at(-1)!.message > answers[0]!.message);
});

test("assistant starts recover an unfinished message without double-advancing completed messages", async (t) => {
  const child = new FakeChildProcess();
  const session = await openReadySession(child, { now: () => 123 });
  t.after(() => child.close());
  const events: import("../src/session-runner.ts").SessionEvent[] = [];
  session.subscribe((event) => events.push(event));
  const emit = (...records: unknown[]) => child.stdout.emit("data", Buffer.from(records.map((r) => `${JSON.stringify(r)}\n`).join("")));
  const start = (role: string) => ({ type: "message_start", message: { role } });
  const delta = (text: string) => ({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: text } });
  const end = (text: string) => ({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } });

  emit(start("assistant"), delta("one"), start("toolResult"), end("one"), start("assistant"), delta("partial"), start("assistant"), delta("next"));
  const answers = events.filter((event) => event.type === "transcript_answer");
  assert.deepEqual(answers.map((event) => event.text), ["one", "one", "partial", "next"]);
  assert.equal(answers[1]!.message, answers[0]!.message);
  assert.equal(answers[2]!.message, answers[1]!.message + 1);
  assert.equal(answers[3]!.message, answers[2]!.message + 1);
});

test("content-less assistant end keeps the partial transcript and clears the next capture", async (t) => {
  const child = new FakeChildProcess();
  const session = await openReadySession(child, { now: () => 123 });
  t.after(() => child.close());
  const events: import("../src/session-runner.ts").SessionEvent[] = [];
  session.subscribe((event) => events.push(event));
  const emit = (...records: unknown[]) => child.stdout.emit("data", Buffer.from(records.map((r) => `${JSON.stringify(r)}\n`).join("")));
  const delta = (text: string) => ({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: text } });

  emit(delta("partial"), { type: "message_end", message: { role: "assistant" } }, delta("next"));
  const answers = events.filter((event) => event.type === "transcript_answer");
  assert.deepEqual(answers.map((event) => event.text), ["partial", "next"]);
  assert.ok(answers[1]!.message > answers[0]!.message);
  assert.deepEqual(events.filter((event) => event.type === "output").map((event) => event.text), ["partial", "next"]);
});

test("projects tool activity without tool payloads", async (t) => {
  const child = new FakeChildProcess();
  const session = await openReadySession(child, { now: () => 456 });
  t.after(() => child.close());
  const events: unknown[] = [];
  session.subscribe((event) => { if (event.type.startsWith("transcript_")) events.push(event); });
  const records = [
    { type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "SECRET_REASONING" } },
    { type: "message_update", assistantMessageEvent: { type: "toolcall_delta", delta: "SECRET_ARGUMENT_DELTA" } },
    { type: "tool_execution_start", toolName: "read", args: { path: "SECRET_ARGUMENT" } },
    { type: "tool_execution_update", toolName: "read", partialResult: "SECRET_UPDATE" },
    { type: "tool_execution_end", toolName: "read", isError: false, result: "SECRET_RESULT" },
    { type: "tool_execution_start", toolName: "SECRET_UNKNOWN_TOOL", args: {} },
    { type: "tool_execution_end", toolName: "SECRET_UNKNOWN_TOOL", isError: true, result: "SECRET_FAILURE" },
  ];
  child.stdout.emit("data", Buffer.from(records.map((r) => `${JSON.stringify(r)}\n`).join("")));
  assert.deepEqual(events, [
    { type: "transcript_tool", name: "read", state: "started", timestamp: 456 },
    { type: "transcript_tool", name: "read", state: "finished", timestamp: 456 },
    { type: "transcript_tool", name: "tool", state: "started", timestamp: 456 },
    { type: "transcript_tool", name: "tool", state: "failed", timestamp: 456 },
  ]);
  assert.doesNotMatch(JSON.stringify(events), /SECRET_/u);
});

test("prompt sends the message and resolves after its successful response", async () => {
  const child = new FakeChildProcess();
  const session = await openReadySession(child);

  const acceptance = session.prompt("Review this change");
  void acceptance.catch(() => {});
  assert.ok(child.stdin.writes[1], "prompt must write an RPC command");
  const command = JSON.parse(child.stdin.writes[1]) as { id?: string; type?: string; message?: string };
  assert.equal(command.type, "prompt");
  assert.equal(command.message, "Review this change");
  assert.ok(command.id);

  child.stdout.emit("data", Buffer.from(`${JSON.stringify({
    id: command.id,
    type: "response",
    command: "prompt",
    success: true,
  })}\n`));
  await acceptance;
});

test("public prompt and steer reject internal shutdown command forms without writing to the child", async () => {
  const child = new FakeChildProcess();
  const session = await openReadySession(child);

  for (const [method, message] of [
    ["prompt", " \t/simple-subagent-shutdown"],
    ["steer", "\n/simple-subagent-shutdown --now"],
  ] as const) {
    const operation = session[method](message);
    const command = child.stdin.writes[1];
    if (command) {
      const parsed = JSON.parse(command) as { id: string; type: "prompt" | "steer" };
      child.stdout.emit("data", Buffer.from(`${JSON.stringify({
        id: parsed.id,
        type: "response",
        command: parsed.type,
        success: true,
      })}\n`));
    }
    await assert.rejects(operation, (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, "This message is reserved for internal use.");
      return true;
    });
  }

  assert.equal(child.stdin.writes.length, 1);
  assert.deepEqual(child.signals, []);
  assert.deepEqual(child.exits, []);
});

test("public prompt permits ordinary prose that mentions the shutdown command later", async () => {
  const child = new FakeChildProcess();
  const session = await openReadySession(child);

  const acceptance = session.prompt("Please do not run /simple-subagent-shutdown while reviewing.");
  const command = JSON.parse(child.stdin.writes[1] ?? "") as { id: string; type: string; message: string };
  assert.deepEqual(command, {
    id: command.id,
    type: "prompt",
    message: "Please do not run /simple-subagent-shutdown while reviewing.",
  });
  child.stdout.emit("data", Buffer.from(`${JSON.stringify({
    id: command.id,
    type: "response",
    command: "prompt",
    success: true,
  })}\n`));
  await acceptance;
});

test("steer sends its message and resolves only after its successful response without settling the session", async () => {
  const child = new FakeChildProcess();
  const session = await openReadySession(child);
  const events: unknown[] = [];
  session.subscribe((event) => events.push(event));

  let resolved = false;
  const steering = session.steer("Focus on the test failure").then(() => {
    resolved = true;
  });
  void steering.catch(() => {});
  assert.ok(child.stdin.writes[1], "steer must write an RPC command");
  const command = JSON.parse(child.stdin.writes[1]) as { id: string };
  assert.deepEqual(command, {
    id: command.id,
    type: "steer",
    message: "Focus on the test failure",
  });

  await Promise.resolve();
  assert.equal(resolved, false);
  child.stdout.emit("data", Buffer.from(`${JSON.stringify({
    id: command.id,
    type: "response",
    command: "steer",
    success: true,
  })}\n`));

  await steering;
  assert.deepEqual(events, []);
  assert.deepEqual(child.signals, []);
  assert.deepEqual(child.exits, []);
});

test("abort sends its command and resolves only after its successful response without settling the session", async () => {
  const child = new FakeChildProcess();
  const session = await openReadySession(child);
  const events: unknown[] = [];
  session.subscribe((event) => events.push(event));

  let resolved = false;
  const aborting = session.abort().then(() => {
    resolved = true;
  });
  void aborting.catch(() => {});
  assert.ok(child.stdin.writes[1], "abort must write an RPC command");
  const command = JSON.parse(child.stdin.writes[1]) as { id: string };
  assert.deepEqual(command, {
    id: command.id,
    type: "abort",
  });

  await Promise.resolve();
  assert.equal(resolved, false);
  child.stdout.emit("data", Buffer.from(`${JSON.stringify({
    id: command.id,
    type: "response",
    command: "abort",
    success: true,
  })}\n`));

  await aborting;
  assert.deepEqual(events, []);
  assert.deepEqual(child.signals, []);
  assert.deepEqual(child.exits, []);
});

for (const failureMode of ["throws", "rejects"] as const) {
  test(`abort acknowledgement observer ${failureMode} without interrupting stdout parsing`, async (t) => {
    const child = new FakeChildProcess();
    const session = await openReadySession(child);
    t.after(() => child.close());
    const events: string[] = [];
    session.subscribe(({ type }) => events.push(type));
    const failure = new Error("could not observe acknowledgement");
    const aborting = session.abort(failureMode === "throws"
      ? () => { throw failure; }
      : () => Promise.reject(failure));
    const rejected = assert.rejects(aborting, (error: unknown) => error === failure);
    const command = JSON.parse(child.stdin.writes[1] ?? "") as { id: string };
    const records = [
      { id: command.id, type: "response", command: "abort", success: true },
      { type: "message_update", assistantMessageEvent: { type: "thinking_start" } },
    ];
    child.stdout.emit("data", Buffer.from(records.map((record) => `${JSON.stringify(record)}\n`).join("")));

    await rejected;
    assert.deepEqual(events, ["progress"]);
  });
}

test("rejected prompt, steer, and abort discard child rejection details and leave the child process open", async () => {
  const child = new FakeChildProcess();
  const session = await openReadySession(child);
  const privateDetail = "PRIVATE_CHILD_REJECTION\u001b[2J\u001b]8;;https://secret.example\u0007hidden\u001b]8;;\u0007";

  let abortObserved = false;
  for (const [index, command, operation] of [
    [1, "prompt", session.prompt("Stop reviewing the previous change")],
    [2, "steer", session.steer("Stop reviewing the previous change")],
    [3, "abort", session.abort(() => { abortObserved = true; })],
  ] as const) {
    void operation.catch(() => {});
    const request = JSON.parse(child.stdin.writes[index] ?? "") as { id: string };
    child.stdout.emit("data", Buffer.from(`${JSON.stringify({
      id: request.id,
      type: "response",
      command,
      success: false,
      error: privateDetail,
    })}\n`));
    await assert.rejects(operation, (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, `Child rejected ${command} command`);
      assert.doesNotMatch(error.message, /PRIVATE_CHILD_REJECTION|\u001b/u);
      return true;
    });
  }

  assert.equal(abortObserved, false);
  assert.deepEqual(child.signals, []);
  assert.deepEqual(child.exits, []);
});

test("prompt ignores responses for a different command ID", async () => {
  const child = new FakeChildProcess();
  const session = await openReadySession(child);

  let resolved = false;
  const acceptance = session.prompt("Review this change");
  void acceptance.then(() => {
    resolved = true;
  }, () => {});
  void acceptance.catch(() => {});
  assert.ok(child.stdin.writes[1], "prompt must write an RPC command");
  const command = JSON.parse(child.stdin.writes[1]) as { id?: string };

  child.stdout.emit("data", Buffer.from(`${JSON.stringify({
    id: "another-command",
    type: "response",
    command: "prompt",
    success: true,
  })}\n`));
  await Promise.resolve();
  assert.equal(resolved, false);

  child.stdout.emit("data", Buffer.from(`${JSON.stringify({
    id: command.id,
    type: "response",
    command: "prompt",
    success: true,
  })}\n`));
  await acceptance;
});

test("prompt rejects when its response is rejected", async () => {
  const child = new FakeChildProcess();
  const session = await openReadySession(child);

  const acceptance = session.prompt("Review this change");
  void acceptance.catch(() => {});
  assert.ok(child.stdin.writes[1], "prompt must write an RPC command");
  const command = JSON.parse(child.stdin.writes[1]) as { id?: string };
  child.stdout.emit("data", Buffer.from(`${JSON.stringify({
    id: command.id,
    type: "response",
    command: "prompt",
    success: false,
    error: "Prompt queue is full",
  })}\n`));

  await assert.rejects(acceptance, /Child rejected prompt command/u);
});

test("prompt processes split stdout chunks containing multiple response lines", async () => {
  const child = new FakeChildProcess();
  const session = await openReadySession(child);

  const first = session.prompt("First prompt");
  const second = session.prompt("Second prompt");
  void first.catch(() => {});
  void second.catch(() => {});
  assert.ok(child.stdin.writes[1], "first prompt must write an RPC command");
  assert.ok(child.stdin.writes[2], "second prompt must write an RPC command");
  const firstCommand = JSON.parse(child.stdin.writes[1]) as { id?: string };
  const secondCommand = JSON.parse(child.stdin.writes[2]) as { id?: string };
  const output = [
    JSON.stringify({ type: "agent_start" }),
    "not json",
    JSON.stringify({ id: firstCommand.id, type: "response", command: "prompt", success: true }),
    JSON.stringify({ id: secondCommand.id, type: "response", command: "prompt", success: true }),
    "",
  ].join("\n");

  child.stdout.emit("data", Buffer.from(output.slice(0, 17)));
  child.stdout.emit("data", Buffer.from(output.slice(17)));
  await Promise.all([first, second]);
});

test("prompt keeps independently opened child response streams separate", async () => {
  const firstChild = new FakeChildProcess();
  const secondChild = new FakeChildProcess();
  const children = [firstChild, secondChild];
  const runner = new PiRpcSessionRunner({
    spawnProcess: () => {
      const child = children.shift();
      assert.ok(child, "runner must not open more children than supplied");
      return child;
    },
    setTimer: () => "test-timer",
    clearTimer() {},
  });

  const firstOpening = runner.open(openOptions({ profile: profile({ systemPrompt: "" }) }));
  firstChild.stdout.emit("data", Buffer.from('{"id":"readiness","type":"response","command":"get_state","success":true}\n'));
  const firstSession = await firstOpening;
  const secondOpening = runner.open(openOptions({ profile: profile({ systemPrompt: "" }) }));
  secondChild.stdout.emit("data", Buffer.from('{"id":"readiness","type":"response","command":"get_state","success":true}\n'));
  const secondSession = await secondOpening;

  let firstAccepted = false;
  let secondAccepted = false;
  const firstAcceptance = firstSession.prompt("First prompt").then(() => {
    firstAccepted = true;
  });
  const secondAcceptance = secondSession.prompt("Second prompt").then(() => {
    secondAccepted = true;
  });
  void firstAcceptance.catch(() => {});
  void secondAcceptance.catch(() => {});
  const firstCommand = JSON.parse(firstChild.stdin.writes[1] ?? "") as { id: string };
  const secondCommand = JSON.parse(secondChild.stdin.writes[1] ?? "") as { id: string };
  const firstResponse = `${JSON.stringify({ id: firstCommand.id, type: "response", command: "prompt", success: true })}\n`;

  firstChild.stdout.emit("data", Buffer.from(firstResponse.slice(0, -2)));
  secondChild.stdout.emit("data", Buffer.from(`${JSON.stringify({ id: secondCommand.id, type: "response", command: "prompt", success: true })}\n`));
  await Promise.resolve();
  assert.equal(secondAccepted, true);

  firstChild.stdout.emit("data", Buffer.from(firstResponse.slice(-2)));
  await Promise.all([firstAcceptance, secondAcceptance]);
  assert.equal(firstAccepted, true);
});

test("prompt preserves a multibyte response message split across stdout chunks", async () => {
  const child = new FakeChildProcess();
  const session = await openReadySession(child);
  const acceptance = session.prompt("Review this change");
  const command = JSON.parse(child.stdin.writes[1] ?? "") as { id: string };
  const error = "Prompt rejected: café";
  const response = Buffer.from(`${JSON.stringify({
    id: command.id,
    type: "response",
    command: "prompt",
    success: false,
    error,
  })}\n`);
  const splitAt = response.indexOf(Buffer.from("é", "utf8")) + 1;
  assert.ok(splitAt > 1, "response must split within the UTF-8 bytes for é");

  child.stdout.emit("data", response.subarray(0, splitAt));
  child.stdout.emit("data", response.subarray(splitAt));

  await assert.rejects(acceptance, (reason: Error) => {
    assert.equal(reason.message, "Child rejected prompt command");
    assert.doesNotMatch(reason.message, /Prompt rejected|café/u);
    return true;
  });
});

test("unexpected exit rejects pending prompt, steer, and abort commands without affecting another session", async () => {
  const firstChild = new FakeChildProcess();
  const secondChild = new FakeChildProcess();
  const children = [firstChild, secondChild];
  const runner = new PiRpcSessionRunner({
    spawnProcess: () => {
      const child = children.shift();
      assert.ok(child, "runner must not open more children than supplied");
      return child;
    },
    setTimer: () => "command-timeout",
    clearTimer() {},
  });
  const firstOpening = runner.open(openOptions({ profile: profile({ systemPrompt: "" }) }));
  firstChild.stdout.emit("data", Buffer.from('{"id":"readiness","type":"response","command":"get_state","success":true}\n'));
  const firstSession = await firstOpening;
  const secondOpening = runner.open(openOptions({ profile: profile({ systemPrompt: "" }) }));
  secondChild.stdout.emit("data", Buffer.from('{"id":"readiness","type":"response","command":"get_state","success":true}\n'));
  const secondSession = await secondOpening;

  let promptError: unknown;
  let steerError: unknown;
  let abortError: unknown;
  const prompt = firstSession.prompt("Review this change");
  const steer = firstSession.steer("Focus on the test failure");
  const abort = firstSession.abort();
  void prompt.catch((error: unknown) => { promptError = error; });
  void steer.catch((error: unknown) => { steerError = error; });
  void abort.catch((error: unknown) => { abortError = error; });
  const secondPrompt = secondSession.prompt("Keep reviewing");
  const secondCommand = JSON.parse(secondChild.stdin.writes[1] ?? "") as { id: string };

  firstChild.close(1);
  await Promise.resolve();

  for (const error of [promptError, steerError, abortError]) {
    assert.ok(error instanceof Error);
    assert.match(error.message, /exited unexpectedly/u);
  }
  secondChild.stdout.emit("data", Buffer.from(`${JSON.stringify({
    id: secondCommand.id,
    type: "response",
    command: "prompt",
    success: true,
  })}\n`));
  await secondPrompt;
});

test("unexpected exit resolves closed once with a nonzero code", async () => {
  const child = new FakeChildProcess();
  const session = await openReadySession(child);

  child.close(27);
  child.close(0);

  assert.deepEqual(await session.closed, {
    exitCode: 27,
    expected: false,
    error: "Child Pi RPC process exited unexpectedly (code 27)",
    stderr: "",
  });
  assertSessionListenerCounts(child, 0);
});

test("unexpected close normalizes a signal and an error event does not confirm exit", async () => {
  const signalChild = new FakeChildProcess();
  const signalSession = await openReadySession(signalChild);
  signalChild.close(null, "SIGTERM");
  assert.deepEqual(await signalSession.closed, {
    exitCode: 1,
    signal: "SIGTERM",
    expected: false,
    error: "Child Pi RPC process exited unexpectedly (signal SIGTERM)",
    stderr: "",
  });

  const errorChild = new FakeChildProcess();
  const { timers, dependencies } = closeTimers();
  const errorSession = await openReadySession(errorChild, dependencies);
  const closing = errorSession.close();
  const fallbackTimer = activeCloseTimer(timers);
  let observedExit = false;
  void errorSession.closed.then(() => { observedExit = true; });
  errorChild.emit("error", new Error("transport lost"));
  await Promise.resolve();
  assert.equal(observedExit, false);
  assert.equal(fallbackTimer.cleared, false);

  errorChild.close(0);
  await closing;
  assert.equal(fallbackTimer.cleared, true);
  assert.deepEqual(await errorSession.closed, {
    exitCode: 0,
    expected: true,
    stderr: "",
  });
  assertSessionListenerCounts(errorChild, 0);
});

test("unexpected exit retains bounded error and stderr truncation metadata", async () => {
  const child = new FakeChildProcess();
  const session = await openReadySession(child);
  child.stderr.emit("data", Buffer.from("x".repeat(60 * 1024)));
  child.emit("error", new Error("e".repeat(60 * 1024)));
  child.close(1);

  const exit = await session.closed;
  assert.equal(exit.error, "e".repeat(50 * 1024));
  assert.deepEqual(exit.errorTruncation, { originalBytes: 60 * 1024, keptBytes: 50 * 1024 });
  assert.equal(exit.stderr, "x".repeat(50 * 1024));
  assert.deepEqual(exit.stderrTruncation, { originalBytes: 60 * 1024, keptBytes: 50 * 1024 });
});

test("expected exit retains bounded stderr truncation metadata", async () => {
  const child = new FakeChildProcess();
  const session = await openReadySession(child);
  child.stderr.emit("data", Buffer.from("x".repeat(60 * 1024)));

  const closing = session.close();
  child.close(0);
  await closing;

  const exit = await session.closed;
  assert.equal(exit.stderr, "x".repeat(50 * 1024));
  assert.deepEqual(exit.stderrTruncation, { originalBytes: 60 * 1024, keptBytes: 50 * 1024 });
});

for (const timedOutCommand of ["prompt", "steer", "abort"] as const) {
  test(`${timedOutCommand} timeout fails the channel, terminates the process tree, and retains exit observation`, async () => {
    const child = new FakeChildProcess();
    child.pid = 321;
    const timers: Array<{ callback: () => void; delay: number; cleared: boolean }> = [];
    const treeSignals: Array<{ target: number; signal: NodeJS.Signals }> = [];
    const session = await openReadySession(child, {
      platform: "linux",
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
    const events: unknown[] = [];
    session.subscribe((event) => events.push(event));

    let rejectionCount = 0;
    const operation = timedOutCommand === "prompt"
      ? session.prompt("Review this change")
      : timedOutCommand === "steer"
        ? session.steer("Focus here")
        : session.abort();
    void operation.catch(() => { rejectionCount += 1; });
    const command = JSON.parse(child.stdin.writes[1] ?? "") as { id: string };
    const timeout = timers.find((timer) => !timer.cleared && timer.delay === 10_000);
    assert.ok(timeout);
    timeout.callback();

    await assert.rejects(operation, (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.name, "SessionChannelFailureError");
      assert.equal(error.message, "Child Pi RPC channel failed");
      return true;
    });
    assert.equal(rejectionCount, 1);
    assert.deepEqual(treeSignals, [{ target: -321, signal: "SIGTERM" }]);

    child.stdout.emit("data", Buffer.from(`${JSON.stringify({
      id: command.id,
      type: "response",
      command: timedOutCommand,
      success: true,
    })}\n${JSON.stringify({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: "late output" },
    })}\n${JSON.stringify({ type: "agent_settled" })}\n`));
    await Promise.resolve();
    assert.equal(rejectionCount, 1);
    assert.deepEqual(events, []);

    let observedExit = false;
    void session.closed.then(() => { observedExit = true; });
    await Promise.resolve();
    assert.equal(observedExit, false);
    child.close(null, "SIGTERM");
    assert.deepEqual(await session.closed, {
      exitCode: 1,
      signal: "SIGTERM",
      expected: false,
      error: "Child Pi RPC channel failed",
      stderr: "",
    });
    assert.ok(timers.every((timer) => timer.cleared));
    assertSessionListenerCounts(child, 0);
  });
}

test("one command timeout rejects every pending command once with the same typed channel failure", async () => {
  const child = new FakeChildProcess();
  const timers: Array<{ callback: () => void; delay: number; cleared: boolean }> = [];
  const session = await openReadySession(child, {
    setTimer(callback, delay) {
      const timer = { callback, delay, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimer(timer) {
      (timer as { cleared: boolean }).cleared = true;
    },
  });
  const operations = [
    session.prompt("Review this change"),
    session.steer("Focus here"),
    session.abort(),
  ];
  const errors: unknown[] = [];
  for (const operation of operations) void operation.catch((error: unknown) => errors.push(error));

  const timeout = timers.find((timer) => !timer.cleared && timer.delay === 10_000);
  assert.ok(timeout);
  timeout.callback();
  await Promise.resolve();

  assert.equal(errors.length, 3);
  assert.ok(errors.every((error) => error instanceof Error
    && error.name === "SessionChannelFailureError"
    && error.message === "Child Pi RPC channel failed"));
  const commandTimers = timers.filter((timer) => timer.delay === 10_000);
  assert.ok(commandTimers.every((timer) => timer.cleared));
  for (const timer of commandTimers) timer.callback();
  await Promise.resolve();
  assert.equal(errors.length, 3);
  child.close(1);
  await session.closed;
});

const closeTimers = (): {
  timers: Array<{ callback: () => void; delay: number; cleared: boolean }>;
  dependencies: ConstructorParameters<typeof PiRpcSessionRunner>[0];
} => {
  const timers: Array<{ callback: () => void; delay: number; cleared: boolean }> = [];
  return {
    timers,
    dependencies: {
      setTimer(callback, delay) {
        const timer = { callback, delay, cleared: false };
        timers.push(timer);
        return timer;
      },
      clearTimer(timer) {
        (timer as { cleared: boolean }).cleared = true;
      },
    },
  };
};

const activeCloseTimer = (timers: Array<{ callback: () => void; delay: number; cleared: boolean }>) => {
  const timer = [...timers].reverse().find((candidate) => !candidate.cleared);
  assert.ok(timer, "close must schedule a fallback timer");
  return timer;
};

test("a synchronous command deadline rejects before writing", async () => {
  const child = new FakeChildProcess();
  const { dependencies } = closeTimers();
  let armed = false;
  const session = await openReadySession(child, {
    ...dependencies,
    setTimer(callback, delay) {
      if (armed && delay === 10_000) callback();
      return dependencies?.setTimer?.(callback, delay);
    },
  });
  armed = true;
  const pending = session.abort();
  void pending.catch(() => {});
  assert.equal(child.stdin.writes.length, 1);
  await assert.rejects(pending, { name: "SessionChannelFailureError" });
  child.close();
});

test("nested stdout acknowledgements follow the rest of the current chunk", async (t) => {
  const child = new FakeChildProcess();
  const session = await openReadySession(child);
  const events: string[] = [];
  session.subscribe((event) => { if (event.type === "settled") events.push(event.result.output); });
  const emit = (...records: unknown[]) => child.stdout.emit("data", Buffer.from(records.map((record) => `${JSON.stringify(record)}\n`).join("")));
  const response = (data: string) => {
    const { id, type } = JSON.parse(data) as { id: string; type: string };
    return { type: "response", id, command: type, success: true };
  };
  t.mock.method(child.stdin, "write", (data: string) => {
    child.stdin.writes.push(data);
    const ack = response(data);
    if (ack.command === "prompt") emit(ack);
    return true;
  });
  await session.prompt("first");
  let next: Promise<void> | undefined;
  const abort = session.abort(() => { next = session.prompt("second"); });
  emit(response(child.stdin.writes.at(-1) ?? ""), { type: "agent_settled" });
  await abort;
  assert.ok(next);
  await next;
  emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "second output" }] } }, { type: "agent_settled" });
  assert.deepEqual(events, ["", "second output"]);
  child.close();
});

test("abort timeout during close does not cancel explicit escalation", async () => {
  const child = new FakeChildProcess();
  const { timers, dependencies } = closeTimers();
  const session = await openReadySession(child, dependencies);
  const rejectedAbort = assert.rejects(session.abort(), { name: "SessionChannelFailureError" });
  const closing = session.close();
  assert.equal(session.close(), closing);
  const rejectedClose = assert.rejects(closing, /did not exit after SIGKILL/u);

  activeCloseTimer(timers).callback(); // 5s: TERM
  const [abortDeadline, killDeadline] = timers.filter((timer) => !timer.cleared);
  assert.ok(abortDeadline && killDeadline);
  abortDeadline.callback(); // 10s: abort deadline was registered first
  await rejectedAbort;
  assert.equal(killDeadline.cleared, false);
  killDeadline.callback(); // 10s: KILL
  activeCloseTimer(timers).callback(); // 15s: resistant child
  await rejectedClose;
  assert.deepEqual(child.signals, ["SIGTERM", "SIGKILL"]);
  let exited = false;
  void session.closed.then(() => { exited = true; });
  child.emit("error", new Error("late process error"));
  child.stdin.emit("error", new Error("late stdin error"));
  await Promise.resolve();
  assert.equal(exited, false);
  child.close();
  assert.equal((await session.closed).expected, true);
});

for (const afterExit of [false, true]) {
  test(afterExit ? "signal failure after exit cannot fall back" : "superseded TERM failure cannot fall back or fail close", async () => {
    const child = new FakeChildProcess();
    child.pid = 123;
    child.signalResults.push(false);
    const { timers, dependencies } = closeTimers();
    let resolveTerm!: (delivered: boolean) => void;
    let rejectTerm!: (error: Error) => void;
    const term = new Promise<boolean>((resolve, reject) => {
      resolveTerm = resolve;
      rejectTerm = reject;
    });
    const session = await openReadySession(child, {
      ...dependencies,
      platform: "win32",
      signalProcessTree: (_target, signal) => signal === "SIGTERM" ? term : true,
    });
    const closing = session.close();
    void closing.catch(() => {});
    activeCloseTimer(timers).callback();
    if (afterExit) {
      child.close();
      rejectTerm(new Error("late TERM failure"));
    } else {
      activeCloseTimer(timers).callback();
      resolveTerm(false);
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(child.signals, []);
    if (!afterExit) child.close();
    await closing;
  });
}

test("synchronous close during signal does not install a timer or fall back", async () => {
  const child = new FakeChildProcess();
  child.pid = 123;
  const { timers, dependencies } = closeTimers();
  const session = await openReadySession(child, {
    ...dependencies,
    signalProcessTree: () => {
      child.close();
      return false;
    },
  });
  const closing = session.close();
  activeCloseTimer(timers).callback();
  await closing;
  assert.deepEqual(child.signals, []);
  assert.ok(timers.every((timer) => timer.cleared));
});

for (const command of ["prompt", "steer", "abort"] as const) {
  test(`asynchronous stdin error during ${command} rejects pending commands once and tracks bounded termination`, async () => {
    const child = new FakeChildProcess();
    const { timers, dependencies } = closeTimers();
    const session = await openReadySession(child, dependencies);
    let rejectionCount = 0;
    const operation = command === "prompt"
      ? session.prompt("Review this change")
      : command === "steer"
        ? session.steer("Focus here")
        : session.abort();
    void operation.catch(() => { rejectionCount += 1; });

    await child.stdin.emitErrorAsynchronously(new Error(`${command} EPIPE PRIVATE_OS_DETAIL`));
    await assert.rejects(operation, (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, "Child Pi RPC stdin failed");
      assert.doesNotMatch(error.message, /EPIPE|PRIVATE_OS_DETAIL/u);
      return true;
    });
    assert.equal(rejectionCount, 1);
    assert.deepEqual(child.signals, ["SIGTERM"]);

    await child.stdin.emitErrorAsynchronously(new Error("duplicate EPIPE"));
    assert.equal(rejectionCount, 1);
    activeCloseTimer(timers).callback();
    assert.deepEqual(child.signals, ["SIGTERM", "SIGKILL"]);

    child.close(1);
    assert.deepEqual(await session.closed, {
      exitCode: 1,
      expected: false,
      error: "Child Pi RPC stdin failed",
      stderr: "",
    });
    assertSessionListenerCounts(child, 0);
  });
}

test("one asynchronous stdin error rejects every correlated pending command with the same fixed error", async () => {
  const child = new FakeChildProcess();
  const { dependencies } = closeTimers();
  const session = await openReadySession(child, dependencies);
  const operations = [
    session.prompt("Review this change"),
    session.steer("Focus here"),
    session.abort(),
  ];
  for (const operation of operations) void operation.catch(() => {});

  await child.stdin.emitErrorAsynchronously(new Error("shared EPIPE PRIVATE_OS_DETAIL"));
  const results = await Promise.allSettled(operations);
  assert.equal(results.length, 3);
  for (const result of results) {
    assert.equal(result.status, "rejected");
    if (result.status === "rejected") {
      assert.ok(result.reason instanceof Error);
      assert.equal(result.reason.message, "Child Pi RPC stdin failed");
    }
  }

  child.close(1);
  await session.closed;
});

test("a close request after stdin failure does not reclassify the tracked exit as expected", async () => {
  const child = new FakeChildProcess();
  const { dependencies } = closeTimers();
  const session = await openReadySession(child, dependencies);
  const prompting = session.prompt("Review this change");
  void prompting.catch(() => {});

  await child.stdin.emitErrorAsynchronously(new Error("EPIPE"));
  await assert.rejects(prompting, /Child Pi RPC stdin failed/u);
  const closing = session.close();
  child.close(1);

  await closing;
  assert.deepEqual(await session.closed, {
    exitCode: 1,
    expected: false,
    error: "Child Pi RPC stdin failed",
    stderr: "",
  });
});

test("synchronous stdin command failure uses the same safe unexpected termination path", async () => {
  const child = new FakeChildProcess();
  const { dependencies } = closeTimers();
  const session = await openReadySession(child, dependencies);
  child.stdin.failNextWriteSynchronously(new Error("sync EPIPE PRIVATE_OS_DETAIL"));

  const prompting = session.prompt("Review this change");
  await assert.rejects(prompting, (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(error.message, "Child Pi RPC stdin failed");
    return true;
  });
  assert.deepEqual(child.signals, ["SIGTERM"]);
  child.close(1);
  assert.equal((await session.closed).error, "Child Pi RPC stdin failed");
});

test("graceful close requests internal shutdown and resolves after a clean exit", async () => {
  const child = new FakeChildProcess();
  const { timers, dependencies } = closeTimers();
  const session = await openReadySession(child, dependencies);

  const closing = session.close();
  void closing.catch(() => {});
  assert.equal(child.stdin.writes.length, 2, "close must write an RPC shutdown command");
  const command = JSON.parse(child.stdin.writes[1] ?? "") as { id: string; type: string; message: string };
  assert.deepEqual(command, {
    id: command.id,
    type: "prompt",
    message: "/simple-subagent-shutdown",
  });

  child.stdout.emit("data", Buffer.from(`${JSON.stringify({
    id: command.id,
    type: "response",
    command: "prompt",
    success: true,
  })}\n`));
  await Promise.resolve();
  assert.equal(child.signals.length, 0);
  const fallbackTimer = activeCloseTimer(timers);
  assert.equal(fallbackTimer.delay, 5_000);

  child.close(0);
  await closing;
  assert.equal(fallbackTimer.cleared, true);
  assert.deepEqual(await session.closed, {
    exitCode: 0,
    expected: true,
    stderr: "",
  });
  assertSessionListenerCounts(child, 0);
});

test("asynchronous stdin error during graceful close cannot defeat bounded TERM and KILL escalation", async () => {
  const child = new FakeChildProcess();
  const { timers, dependencies } = closeTimers();
  const session = await openReadySession(child, dependencies);
  let closeSettlements = 0;
  const closing = session.close();
  void closing.then(
    () => { closeSettlements += 1; },
    () => { closeSettlements += 1; },
  );

  await child.stdin.emitErrorAsynchronously(new Error("close EPIPE PRIVATE_OS_DETAIL"));
  await Promise.resolve();
  assert.equal(closeSettlements, 0);
  assert.deepEqual(child.signals, []);

  activeCloseTimer(timers).callback();
  assert.deepEqual(child.signals, ["SIGTERM"]);
  await child.stdin.emitErrorAsynchronously(new Error("close EPIPE again"));
  assert.equal(closeSettlements, 0);

  activeCloseTimer(timers).callback();
  assert.deepEqual(child.signals, ["SIGTERM", "SIGKILL"]);
  assert.equal(closeSettlements, 0);
  child.close(null, "SIGKILL");

  await closing;
  assert.equal(closeSettlements, 1);
  assert.deepEqual(await session.closed, {
    exitCode: 1,
    signal: "SIGKILL",
    expected: true,
    stderr: "",
  });
  assertSessionListenerCounts(child, 0);
});

test("close write callback failure still waits for actual exit and escalation", async () => {
  const child = new FakeChildProcess();
  const { timers, dependencies } = closeTimers();
  const session = await openReadySession(child, dependencies);
  child.stdin.failNextWriteInCallback(new Error("close callback EPIPE"));

  let settled = false;
  const closing = session.close().finally(() => { settled = true; });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(settled, false);
  activeCloseTimer(timers).callback();
  assert.deepEqual(child.signals, ["SIGTERM"]);
  child.close(0);
  await closing;
});

test("failed KILL timeout rejects close but tracks actual exit with minimal resources", async () => {
  const child = new FakeChildProcess();
  const { timers, dependencies } = closeTimers();
  const session = await openReadySession(child, dependencies);
  const events: unknown[] = [];
  session.subscribe((event) => events.push(event));
  let pendingPromptError: unknown;
  const pendingPrompt = session.prompt("pending work");
  void pendingPrompt.catch((error: unknown) => { pendingPromptError = error; });

  const closing = session.close();
  void closing.catch(() => {});
  assert.equal(child.stdin.writes.length, 3, "close must write one RPC shutdown command");

  let actualExit: unknown;
  let actualExitRejection: unknown;
  void session.closed.then(
    (exit) => { actualExit = exit; },
    (error: unknown) => { actualExitRejection = error; },
  );

  const termTimer = activeCloseTimer(timers);
  assert.equal(termTimer.delay, 5_000);
  termTimer.callback();
  assert.deepEqual(child.signals, ["SIGTERM"]);

  const killTimer = activeCloseTimer(timers);
  assert.equal(killTimer.delay, 5_000);
  killTimer.callback();
  assert.deepEqual(child.signals, ["SIGTERM", "SIGKILL"]);

  const finalTimer = activeCloseTimer(timers);
  assert.equal(finalTimer.delay, 5_000);
  finalTimer.callback();
  await assert.rejects(closing, /did not exit after SIGKILL/u);
  await Promise.resolve();
  assert.match(pendingPromptError instanceof Error ? pendingPromptError.message : "", /did not exit after SIGKILL/u);
  assert.equal(actualExit, undefined);
  assert.equal(actualExitRejection, undefined);
  assert.equal(child.stdin.listenerCount("error"), 1);
  assert.equal(child.stdout.listenerCount("data"), 0);
  assert.equal(child.stderr.listenerCount("data"), 0);
  assert.equal(child.listenerCount("close"), 1);
  assert.equal(child.listenerCount("error"), 1);

  const repeated = session.close();
  assert.strictEqual(repeated, closing);
  await assert.rejects(repeated, /did not exit after SIGKILL/u);
  assert.deepEqual(child.signals, ["SIGTERM", "SIGKILL"]);
  assert.doesNotThrow(() => child.emit("error", new Error("late transport error")));
  child.stdout.emit("data", Buffer.from('{"type":"agent_settled"}\n'));
  assert.deepEqual(events, []);
  await Promise.resolve();
  assert.equal(actualExit, undefined);
  assert.equal(actualExitRejection, undefined);

  child.close(0);
  assert.deepEqual(await session.closed, { exitCode: 0, expected: true, stderr: "" });
  assertSessionListenerCounts(child, 0);
});

test("POSIX close signals the detached Pi process group with TERM then KILL", async () => {
  const child = new FakeChildProcess();
  child.pid = 4_321;
  const treeSignals: Array<{ target: number; signal: NodeJS.Signals }> = [];
  const { timers, dependencies } = closeTimers();
  const session = await openReadySession(child, {
    ...dependencies,
    platform: "linux",
    signalProcessTree: (target, signal) => {
      treeSignals.push({ target, signal });
      return true;
    },
  });

  let closed = false;
  const first = session.close();
  void first.then(() => { closed = true; });
  const second = session.close();
  assert.strictEqual(second, first);
  assert.equal(child.stdin.writes.length, 2, "internal shutdown must be requested before escalation");

  activeCloseTimer(timers).callback();
  await Promise.resolve();
  assert.deepEqual(treeSignals, [{ target: -4_321, signal: "SIGTERM" }]);
  assert.deepEqual(child.signals, []);
  assert.equal(closed, false);

  activeCloseTimer(timers).callback();
  await Promise.resolve();
  assert.deepEqual(treeSignals, [
    { target: -4_321, signal: "SIGTERM" },
    { target: -4_321, signal: "SIGKILL" },
  ]);
  assert.deepEqual(child.signals, []);
  assert.equal(closed, false);

  child.close(null, "SIGKILL");
  await first;
  assert.equal(closed, true);
});

test("POSIX close falls back to the Pi PID without treating a failed group signal as delivery", async () => {
  const child = new FakeChildProcess();
  child.pid = 98;
  const treeSignals: Array<{ target: number; signal: NodeJS.Signals }> = [];
  const { timers, dependencies } = closeTimers();
  const session = await openReadySession(child, {
    ...dependencies,
    platform: "linux",
    signalProcessTree: (target, signal) => {
      treeSignals.push({ target, signal });
      return false;
    },
  });

  const closing = session.close();
  activeCloseTimer(timers).callback();
  await Promise.resolve();

  assert.deepEqual(treeSignals, [{ target: -98, signal: "SIGTERM" }]);
  assert.deepEqual(child.signals, ["SIGTERM"]);
  child.close(143, "SIGTERM");
  await closing;
});

test("POSIX close retains failure and late-exit tracking when group and PID delivery fail", async () => {
  const child = new FakeChildProcess();
  child.pid = 99;
  child.signalResults.push(false);
  const { timers, dependencies } = closeTimers();
  const session = await openReadySession(child, {
    ...dependencies,
    platform: "linux",
    signalProcessTree: () => { throw new Error("group unavailable"); },
  });

  const closing = session.close();
  activeCloseTimer(timers).callback();
  await assert.rejects(closing, /Failed to send SIGTERM/u);

  let exited = false;
  void session.closed.then(() => { exited = true; });
  await Promise.resolve();
  assert.equal(exited, false);
  assert.deepEqual(child.signals, ["SIGTERM"]);

  child.close(0);
  await session.closed;
  assert.equal(exited, true);
});

test("Windows close runs taskkill for the Pi tree without a shell and forces KILL escalation", async (t) => {
  const child = new FakeChildProcess();
  child.pid = 7_654;
  const taskkills: Array<{ command: string; args: string[]; options: unknown; process: EventEmitter }> = [];
  t.mock.method(childProcess, "spawn", (command: string, args: string[], options: unknown) => {
    const taskkill = new EventEmitter();
    taskkills.push({ command, args: [...args], options, process: taskkill });
    return taskkill;
  });
  syncBuiltinESMExports();

  try {
    const { timers, dependencies } = closeTimers();
    const session = await openReadySession(child, { ...dependencies, platform: "win32" });
    assert.deepEqual(child.spawnOptions, {
      cwd: "/workspace",
      detached: false,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const closing = session.close();

    activeCloseTimer(timers).callback();
    assert.deepEqual(taskkills[0], {
      command: "taskkill",
      args: ["/PID", "7654", "/T"],
      options: { shell: false, stdio: "ignore", windowsHide: true },
      process: taskkills[0]?.process,
    });
    taskkills[0]?.process.emit("close", 0);
    await Promise.resolve();
    await Promise.resolve();

    activeCloseTimer(timers).callback();
    assert.deepEqual(taskkills[1], {
      command: "taskkill",
      args: ["/PID", "7654", "/T", "/F"],
      options: { shell: false, stdio: "ignore", windowsHide: true },
      process: taskkills[1]?.process,
    });
    taskkills[1]?.process.emit("close", 0);
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(child.signals, []);

    child.close(null, "SIGKILL");
    await closing;
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test("graceful close sends TERM when internal shutdown does not exit", async () => {
  const child = new FakeChildProcess();
  const { timers, dependencies } = closeTimers();
  const session = await openReadySession(child, dependencies);

  const closing = session.close();
  void closing.catch(() => {});
  assert.equal(child.stdin.writes.length, 2, "close must write an RPC shutdown command");
  const command = JSON.parse(child.stdin.writes[1] ?? "") as { id: string };
  child.stdout.emit("data", Buffer.from(`${JSON.stringify({
    id: command.id,
    type: "response",
    command: "prompt",
    success: true,
  })}\n`));
  await Promise.resolve();

  activeCloseTimer(timers).callback();
  assert.deepEqual(child.signals, ["SIGTERM"]);
  child.close(143, "SIGTERM");
  await closing;
});

test("graceful close rejects when TERM delivery fails", async () => {
  const child = new FakeChildProcess();
  child.signalResults.push(false);
  const { timers, dependencies } = closeTimers();
  const session = await openReadySession(child, dependencies);

  const closing = session.close();
  void closing.catch(() => {});
  activeCloseTimer(timers).callback();
  await assert.rejects(closing, /Failed to send SIGTERM/u);
  assert.deepEqual(child.signals, ["SIGTERM"]);
});

test("graceful close sends KILL after TERM does not exit", async () => {
  const child = new FakeChildProcess();
  const { timers, dependencies } = closeTimers();
  const session = await openReadySession(child, dependencies);

  const closing = session.close();
  void closing.catch(() => {});
  assert.equal(child.stdin.writes.length, 2, "close must write an RPC shutdown command");
  const command = JSON.parse(child.stdin.writes[1] ?? "") as { id: string };
  child.stdout.emit("data", Buffer.from(`${JSON.stringify({
    id: command.id,
    type: "response",
    command: "prompt",
    success: true,
  })}\n`));
  await Promise.resolve();

  activeCloseTimer(timers).callback();
  activeCloseTimer(timers).callback();
  assert.deepEqual(child.signals, ["SIGTERM", "SIGKILL"]);
  child.close(null, "SIGKILL");
  await closing;
});

test("graceful close is idempotent for concurrent calls", async () => {
  const child = new FakeChildProcess();
  const { dependencies } = closeTimers();
  const session = await openReadySession(child, dependencies);

  const first = session.close();
  const second = session.close();
  void first.catch(() => {});
  void second.catch(() => {});
  assert.strictEqual(second, first);
  assert.equal(child.stdin.writes.length, 2);

  const command = JSON.parse(child.stdin.writes[1] ?? "") as { id: string };
  child.stdout.emit("data", Buffer.from(`${JSON.stringify({
    id: command.id,
    type: "response",
    command: "prompt",
    success: true,
  })}\n`));
  child.close();
  await first;
  assert.deepEqual(child.signals, []);
});

test("assistant output text deltas publish one rolling preview before concatenated authoritative message_end text", async () => {
  const child = new FakeChildProcess();
  const session = await openReadySession(child);
  const events: unknown[] = [];
  session.subscribe((event) => events.push(event));

  child.stdout.emit("data", Buffer.from(`${JSON.stringify({
    type: "message_update",
    assistantMessageEvent: { type: "thinking_delta", delta: "private reasoning" },
  })}\n${JSON.stringify({
    type: "message_update",
    assistantMessageEvent: { type: "toolcall_delta", delta: "private tool arguments" },
  })}\n${JSON.stringify({
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Hello" },
  })}\n${JSON.stringify({
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: " world" },
  })}\n`));

  child.stdout.emit("data", Buffer.from(`${JSON.stringify({
    type: "message_end",
    message: {
      role: "assistant",
      content: [
        { type: "text", text: "Authoritative" },
        { type: "thinking", thinking: "private final reasoning" },
        { type: "text", text: " final" },
        { type: "toolCall", arguments: { command: "private final tool arguments" } },
        { type: "text", text: " text" },
      ],
    },
  })}\n`));

  assert.deepEqual(
    events.filter((event): event is { type: "output"; text: string } =>
      event !== null && typeof event === "object" && (event as { type?: unknown }).type === "output",
    ),
    [
      { type: "output", text: "Hello" },
      { type: "output", text: "Hello world" },
      { type: "output", text: "Authoritative final text" },
    ],
  );
});

test("telemetry accumulates each authoritative assistant message without using related event copies", async () => {
  const child = new FakeChildProcess();
  const session = await openReadySession(child);
  const events: unknown[] = [];
  session.subscribe((event) => events.push(event));
  const firstMessage = {
    role: "assistant",
    content: [{ type: "text", text: "First" }],
    usage: { input: 3, output: 5, cacheRead: 7, cacheWrite: 11, cost: { total: 0.25 } },
    provider: "openai-codex",
    model: "gpt-5.6-terra",
  };
  const emit = (event: unknown): void => {
    child.stdout.emit("data", Buffer.from(`${JSON.stringify(event)}\n`));
  };

  emit({
    type: "message_update",
    assistantMessageEvent: {
      type: "text_delta",
      delta: "preview",
      usage: { input: 1000 },
      model: "untrusted-update-model",
    },
  });
  emit({ type: "turn_end", message: firstMessage, toolResults: [] });
  emit({ type: "agent_end", messages: [firstMessage], willRetry: false });
  emit({ type: "message_end", message: firstMessage });
  emit({
    type: "message_end",
    message: {
      role: "assistant",
      content: [],
      usage: { input: 13, output: 17, cacheRead: 19, cacheWrite: 23, cost: { total: 0.5 } },
      provider: { name: "untrusted-provider" },
      model: "gpt-5.6-luna",
      responseModel: { name: "untrusted-response-model" },
    },
  });
  emit({
    type: "message_end",
    message: {
      role: "assistant",
      content: [],
      usage: { input: 29, output: 31, cacheRead: 37, cacheWrite: 41, cost: { total: 0.75 } },
      provider: "openai-codex",
      model: "gpt-5.6-luna",
      responseModel: { name: "untrusted-response-model" },
    },
  });
  emit({
    type: "message_end",
    message: {
      role: "assistant",
      content: [],
      usage: { input: 43, output: 47, cacheRead: 53, cacheWrite: 59, cost: { total: 1 } },
      provider: "openai-codex",
      model: "gpt-5.6-sol",
      responseModel: "",
    },
  });
  emit({
    type: "message_end",
    message: {
      role: "assistant",
      content: [],
      usage: { input: 61, output: 67, cacheRead: 71, cacheWrite: 73, cost: { total: 1.25 } },
      provider: "openai-codex",
      model: "gpt-5.6-terra",
      responseModel: "gpt-5.6-sol",
    },
  });

  assert.deepEqual(
    events.filter((event): event is { type: "telemetry"; usage: unknown; model?: string } =>
      event !== null && typeof event === "object" && (event as { type?: unknown }).type === "telemetry",
    ),
    [
      {
        type: "telemetry",
        usage: { input: 3, output: 5, cacheRead: 7, cacheWrite: 11, cost: 0.25, turns: 1 },
        model: "openai-codex/gpt-5.6-terra",
      },
      {
        type: "telemetry",
        usage: { input: 16, output: 22, cacheRead: 26, cacheWrite: 34, cost: 0.75, turns: 2 },
        model: "openai-codex/gpt-5.6-terra",
      },
      {
        type: "telemetry",
        usage: { input: 45, output: 53, cacheRead: 63, cacheWrite: 75, cost: 1.5, turns: 3 },
        model: "openai-codex/gpt-5.6-terra",
      },
      {
        type: "telemetry",
        usage: { input: 88, output: 100, cacheRead: 116, cacheWrite: 134, cost: 2.5, turns: 4 },
        model: "openai-codex/gpt-5.6-terra",
      },
      {
        type: "telemetry",
        usage: { input: 149, output: 167, cacheRead: 187, cacheWrite: 207, cost: 3.75, turns: 5 },
        model: "openai-codex/gpt-5.6-sol",
      },
    ],
  );
  assert.deepEqual(
    events.filter((event): event is { type: "output"; text: string } =>
      event !== null && typeof event === "object" && (event as { type?: unknown }).type === "output",
    ),
    [
      { type: "output", text: "preview" },
      { type: "output", text: "First" },
    ],
  );
});

test("assistant output replaces its partial preview with empty text when an assistant message ends without text", async () => {
  const child = new FakeChildProcess();
  const session = await openReadySession(child);
  const events: unknown[] = [];
  session.subscribe((event) => events.push(event));

  child.stdout.emit("data", Buffer.from(`${JSON.stringify({
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Before tool call" },
  })}\n${JSON.stringify({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "toolCall", arguments: { command: "private" } }] },
  })}\n${JSON.stringify({
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Next message" },
  })}\n`));

  assert.deepEqual(
    events.filter((event): event is { type: "output"; text: string } =>
      event !== null && typeof event === "object" && (event as { type?: unknown }).type === "output",
    ),
    [
      { type: "output", text: "Before tool call" },
      { type: "output", text: "" },
      { type: "output", text: "Next message" },
    ],
  );
});

test("assistant output isolates throwing subscribers while processing later records", async () => {
  const child = new FakeChildProcess();
  const session = await openReadySession(child, {
    setTimer: () => "test-timer",
    clearTimer() {},
  });
  const events: unknown[] = [];
  session.subscribe(() => {
    throw new Error("private listener failure");
  });
  session.subscribe((event) => events.push(event));

  const acceptance = session.prompt("Review this change");
  void acceptance.catch(() => {});
  const command = JSON.parse(child.stdin.writes[1] ?? "") as { id: string };
  assert.doesNotThrow(() => {
    child.stdout.emit("data", Buffer.from(`${JSON.stringify({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Preview" },
    })}\n${JSON.stringify({
      id: command.id,
      type: "response",
      command: "prompt",
      success: true,
    })}\n${JSON.stringify({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: "Final" }] },
    })}\n${JSON.stringify({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Next" },
    })}\n`));
  });

  await acceptance;
  assert.deepEqual(
    events.filter((event): event is { type: "output"; text: string } =>
      event !== null && typeof event === "object" && (event as { type?: unknown }).type === "output",
    ),
    [
      { type: "output", text: "Preview" },
      { type: "output", text: "Final" },
      { type: "output", text: "Next" },
    ],
  );
});

test("activity labels use only safe tool names and redact reasoning, arguments, and results", async () => {
  const child = new FakeChildProcess();
  const session = await openReadySession(child);
  const events: unknown[] = [];
  session.subscribe((event) => events.push(event));

  child.stdout.emit("data", Buffer.from(`${JSON.stringify({
    type: "message_update",
    message: { role: "assistant" },
    assistantMessageEvent: { type: "thinking_delta", delta: "PRIVATE_REASONING" },
  })}\n${JSON.stringify({
    type: "tool_execution_start",
    toolName: "read",
    args: { path: "/private/start-path" },
  })}\n${JSON.stringify({
    type: "tool_execution_update",
    toolName: "PRIVATE_UNKNOWN_TOOL",
    args: { path: "/private/update-path" },
    partialResult: { content: [{ type: "text", text: "PRIVATE_PARTIAL_RESULT" }] },
  })}\n${JSON.stringify({
    type: "tool_execution_end",
    toolName: "write",
    result: { content: [{ type: "text", text: "PRIVATE_FINAL_RESULT" }] },
  })}\n`));

  assert.deepEqual(
    events.filter((event) => !(event as { type: string }).type.startsWith("transcript_")).map((event) => {
      const progress = event as { type: string; text: string; timestamp: number };
      assert.equal(typeof progress.timestamp, "number");
      return [progress.type, progress.text];
    }),
    [
      ["progress", "Model reasoning"],
      ["progress", "Started read"],
      ["progress", "Updated tool"],
      ["progress", "Completed write"],
    ],
  );
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE_|\/private\//u);
});

test("structured reports normalize progress and help requests with a bounded message", async () => {
  const child = new FakeChildProcess();
  const session = await openReadySession(child, { now: () => 1_234 });
  const events: unknown[] = [];
  session.subscribe((event) => events.push(event));

  child.stdout.emit("data", Buffer.from(`${JSON.stringify({
    type: "tool_execution_start",
    toolCallId: "progress-call",
    toolName: "subagent_report",
    args: { kind: "progress", message: "checkpoint reached" },
  })}\n${JSON.stringify({
    type: "tool_execution_start",
    toolCallId: "help-call",
    toolName: "subagent_report",
    args: { kind: "help_request", message: "😀".repeat(1_025) },
  })}\n`));

  assert.deepEqual(
    events.filter((event): event is { type: "report"; reportId: string; kind: string; message: string; timestamp: number } =>
      event !== null && typeof event === "object" && (event as { type?: unknown }).type === "report",
    ),
    [
      { type: "report", reportId: "progress-call", kind: "progress", message: "checkpoint reached", timestamp: 1_234 },
      { type: "report", reportId: "help-call", kind: "help_request", message: "😀".repeat(1_024), timestamp: 1_234 },
    ],
  );
  assert.equal(Buffer.byteLength("😀".repeat(1_024), "utf8"), REPORT_MAX_BYTES);
});

test("structured reports ignore invalid payloads and unrelated tools", async () => {
  const child = new FakeChildProcess();
  const session = await openReadySession(child, { now: () => 1 });
  const events: unknown[] = [];
  session.subscribe((event) => events.push(event));

  const starts = [
    { toolName: "subagent_report", args: { kind: "progress", message: "hidden" } },
    { toolCallId: "raw-args", toolName: "subagent_report", args: "PRIVATE_RAW_STRING" },
    { toolCallId: "missing-message", toolName: "subagent_report", args: { kind: "progress" } },
    { toolCallId: "empty-message", toolName: "subagent_report", args: { kind: "progress", message: "" } },
    { toolCallId: "invalid-kind", toolName: "subagent_report", args: { kind: "status", message: "hidden" } },
    { toolCallId: "extra-field", toolName: "subagent_report", args: { kind: "progress", message: "hidden", extra: true } },
    { toolCallId: "unrelated", toolName: "read", args: { kind: "progress", message: "PRIVATE_UNRELATED_TOOL_ARGS" } },
    { toolCallId: "valid", toolName: "subagent_report", args: { kind: "progress", message: "visible" } },
  ];
  child.stdout.emit("data", Buffer.from(starts.map((start) => JSON.stringify({ type: "tool_execution_start", ...start })).join("\n") + "\n"));

  assert.deepEqual(events.filter((event) => (event as { type?: unknown }).type === "report"), [
    { type: "report", reportId: "valid", kind: "progress", message: "visible", timestamp: 1 },
  ]);
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE_/u);
});

test("structured report IDs and generation-scoped dedupe stay bounded under floods", async () => {
  const child = new FakeChildProcess();
  const session = await openReadySession(child, { now: () => 9 });
  const events: unknown[] = [];
  session.subscribe((event) => events.push(event));
  const emit = (event: unknown): void => {
    child.stdout.emit("data", Buffer.from(`${JSON.stringify(event)}\n`));
  };
  const beginPrompt = async (message: string, startsNewGeneration: boolean): Promise<void> => {
    const prompting = session.prompt(message, startsNewGeneration);
    const command = JSON.parse(child.stdin.writes.at(-1) ?? "") as { id: string };
    emit({ id: command.id, type: "response", command: "prompt", success: true });
    await prompting;
  };
  const report = (toolCallId: string, message: string): void => emit({
    type: "tool_execution_start",
    toolCallId,
    toolName: "subagent_report",
    args: { kind: "progress", message },
  });
  const reports = () => events.filter((event): event is { type: "report"; reportId: string; message: string } =>
    event !== null && typeof event === "object" && (event as { type?: unknown }).type === "report");

  await beginPrompt("first generation", true);
  const hugeId = `unsafe\u001b[2J\n${"😀".repeat(5_000)}`;
  report(hugeId, "huge");
  report(hugeId, "duplicate huge");
  report("recent", "recent");
  report("recent", "duplicate recent");
  for (let index = 0; index < 2_000; index += 1) {
    report(`flood-${index}-${"x".repeat(220)}`, `flood ${index}`);
  }

  const firstReports = reports();
  assert.equal(firstReports.filter((event) => event.message === "huge").length, 1);
  assert.equal(firstReports.some((event) => event.message === "duplicate huge"), false);
  assert.equal(firstReports.filter((event) => event.message === "recent").length, 1);
  assert.equal(firstReports.some((event) => event.message === "duplicate recent"), false);
  assert.ok(firstReports.every((event) => Buffer.byteLength(event.reportId, "utf8") <= REPORT_ID_MAX_BYTES));
  assert.doesNotMatch(JSON.stringify(firstReports.map((event) => event.reportId)), /[\u0000-\u001f\u007f-\u009f]/u);
  assert.ok(REPORT_DEDUPE_MAX_ITEMS < 2_000);
  assert.ok(REPORT_DEDUPE_MAX_BYTES < 2_000 * 200);

  report("recent", "aged recent");
  assert.equal(reports().filter((event) => event.reportId === "recent").length, 2, "old IDs may age out of bounded dedupe");
  report("recent", "immediate duplicate after age-out");
  assert.equal(reports().some((event) => event.message === "immediate duplicate after age-out"), false);

  emit({ type: "agent_settled" });
  await beginPrompt("help reply", false);
  report("recent", "duplicate after help reply");
  assert.equal(reports().some((event) => event.message === "duplicate after help reply"), false);

  emit({ type: "agent_settled" });
  await beginPrompt("second generation", true);
  report("recent", "new generation");
  assert.equal(reports().filter((event) => event.reportId === "recent").length, 3);
});

test("structured reports deduplicate matching Pi tool-call IDs per child", async () => {
  const firstChild = new FakeChildProcess();
  const secondChild = new FakeChildProcess();
  const children = [firstChild, secondChild];
  const runner = new PiRpcSessionRunner({
    spawnProcess: () => {
      const child = children.shift();
      assert.ok(child, "runner must not open more children than supplied");
      return child;
    },
    now: () => 9,
  });
  const firstOpening = runner.open(openOptions({ profile: profile({ systemPrompt: "" }) }));
  firstChild.stdout.emit("data", Buffer.from('{"id":"readiness","type":"response","command":"get_state","success":true}\n'));
  const firstSession = await firstOpening;
  const secondOpening = runner.open(openOptions({ profile: profile({ systemPrompt: "" }) }));
  secondChild.stdout.emit("data", Buffer.from('{"id":"readiness","type":"response","command":"get_state","success":true}\n'));
  const secondSession = await secondOpening;
  const firstEvents: unknown[] = [];
  const secondEvents: unknown[] = [];
  firstSession.subscribe((event) => firstEvents.push(event));
  secondSession.subscribe((event) => secondEvents.push(event));

  const report = { type: "tool_execution_start", toolCallId: "same-call", toolName: "subagent_report", args: { kind: "progress", message: "first" } };
  firstChild.stdout.emit("data", Buffer.from(`${JSON.stringify(report)}\n${JSON.stringify({ ...report, args: { kind: "help_request", message: "duplicate" } })}\n${JSON.stringify({ ...report, type: "tool_execution_end" })}\n`));
  secondChild.stdout.emit("data", Buffer.from(`${JSON.stringify(report)}\n`));

  assert.deepEqual(firstEvents.filter((event) => (event as { type?: unknown }).type === "report"), [
    { type: "report", reportId: "same-call", kind: "progress", message: "first", timestamp: 9 },
  ]);
  assert.deepEqual(secondEvents.filter((event) => (event as { type?: unknown }).type === "report"), [
    { type: "report", reportId: "same-call", kind: "progress", message: "first", timestamp: 9 },
  ]);
});

test("activity progress preserves chunk order and isolates throwing listeners and children", async () => {
  const firstChild = new FakeChildProcess();
  const secondChild = new FakeChildProcess();
  const children = [firstChild, secondChild];
  const runner = new PiRpcSessionRunner({
    spawnProcess: () => {
      const child = children.shift();
      assert.ok(child, "runner must not open more children than supplied");
      return child;
    },
  });
  const firstOpening = runner.open(openOptions({ profile: profile({ systemPrompt: "" }) }));
  firstChild.stdout.emit("data", Buffer.from('{"id":"readiness","type":"response","command":"get_state","success":true}\n'));
  const firstSession = await firstOpening;
  const secondOpening = runner.open(openOptions({ profile: profile({ systemPrompt: "" }) }));
  secondChild.stdout.emit("data", Buffer.from('{"id":"readiness","type":"response","command":"get_state","success":true}\n'));
  const secondSession = await secondOpening;
  const firstEvents: unknown[] = [];
  const secondEvents: unknown[] = [];
  firstSession.subscribe(() => {
    throw new Error("private listener failure");
  });
  firstSession.subscribe((event) => firstEvents.push(event));
  secondSession.subscribe((event) => secondEvents.push(event));

  const activity = `${JSON.stringify({
    type: "message_update",
    message: { role: "assistant" },
    assistantMessageEvent: { type: "thinking_start" },
  })}\n${JSON.stringify({ type: "tool_execution_start", toolName: "grep", args: { path: "/private" } })}\n${JSON.stringify({ type: "tool_execution_end", toolName: "grep", result: { content: [{ type: "text", text: "PRIVATE" }] } })}\n`;
  assert.doesNotThrow(() => {
    firstChild.stdout.emit("data", Buffer.from(activity.slice(0, 37)));
    firstChild.stdout.emit("data", Buffer.from(activity.slice(37)));
  });

  assert.deepEqual(
    firstEvents.filter((event) => !(event as { type: string }).type.startsWith("transcript_")).map((event) => {
      const progress = event as { type: string; text: string };
      return [progress.type, progress.text];
    }),
    [
      ["progress", "Model reasoning"],
      ["progress", "Started grep"],
      ["progress", "Completed grep"],
    ],
  );
  assert.deepEqual(secondEvents, []);
});

test("assistant output unsubscribe and session exit suppress future output", async () => {
  const child = new FakeChildProcess();
  const session = await openReadySession(child);
  const unsubscribedEvents: unknown[] = [];
  const unsubscribe = session.subscribe((event) => unsubscribedEvents.push(event));
  unsubscribe();

  child.stdout.emit("data", Buffer.from(`${JSON.stringify({
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Ignored" },
  })}\n`));
  assert.deepEqual(unsubscribedEvents, []);

  const postExitEvents: unknown[] = [];
  session.subscribe((event) => postExitEvents.push(event));
  child.close(1);
  await session.closed;
  child.stdout.emit("data", Buffer.from(`${JSON.stringify({
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Ignored after exit" },
  })}\n`));
  assert.deepEqual(postExitEvents, []);
});

test("assistant output text delta truncation preserves UTF-8 boundaries", async () => {
  const child = new FakeChildProcess();
  const session = await openReadySession(child);
  const events: unknown[] = [];
  session.subscribe((event) => events.push(event));
  const text = `${"x".repeat((50 * 1024) - 2)}😀`;

  child.stdout.emit("data", Buffer.from(`${JSON.stringify({
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: text },
  })}\n`));

  assert.deepEqual(events.filter((event) => !(event as { type: string }).type.startsWith("transcript_")), [{
    type: "output",
    text: "x".repeat((50 * 1024) - 2),
    truncation: { originalBytes: (50 * 1024) + 2, keptBytes: (50 * 1024) - 2 },
  }]);
});

test("assistant output truncation metadata tracks all deltas and authoritative output", async () => {
  const child = new FakeChildProcess();
  const session = await openReadySession(child);
  const events: unknown[] = [];
  session.subscribe((event) => events.push(event));
  const oversized = "x".repeat(60 * 1024);

  child.stdout.emit("data", Buffer.from(`${JSON.stringify({
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: oversized },
  })}\n${JSON.stringify({
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "y" },
  })}\n${JSON.stringify({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: oversized }] },
  })}\n`));

  assert.deepEqual(
    events.filter((event): event is { type: "output"; text: string } =>
      event !== null && typeof event === "object" && (event as { type?: unknown }).type === "output",
    ),
    [
      {
        type: "output",
        text: "x".repeat(50 * 1024),
        truncation: { originalBytes: 60 * 1024, keptBytes: 50 * 1024 },
      },
      {
        type: "output",
        text: "x".repeat(50 * 1024),
        truncation: { originalBytes: (60 * 1024) + 1, keptBytes: 50 * 1024 },
      },
      {
        type: "output",
        text: "x".repeat(50 * 1024),
        truncation: { originalBytes: 60 * 1024, keptBytes: 50 * 1024 },
      },
    ],
  );
});

test("agent_settled emits one bounded final generation result without retaining malformed text", async () => {
  const child = new FakeChildProcess();
  const session = await openReadySession(child);
  const events: unknown[] = [];
  session.subscribe((event) => events.push(event));
  const oversized = "😀".repeat(15_000);

  const prompting = session.prompt("Review this change");
  const prompt = JSON.parse(child.stdin.writes[1] ?? "") as { id: string };
  child.stdout.emit("data", Buffer.from(`${JSON.stringify({
    id: prompt.id,
    type: "response",
    command: "prompt",
    success: true,
  })}\nPRIVATE_MALFORMED_REASONING_${oversized}\n${JSON.stringify({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: oversized }],
      usage: { input: 3, output: 5, cacheRead: 7, cacheWrite: 11, cost: { total: 0.25 } },
      provider: "openai-codex",
      responseModel: "gpt-5.6-sol",
      stopReason: "error",
      errorMessage: oversized,
    },
  })}\n`));
  child.stderr.emit("data", Buffer.from(oversized));
  child.stdout.emit("data", Buffer.from('{"type":"agent_settled"}\n'));
  await prompting;

  const settled = events.filter((event): event is { type: "settled"; result: Record<string, unknown> } =>
    event !== null && typeof event === "object" && (event as { type?: unknown }).type === "settled",
  );
  assert.equal(settled.length, 1);
  const firstSettled = settled[0];
  assert.ok(firstSettled);
  const result = firstSettled.result;
  assert.equal(result.model, "openai-codex/gpt-5.6-sol");
  assert.equal(result.stopReason, "error");
  assert.deepEqual(result.usage, { input: 3, output: 5, cacheRead: 7, cacheWrite: 11, cost: 0.25, turns: 1 });
  assert.equal(result.malformedEventCount, 1);
  for (const text of [result.output, result.stderr, result.errorMessage]) {
    if (typeof text !== "string") assert.fail("settled text must be a string");
    assert.ok(Buffer.byteLength(text, "utf8") <= 50 * 1024);
    assert.doesNotMatch(text, /\uFFFD/u);
  }
  assert.deepEqual(result.outputTruncation, { originalBytes: 60_000, keptBytes: 50 * 1024 });
  assert.deepEqual(result.stderrTruncation, { originalBytes: 60_000, keptBytes: 50 * 1024 });
  assert.deepEqual(result.errorTruncation, { originalBytes: 60_000, keptBytes: 50 * 1024 });
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE_MALFORMED_REASONING/u);
});

test("duplicate agent_settled events settle an active generation only once", async () => {
  const child = new FakeChildProcess();
  const session = await openReadySession(child);
  const events: unknown[] = [];
  session.subscribe((event) => events.push(event));

  const prompting = session.prompt("Review this change");
  const prompt = JSON.parse(child.stdin.writes[1] ?? "") as { id: string };
  child.stdout.emit("data", Buffer.from(`${JSON.stringify({ id: prompt.id, type: "response", command: "prompt", success: true })}\n{"type":"agent_settled"}\n{"type":"agent_settled"}\n`));
  await prompting;

  assert.equal(events.filter((event) => (event as { type?: unknown }).type === "settled").length, 1);
});

test("accepted abort does not settle before Pi emits agent_settled", async () => {
  const child = new FakeChildProcess();
  const session = await openReadySession(child);
  const events: unknown[] = [];
  session.subscribe((event) => events.push(event));

  const prompting = session.prompt("Review this change");
  const prompt = JSON.parse(child.stdin.writes[1] ?? "") as { id: string };
  child.stdout.emit("data", Buffer.from(`${JSON.stringify({ id: prompt.id, type: "response", command: "prompt", success: true })}\n`));
  await prompting;
  const aborting = session.abort();
  const abort = JSON.parse(child.stdin.writes[2] ?? "") as { id: string };
  child.stdout.emit("data", Buffer.from(`${JSON.stringify({ id: abort.id, type: "response", command: "abort", success: true })}\n`));
  await aborting;
  assert.equal(events.filter((event) => (event as { type?: unknown }).type === "settled").length, 0);

  child.stdout.emit("data", Buffer.from('{"type":"agent_settled"}\n'));
  assert.equal(events.filter((event) => (event as { type?: unknown }).type === "settled").length, 1);
});

test("an accepted idle prompt resets output, stderr, usage, errors, and malformed count for the next generation", async () => {
  const child = new FakeChildProcess();
  const session = await openReadySession(child);
  const events: unknown[] = [];
  session.subscribe((event) => events.push(event));
  const emit = (event: unknown): void => { child.stdout.emit("data", Buffer.from(`${JSON.stringify(event)}\n`)); };

  const firstPrompting = session.prompt("First task");
  const firstPrompt = JSON.parse(child.stdin.writes[1] ?? "") as { id: string };
  emit({ id: firstPrompt.id, type: "response", command: "prompt", success: true });
  child.stdout.emit("data", Buffer.from("not json\n"));
  emit({ type: "message_end", message: {
    role: "assistant", content: [{ type: "text", text: "first output" }], usage: { input: 1 }, errorMessage: "first error",
  } });
  child.stderr.emit("data", Buffer.from("first stderr"));
  emit({ type: "agent_settled" });
  await firstPrompting;

  const secondPrompting = session.prompt("Second task");
  const secondPrompt = JSON.parse(child.stdin.writes[2] ?? "") as { id: string };
  emit({ id: secondPrompt.id, type: "response", command: "prompt", success: true });
  emit({ type: "message_end", message: {
    role: "assistant", content: [{ type: "text", text: "second output" }], usage: { output: 2 }, stopReason: "stop",
  } });
  child.stderr.emit("data", Buffer.from("second stderr"));
  emit({ type: "agent_settled" });
  await secondPrompting;

  const settled = events.filter((event): event is { type: "settled"; result: Record<string, unknown> } =>
    event !== null && typeof event === "object" && (event as { type?: unknown }).type === "settled",
  );
  assert.equal(settled.length, 2);
  const secondSettled = settled[1];
  assert.ok(secondSettled);
  assert.equal(secondSettled.result.output, "second output");
  assert.equal(secondSettled.result.stderr, "second stderr");
  assert.deepEqual(secondSettled.result.usage, { input: 0, output: 2, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 1 });
  assert.equal(secondSettled.result.errorMessage, undefined);
  assert.equal(secondSettled.result.malformedEventCount, 0);
});

test("retained session handle exposes exit diagnostics but ignores late input", async () => {
  const child = new FakeChildProcess();
  const { timers, dependencies } = closeTimers();
  const session = await openReadySession(child, dependencies);
  const events: unknown[] = [];
  const unsubscribe = session.subscribe((event) => events.push(event));
  const pending = assert.rejects(session.abort(), /e{20}/u);
  const commandTimer = activeCloseTimer(timers);
  child.stderr.emit("data", Buffer.from("s".repeat(60_000)));
  child.emit("error", new Error("e".repeat(60_000)));
  child.stdout.emit("data", Buffer.from('{"type":"agent_settled"}'));
  child.close(2);
  await pending;
  assert.deepEqual(await session.closed, {
    exitCode: 2, expected: false,
    error: "e".repeat(51_200), errorTruncation: { originalBytes: 60_000, keptBytes: 51_200 },
    stderr: "s".repeat(51_200), stderrTruncation: { originalBytes: 60_000, keptBytes: 51_200 },
  });
  assertSessionListenerCounts(child, 0);
  assert.ok(timers.every((timer) => timer.cleared));
  commandTimer.callback();
  child.stdout.emit("data", Buffer.from("\n"));
  child.stderr.emit("data", Buffer.from("late stderr"));
  unsubscribe();
  assert.deepEqual(events, []);
  assert.deepEqual(child.signals, []);
});

test("readiness preserves a partial record across CRLF and blank lines", async () => {
  const child = new FakeChildProcess();
  const opening = new PiRpcSessionRunner({ spawnProcess: () => child }).open(openOptions());
  child.stdout.emit("data", Buffer.from('{"type":"response","id":"readiness","command":"get_state","success":true}\r\n\r\n{"type":"message_'));
  const session = await opening;
  const seen: string[] = [];
  session.subscribe((event) => seen.push(event.type));
  const accepted = session.prompt("next").then(() => { seen.push("acknowledged"); });
  const { id } = JSON.parse(child.stdin.writes.at(-1) ?? "") as { id: string };
  child.stdout.emit("data", Buffer.from(`end","message":{"role":"assistant","content":[{"type":"text","text":"first"}]}}\r\n${JSON.stringify({ type: "response", id, command: "prompt", success: true })}\r\n`));
  await accepted;
  assert.deepEqual(seen, ["telemetry", "output", "transcript_answer", "acknowledged"]);
  child.close();
});

test("late prompt acknowledgement preserves early transcript delta without changing result capture", async (t) => {
  const child = new FakeChildProcess();
  const session = await openReadySession(child);
  t.after(() => child.close());
  const events: import("../src/session-runner.ts").SessionEvent[] = [];
  session.subscribe((event) => events.push(event));
  const prompt = session.prompt("task");
  const { id } = JSON.parse(child.stdin.writes.at(-1)!) as { id: string };
  const emit = (value: unknown) => child.stdout.emit("data", Buffer.from(`${JSON.stringify(value)}\n`));
  emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "prefix" } });
  emit({ type: "response", id, command: "prompt", success: true });
  await prompt;
  emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: " suffix" } });
  const answers = events.filter((event) => event.type === "transcript_answer");
  assert.deepEqual(answers.map((event) => event.text), ["prefix", "prefix suffix"]);
  assert.equal(answers[0]!.message, answers[1]!.message);
  assert.deepEqual(events.filter((event) => event.type === "output").map((event) => event.text), ["prefix", " suffix"]);
});

test("late readiness write failure does not fail a ready child", async (t) => {
  const child = new FakeChildProcess();
  const { timers, dependencies } = closeTimers();
  let readinessCallback: ((error?: Error | null) => void) | undefined;
  t.mock.method(child.stdin, "write", (data: string, callback?: (error?: Error | null) => void) => {
    child.stdin.writes.push(data);
    if (child.stdin.writes.length === 1) readinessCallback = callback;
    return true;
  });
  let promptPath: string | undefined;
  const opening = new PiRpcSessionRunner({
    ...dependencies,
    spawnProcess(_command, args) {
      promptPath = argumentValue([...args], "--append-system-prompt");
      return child;
    },
  }).open(openOptions());
  assert.ok(promptPath && existsSync(promptPath));
  child.stdout.emit("data", Buffer.from('{"type":"response","id":"readiness","command":"get_state","success":true}\n'));
  const session = await opening;
  assert.equal(existsSync(promptPath), false);
  assert.ok(timers.every((timer) => timer.cleared));
  assert.ok(readinessCallback);
  readinessCallback(new Error("late readiness write failure"));
  const prompting = session.prompt("still usable");
  const { id } = JSON.parse(child.stdin.writes.at(-1) ?? "") as { id: string };
  child.stdout.emit("data", Buffer.from(`${JSON.stringify({ type: "response", id, command: "prompt", success: true })}\n`));
  await prompting;
  let exited = false;
  void session.closed.then(() => { exited = true; });
  const failed = assert.rejects(session.abort(), { name: "SessionChannelFailureError" });
  child.stdin.emit("error", new Error("fresh stdin failure"));
  await failed;
  assert.equal(exited, false);
  child.close();
  assert.equal((await session.closed).expected, false);
});

test("a prompt acknowledged during active capture does not reset it", async () => {
  const child = new FakeChildProcess();
  const session = await openReadySession(child);
  const events: import("../src/session-runner.ts").SessionEvent[] = [];
  session.subscribe((event) => events.push(event));
  const emit = (event: unknown) => child.stdout.emit("data", Buffer.from(`${JSON.stringify(event)}\n`));
  const prompt = async (message: string, startsNewGeneration = true) => {
    const accepted = session.prompt(message, startsNewGeneration);
    const { id } = JSON.parse(child.stdin.writes.at(-1) ?? "") as { id: string };
    emit({ type: "response", id, command: "prompt", success: true });
    await accepted;
  };
  await prompt("first");
  emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "first output" }], usage: { output: 3 } } });
  child.stderr.emit("data", Buffer.from("first stderr"));
  const report = { type: "tool_execution_start", toolName: "subagent_report", toolCallId: "first-report", args: { kind: "progress", message: "working" } };
  emit(report);
  await prompt("while active");
  emit(report);
  emit({ type: "agent_settled" });
  const settled = events.find((event) => event.type === "settled");
  assert.ok(settled);
  assert.equal(settled.result.output, "first output");
  assert.equal(settled.result.stderr, "first stderr");
  assert.equal(settled.result.usage.output, 3);
  await prompt("same-generation idle reply", false);
  emit(report);
  assert.equal(events.filter((event) => event.type === "report").length, 1);
  child.close();
});

test("a later authoritative assistant message clears a prior error state", async () => {
  const child = new FakeChildProcess();
  const session = await openReadySession(child);
  const events: unknown[] = [];
  session.subscribe((event) => events.push(event));
  const emit = (event: unknown): void => { child.stdout.emit("data", Buffer.from(`${JSON.stringify(event)}\n`)); };

  const prompting = session.prompt("Review this change");
  const prompt = JSON.parse(child.stdin.writes[1] ?? "") as { id: string };
  emit({ id: prompt.id, type: "response", command: "prompt", success: true });
  emit({ type: "message_end", message: {
    role: "assistant", content: [], errorMessage: "first error".repeat(20_000),
  } });
  emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "recovered" }] } });
  emit({ type: "agent_settled" });
  await prompting;

  const settled = events.find((event): event is { type: "settled"; result: Record<string, unknown> } =>
    event !== null && typeof event === "object" && (event as { type?: unknown }).type === "settled",
  );
  assert.ok(settled);
  assert.equal(settled.result.output, "recovered");
  assert.equal(settled.result.errorMessage, undefined);
  assert.equal(settled.result.errorTruncation, undefined);
});

const RPC_WIRE_RECORD_MAX_BYTES = 128 * 1024;

const messageEndWireRecord = (bytes: number): string => {
  const event = (text: string) => JSON.stringify({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text }] },
  });
  const empty = event("");
  return event("x".repeat(bytes - Buffer.byteLength(empty, "utf8")));
};

test("oversized UTF-8 message_end records are discarded identically whole or split and later records recover", async () => {
  const secret = `PRIVATE_OVERSIZED_${"😀".repeat(35_000)}`;
  const oversized = Buffer.from(`${JSON.stringify({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: secret }] },
  })}\n`);
  assert.ok(oversized.byteLength > RPC_WIRE_RECORD_MAX_BYTES);

  const run = async (chunks: Buffer[]) => {
    const child = new FakeChildProcess();
    const session = await openReadySession(child, { now: () => 123 });
    const events: unknown[] = [];
    session.subscribe((event) => events.push(event));
    const prompting = session.prompt("Review this change");
    const prompt = JSON.parse(child.stdin.writes[1] ?? "") as { id: string };
    child.stdout.emit("data", Buffer.from(`${JSON.stringify({ id: prompt.id, type: "response", command: "prompt", success: true })}\n`));
    await prompting;
    child.stdout.emit("data", Buffer.from(`${JSON.stringify({ type: "message_start", message: { role: "assistant" } })}\n${JSON.stringify({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "delta preview" },
    })}\n`));
    for (const chunk of chunks) child.stdout.emit("data", chunk);
    child.stdout.emit("data", Buffer.from(`${JSON.stringify({ type: "message_start", message: { role: "assistant" } })}\n${JSON.stringify({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: "recovered" }] },
    })}\n${JSON.stringify({ type: "agent_settled" })}\n`));
    return events;
  };

  const whole = await run([oversized]);
  assert.deepEqual(whole.filter((event) => (event as { type?: unknown }).type === "output"), [
    { type: "output", text: "delta preview" },
    { type: "output", text: "recovered" },
  ]);
  const answers = whole.filter((event): event is { type: "transcript_answer"; message: number; text: string } =>
    (event as { type?: unknown }).type === "transcript_answer");
  assert.deepEqual(answers.map((event) => event.text), ["delta preview", "recovered"]);
  assert.ok(answers[1]!.message > answers[0]!.message);
  const settled = whole.find((event): event is { type: "settled"; result: Record<string, unknown> } =>
    event !== null && typeof event === "object" && (event as { type?: unknown }).type === "settled",
  );
  assert.ok(settled);
  assert.equal(settled.result.output, "recovered");
  assert.equal(settled.result.malformedEventCount, 1);
  assert.doesNotMatch(JSON.stringify(whole), /PRIVATE_OVERSIZED/u);

  const emojiStart = oversized.indexOf(Buffer.from("😀", "utf8"));
  for (const splitAt of [1, 2, 3, 17, 127, emojiStart + 1, 50 * 1024 + 1, oversized.byteLength - 1]) {
    assert.deepEqual(await run([oversized.subarray(0, splitAt), oversized.subarray(splitAt)]), whole, `split at byte ${splitAt}`);
  }
});

test("accepts an exact wire-record boundary and rejects boundary plus one", async () => {
  const acceptedChild = new FakeChildProcess();
  const acceptedSession = await openReadySession(acceptedChild);
  const acceptedEvents: unknown[] = [];
  acceptedSession.subscribe((event) => acceptedEvents.push(event));
  const acceptedPrompting = acceptedSession.prompt("Review this change");
  const acceptedPrompt = JSON.parse(acceptedChild.stdin.writes[1] ?? "") as { id: string };
  acceptedChild.stdout.emit("data", Buffer.from(`${JSON.stringify({ id: acceptedPrompt.id, type: "response", command: "prompt", success: true })}\n`));
  await acceptedPrompting;
  const exact = messageEndWireRecord(RPC_WIRE_RECORD_MAX_BYTES);
  assert.equal(Buffer.byteLength(exact, "utf8"), RPC_WIRE_RECORD_MAX_BYTES);
  acceptedChild.stdout.emit("data", Buffer.from(`${exact}\n${JSON.stringify({ type: "agent_settled" })}\n`));
  const accepted = acceptedEvents.find((event): event is { type: "settled"; result: Record<string, unknown> } =>
    event !== null && typeof event === "object" && (event as { type?: unknown }).type === "settled",
  );
  assert.ok(accepted);
  assert.equal(accepted.result.malformedEventCount, 0);

  const rejectedChild = new FakeChildProcess();
  const rejectedSession = await openReadySession(rejectedChild);
  const rejectedEvents: unknown[] = [];
  rejectedSession.subscribe((event) => rejectedEvents.push(event));
  const rejectedPrompting = rejectedSession.prompt("Review this change");
  const rejectedPrompt = JSON.parse(rejectedChild.stdin.writes[1] ?? "") as { id: string };
  rejectedChild.stdout.emit("data", Buffer.from(`${JSON.stringify({ id: rejectedPrompt.id, type: "response", command: "prompt", success: true })}\n`));
  await rejectedPrompting;
  const oneOver = messageEndWireRecord(RPC_WIRE_RECORD_MAX_BYTES + 1);
  assert.equal(Buffer.byteLength(oneOver, "utf8"), RPC_WIRE_RECORD_MAX_BYTES + 1);
  rejectedChild.stdout.emit("data", Buffer.from(`${oneOver}\n${JSON.stringify({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "recovered" }] },
  })}\n${JSON.stringify({ type: "agent_settled" })}\n`));
  const rejected = rejectedEvents.find((event): event is { type: "settled"; result: Record<string, unknown> } =>
    event !== null && typeof event === "object" && (event as { type?: unknown }).type === "settled",
  );
  assert.ok(rejected);
  assert.equal(rejected.result.output, "recovered");
  assert.equal(rejected.result.malformedEventCount, 1);
});

test("does not parse a huge one-chunk wire record before discarding it", async (t) => {
  const child = new FakeChildProcess();
  const session = await openReadySession(child);
  const events: unknown[] = [];
  session.subscribe((event) => events.push(event));
  const prompting = session.prompt("Review this change");
  const prompt = JSON.parse(child.stdin.writes[1] ?? "") as { id: string };
  child.stdout.emit("data", Buffer.from(`${JSON.stringify({ id: prompt.id, type: "response", command: "prompt", success: true })}\n`));
  await prompting;

  const originalParse = JSON.parse;
  let oversizedParseCalls = 0;
  t.mock.method(JSON, "parse", ((text: string) => {
    if (Buffer.byteLength(text, "utf8") > RPC_WIRE_RECORD_MAX_BYTES) oversizedParseCalls += 1;
    return originalParse(text);
  }) as typeof JSON.parse);
  child.stdout.emit("data", Buffer.from(`${"PRIVATE_HUGE_RECORD".repeat(250_000)}\n${JSON.stringify({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "recovered" }] },
  })}\n${JSON.stringify({ type: "agent_settled" })}\n`));

  assert.equal(oversizedParseCalls, 0);
  const settled = events.find((event): event is { type: "settled"; result: Record<string, unknown> } =>
    event !== null && typeof event === "object" && (event as { type?: unknown }).type === "settled",
  );
  assert.ok(settled);
  assert.equal(settled.result.output, "recovered");
  assert.equal(settled.result.malformedEventCount, 1);
});

test("an oversized partial stdout record discards its valid-looking suffix until a newline", async () => {
  const child = new FakeChildProcess();
  const session = await openReadySession(child);
  const events: unknown[] = [];
  session.subscribe((event) => events.push(event));

  const prompting = session.prompt("Review this change");
  const prompt = JSON.parse(child.stdin.writes[1] ?? "") as { id: string };
  child.stdout.emit("data", Buffer.from(`${JSON.stringify({ id: prompt.id, type: "response", command: "prompt", success: true })}\n`));
  child.stdout.emit("data", Buffer.from("x".repeat(RPC_WIRE_RECORD_MAX_BYTES + 1)));
  child.stdout.emit("data", Buffer.from(`${JSON.stringify({ type: "agent_settled" })}\n${JSON.stringify({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: "after discard" }] },
  })}\n${JSON.stringify({ type: "agent_settled" })}\n`));
  await prompting;

  const settled = events.filter((event): event is { type: "settled"; result: Record<string, unknown> } =>
    event !== null && typeof event === "object" && (event as { type?: unknown }).type === "settled",
  );
  assert.equal(settled.length, 1);
  const result = settled[0]?.result;
  assert.ok(result);
  assert.equal(result.output, "after discard");
  assert.equal(result.malformedEventCount, 1);
});

test("split multibyte stderr survives settlement and prompt reset without replacement characters", async () => {
  const child = new FakeChildProcess();
  const session = await openReadySession(child);
  const events: unknown[] = [];
  session.subscribe((event) => events.push(event));
  const emit = (event: unknown): void => { child.stdout.emit("data", Buffer.from(`${JSON.stringify(event)}\n`)); };
  const euro = Buffer.from("€");

  const firstPrompting = session.prompt("First task");
  const firstPrompt = JSON.parse(child.stdin.writes[1] ?? "") as { id: string };
  emit({ id: firstPrompt.id, type: "response", command: "prompt", success: true });
  child.stderr.emit("data", euro.subarray(0, 2));
  emit({ type: "agent_settled" });
  await firstPrompting;

  const secondPrompting = session.prompt("Second task");
  const secondPrompt = JSON.parse(child.stdin.writes[2] ?? "") as { id: string };
  emit({ id: secondPrompt.id, type: "response", command: "prompt", success: true });
  child.stderr.emit("data", euro.subarray(2));
  emit({ type: "agent_settled" });
  await secondPrompting;

  const settled = events.filter((event): event is { type: "settled"; result: Record<string, unknown> } =>
    event !== null && typeof event === "object" && (event as { type?: unknown }).type === "settled",
  );
  assert.equal(settled.length, 2);
  assert.equal(settled[0]?.result.stderr, "");
  assert.equal(settled[1]?.result.stderr, "€");
  assert.doesNotMatch(JSON.stringify(settled), /\uFFFD/u);
});

test("accepted steer retains the active generation capture", async () => {
  const child = new FakeChildProcess();
  const session = await openReadySession(child);
  const events: unknown[] = [];
  session.subscribe((event) => events.push(event));
  const emit = (event: unknown): void => { child.stdout.emit("data", Buffer.from(`${JSON.stringify(event)}\n`)); };

  const prompting = session.prompt("Review this change");
  const prompt = JSON.parse(child.stdin.writes[1] ?? "") as { id: string };
  emit({ id: prompt.id, type: "response", command: "prompt", success: true });
  child.stdout.emit("data", Buffer.from("not json\n"));
  emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "first output" }], usage: { input: 3 } } });
  const steering = session.steer("Keep going");
  const steer = JSON.parse(child.stdin.writes[2] ?? "") as { id: string };
  emit({ id: steer.id, type: "response", command: "steer", success: true });
  await steering;
  emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "final output" }], usage: { output: 5 } } });
  emit({ type: "agent_settled" });
  await prompting;

  const settled = events.find((event): event is { type: "settled"; result: Record<string, unknown> } =>
    event !== null && typeof event === "object" && (event as { type?: unknown }).type === "settled",
  );
  assert.ok(settled);
  assert.equal(settled.result.output, "final output");
  assert.deepEqual(settled.result.usage, { input: 3, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 2 });
  assert.equal(settled.result.malformedEventCount, 1);
});

test("settles readiness when private prompt cleanup fails", async (t) => {
  const child = new FakeChildProcess();
  const runner = new PiRpcSessionRunner({
    spawnProcess(_command, args) {
      child.args = [...args];
      return child;
    },
  });
  const originalRmSync = fs.rmSync;
  t.mock.method(fs, "rmSync", () => {
    throw new Error("prompt cleanup failed");
  });
  syncBuiltinESMExports();

  let promptPath: string | undefined;
  try {
    const opening = runner.open(openOptions());
    promptPath = argumentValue(child.args, "--append-system-prompt");
    assert.ok(promptPath);
    assert.doesNotThrow(() => {
      child.stdout.emit("data", Buffer.from(`${JSON.stringify({
        id: "readiness",
        type: "response",
        command: "get_state",
        success: true,
      })}\n`));
    });
    await opening;
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    if (promptPath) originalRmSync(dirname(promptPath), { recursive: true, force: true });
  }
});
