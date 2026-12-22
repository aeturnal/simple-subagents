import assert from "node:assert/strict";
import test from "node:test";
import { Check } from "typebox/value";
import {
  AgentsParams,
  ControlParams,
  InboxParams,
  SendParams,
  StartParams,
  startParamsFor,
  StatusParams,
  WaitParams,
  controlJobs,
  listAgents,
  readInbox,
  registerSubagentTools,
  sendJob,
  startJobs,
  statusJobs,
  waitJobs,
  type PublicJobDetail,
  type ToolDetails,
  type ToolServices,
  type WriteConfirmation,
} from "../src/tools.ts";
import {
  createSimpleSubagentsExtension,
  type ExtensionDependencies,
} from "../src/index.js";
import { SubagentManager, type SubagentSessionSnapshot } from "../src/subagent-manager.js";
import { PiRpcSessionRunner, SessionChannelFailureError, type SessionResult } from "../src/session-runner.js";
import { ControlledSession, ControlledSessionRunner } from "./helpers/controlled-session.ts";
import { COLLECTED_OUTPUT_MAX_BYTES, formatCollectedResult } from "../src/output.ts";
import {
  REPORT_INBOX_MAX_BYTES,
  REPORT_INBOX_MAX_ITEMS,
  REPORT_MAX_BYTES,
  REPORT_RECORD_FIXED_BYTES,
  TASK_MAX_BYTES,
} from "../src/types.ts";
import type { AgentProfile, SubagentSession, UsageStats } from "../src/types.js";

const usage = (): UsageStats => ({ input: 1, output: 2, cacheRead: 3, cacheWrite: 4, cost: 0.5, turns: 1 });
const profile: AgentProfile = {
  name: "reviewer",
  description: "Reviews code",
  systemPrompt: "PRIVATE_PROFILE_PROMPT",
  source: "user",
};

const completed = (output = "finished output", overrides: Partial<SessionResult> = {}): SessionResult => ({
  output,
  stderr: "",
  usage: usage(),
  model: "test-model",
  malformedEventCount: 0,
  ...overrides,
});

const settle = (runner: ControlledSessionRunner, index: number, result = completed()): void => {
  runner.sessions[index]?.emit({ type: "settled", result });
};

const flush = async (): Promise<void> => {
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
};

const text = (result: { content: Array<{ type: string; text?: string }> }): string => result.content[0]?.text ?? "";

const PUBLIC_JOB_DETAIL_KEYS = new Set<keyof PublicJobDetail>([
  "id",
  "state",
  "sessionState",
  "generationNumber",
  "workState",
  "resultState",
  "task",
  "launchModel",
  "launchThinkingLevel",
  "launchThinkingSource",
]);

const assertPublicJobDetails = (details: ToolDetails): void => {
  for (const job of details.jobs) {
    assert.ok(Object.keys(job).every((key) => PUBLIC_JOB_DETAIL_KEYS.has(key as keyof PublicJobDetail)));
  }
  assert.doesNotMatch(
    JSON.stringify(details.jobs),
    /PRIVATE_PROFILE_PROMPT|PRIVATE_OUTPUT|PRIVATE_STDERR|PRIVATE_ERROR|PRIVATE_PROGRESS|PRIVATE_MALFORMED/u,
  );
};

const createServices = (runner = new ControlledSessionRunner(), overrides: Partial<ToolServices> = {}): { services: ToolServices; runner: ControlledSessionRunner } => {
  const manager = new SubagentManager({ runner });
  const services: ToolServices = {
    manager,
    getProfiles: async () => new Map([["generic", { ...profile, name: "generic", source: "builtin" as const }], [profile.name, profile]]),
    confirmWritable: async () => "approved",
    defaults: () => ({ cwd: "/workspace", parentModel: "parent/model", thinkingLevel: "high" }),
    ...overrides,
  };
  return { services, runner };
};

class SynchronousHelpReplySession extends ControlledSession {
  constructor(private readonly reportsNewHelp: boolean) {
    super();
  }

  override async prompt(message: string): Promise<void> {
    await super.prompt(message);
    if (message !== "PRIVATE_HELP_REPLY") return;
    if (this.reportsNewHelp) {
      this.emit({ type: "report", reportId: "new-help", kind: "help_request", message: "PRIVATE_NEW_HELP_QUESTION", timestamp: 102 });
    }
    this.emit({ type: "settled", result: completed("reply complete") });
  }
}

class SynchronousHelpReplyRunner {
  readonly sessions: SynchronousHelpReplySession[] = [];

  constructor(private readonly reportsNewHelp: boolean) {}

  async open(): Promise<SynchronousHelpReplySession> {
    const session = new SynchronousHelpReplySession(this.reportsNewHelp);
    this.sessions.push(session);
    return session;
  }
}

const createSynchronousHelpReplyServices = (reportsNewHelp: boolean): { services: ToolServices; runner: SynchronousHelpReplyRunner } => {
  const runner = new SynchronousHelpReplyRunner(reportsNewHelp);
  const manager = new SubagentManager({ runner });
  return {
    runner,
    services: {
      manager,
      getProfiles: async () => new Map([["generic", { ...profile, name: "generic", source: "builtin" as const }], [profile.name, profile]]),
      confirmWritable: async () => "approved",
      defaults: () => ({ cwd: "/workspace", parentModel: "parent/model", thinkingLevel: "high" }),
    },
  };
};

test("startJobs returns a persistent session snapshot after opening generation one", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner, now: () => 100 });
  const services = {
    manager,
    getProfiles: async () => new Map([["generic", { ...profile, name: "generic", source: "builtin" as const }]]),
    confirmWritable: async () => "approved" as const,
    defaults: () => ({ cwd: "/workspace", parentModel: "parent/model", thinkingLevel: "high" }),
  } as unknown as ToolServices;

  const result = await startJobs({ tasks: [{ task: "inspect this" }] }, services, {} as never);

  assert.deepEqual(runner.sessions[0]?.prompts, ["inspect this"]);
  assert.equal(manager.get("job-1")?.state, "open");
  assert.equal(manager.get("job-1")?.generation.number, 1);
  assert.equal(manager.get("job-1")?.generation.state, "running");
  assert.deepEqual(result.details.jobs, [{
    id: "job-1",
    state: "running",
    sessionState: "open",
    generationNumber: 1,
    workState: "running",
    resultState: "none",
    task: "inspect this",
    launchModel: "parent/model",
    launchThinkingLevel: "high",
    launchThinkingSource: "parent",
  }]);
});

test("listAgents returns bounded public profiles without private discovery data", async () => {
  const secretProfile: AgentProfile = {
    name: "reviewer",
    description: "Review changed code",
    systemPrompt: "SECRET PROMPT",
    source: "user",
    model: "anthropic/sonnet",
    tools: ["read", "grep"],
    filePath: "/secret/agents/reviewer.md",
  };
  const { services } = createServices(undefined, {
    getProfiles: async () => new Map([
      ["generic", { ...profile, name: "generic", description: "Generic coding agent", source: "builtin" as const }],
      ["reviewer", secretProfile],
    ]),
  });

  const result = await listAgents(services);
  const serialized = JSON.stringify(result);

  assert.deepEqual(result.details.profiles?.map((entry) => entry.name), ["generic", "reviewer"]);
  assert.equal(result.details.omittedProfiles, 0);
  assert.match(text(result), /Available subagent profiles/);
  assert.match(text(result), /reviewer — Review changed code/);
  assert.doesNotMatch(serialized, /SECRET PROMPT|\/secret\/agents|systemPrompt|filePath/);
  assert.deepEqual(result.details.jobs, []);
  assert.deepEqual(result.details.diagnostics, []);
});

test("start task schema accepts the exact ASCII limit and rejects one additional character", async () => {
  const exactTask = "a".repeat(TASK_MAX_BYTES);
  const oneOverTask = "a".repeat(TASK_MAX_BYTES + 1);
  const { services, runner } = createServices();

  assert.equal(Check(StartParams, { tasks: [{ task: exactTask }] }), true);
  assert.equal(Check(StartParams, { tasks: [{ task: oneOverTask }] }), false);

  await startJobs({ tasks: [{ task: exactTask }] }, services, {} as never);
  assert.equal(runner.sessions[0]?.prompts[0], exactTask);
  assert.equal(Buffer.byteLength(services.manager.get("job-1")?.request.task ?? "", "utf8"), TASK_MAX_BYTES);
});

test("startJobs rejects oversized UTF-8 task text before writable confirmation or manager mutation", async () => {
  const oversizedTask = `PRIVATE_OVERSIZED_TASK_${"😀".repeat(Math.ceil(TASK_MAX_BYTES / 4))}`;
  let confirmations = 0;
  const { services, runner } = createServices(undefined, {
    confirmWritable: async () => {
      confirmations += 1;
      return "approved";
    },
  });

  assert.ok(oversizedTask.length <= TASK_MAX_BYTES);
  assert.ok(Buffer.byteLength(oversizedTask, "utf8") > TASK_MAX_BYTES);
  assert.equal(Check(StartParams, { tasks: [{ task: oversizedTask, writeAccess: true }] }), true);
  const result = await startJobs({ tasks: [{ task: oversizedTask, writeAccess: true }] }, services, {} as never);

  assert.equal(text(result), `Task exceeds ${TASK_MAX_BYTES} UTF-8 bytes.`);
  assert.deepEqual(result.details.diagnostics, [`Task exceeds ${TASK_MAX_BYTES} UTF-8 bytes.`]);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_OVERSIZED_TASK/u);
  assert.equal(confirmations, 0);
  assert.deepEqual(services.manager.list(), []);
  assert.equal(runner.openCalls.length, 0);
});

test("subagent tools return a fixed safe diagnostic for reserved task and message input", async () => {
  const { services, runner } = createServices();

  const started = await startJobs({ tasks: [{ task: " \t/simple-subagent-shutdown --now" }] }, services, {} as never);
  assert.equal(text(started), "This message is reserved for internal use.");
  assert.deepEqual(started.details.diagnostics, ["This message is reserved for internal use."]);
  assert.doesNotMatch(JSON.stringify(started), /simple-subagent-shutdown/u);
  assert.deepEqual(services.manager.list(), []);
  assert.equal(runner.openCalls.length, 0);

  await startJobs({ tasks: [{ task: "ordinary task" }] }, services, {} as never);
  const sent = await sendJob({ id: "job-1", message: "/simple-subagent-shutdown" }, services);
  assert.equal(text(sent), "This message is reserved for internal use.");
  assert.deepEqual(sent.details.diagnostics, ["This message is reserved for internal use."]);
  assert.doesNotMatch(JSON.stringify(sent), /simple-subagent-shutdown/u);
  assert.equal(services.manager.get("job-1")?.queuedFollowUp, false);
  assert.deepEqual(runner.sessions[0]?.prompts, ["ordinary task"]);
  assert.deepEqual(runner.sessions[0]?.steers, []);
});

test("startJobs applies generic read-only defaults and reports every created ID", async () => {
  const { services, runner } = createServices();

  const result = await startJobs({ tasks: [{ task: "inspect this" }, { task: "review this", agent: "reviewer", cwd: "/other" }] }, services, {} as never);

  assert.match(text(result), /Started 2 jobs/);
  assert.deepEqual(result.details.jobs.map((job) => job.id), ["job-1", "job-2"]);
  assertPublicJobDetails(result.details);
  assert.deepEqual(services.manager.list().map((session) => session.request), [
    { task: "inspect this", agent: "generic", writeAccess: false, cwd: undefined, model: undefined },
    { task: "review this", agent: "reviewer", writeAccess: false, cwd: "/other", model: undefined },
  ]);
  assert.deepEqual(runner.openCalls.map((call) => call.cwd), ["/workspace", "/other"]);
});

test("start schema hides thinking overrides unless explicitly enabled", () => {
  const disabled = startParamsFor(false);
  const enabled = startParamsFor(true);
  const overrideInput = {
    tasks: [{ task: "review", thinkingLevel: "high" }],
  };

  assert.equal(Check(disabled, overrideInput), false);
  assert.equal(Check(enabled, overrideInput), true);
  assert.equal(Check(disabled, { tasks: [{ task: "review" }] }), true);
  assert.equal(Check(enabled, { tasks: [{ task: "review", thinkingLevel: "high" }] }), true);
  assert.equal(Check(disabled, { tasks: [{ task: "review" }], tasts: [] }), false);
  assert.equal(Check(enabled, { tasks: [{ task: "review", thinkingLevel: "high" }], tasts: [] }), false);

  const disabledTask = disabled.properties.tasks.items as unknown as {
    additionalProperties: boolean;
    properties: Record<string, unknown>;
  };
  const enabledTask = enabled.properties.tasks.items as unknown as {
    additionalProperties: boolean;
    properties: Record<string, unknown>;
  };
  assert.equal(disabledTask.additionalProperties, false);
  assert.equal(enabledTask.additionalProperties, false);
  assert.equal("thinkingLevel" in disabledTask.properties, false);
  assert.equal("thinkingLevel" in enabledTask.properties, true);
});

test("startJobs bounds public detail previews", async () => {
  const { services } = createServices();
  const result = await startJobs({
    tasks: [{ task: "t".repeat(2_000), model: "m".repeat(2_000) }],
  }, services, {} as never);

  assertPublicJobDetails(result.details);
  for (const job of result.details.jobs) {
    assert.ok(Buffer.byteLength(job.id, "utf8") <= 512);
    assert.ok(Buffer.byteLength(job.task, "utf8") <= 512);
    if (job.launchModel) assert.ok(Buffer.byteLength(job.launchModel, "utf8") <= 512);
  }
});

test("startJobs forwards per-job overrides and renders launch selections immediately", async () => {
  const { services, runner } = createServices();
  const result = await startJobs({
    tasks: [{ task: "review", agent: "reviewer", model: "ollama/llama3.1:8b", thinkingLevel: "low" }],
  }, services, {} as never, true);

  assert.deepEqual(services.manager.get("job-1")?.request, {
    task: "review",
    agent: "reviewer",
    writeAccess: false,
    cwd: undefined,
    model: "ollama/llama3.1:8b",
    thinkingLevel: "low",
  });
  assert.equal(result.details.jobs[0]?.launchModel, "ollama/llama3.1:8b");

  const pi = new FakePi();
  registerSubagentTools(pi as never, services, true);
  const rendered = pi.tools.get("subagent_start")?.renderResult(
    result,
    { expanded: true },
    { fg: (_color: string, value: string) => value },
  ).render(160).join("\n") ?? "";
  assert.match(rendered, /Launch model: ollama\/llama3\.1:8b/);
  assert.match(rendered, /Launch thinking: low \(job override\)/);
});

test("startJobs strips disabled overrides and preserves enabled overrides", async () => {
  const disabled = createServices();
  const injected = {
    tasks: [{
      task: "review disabled",
      agent: "reviewer",
      model: "ollama/llama3.1:8b",
      thinkingLevel: "low" as const,
    }],
  };

  const disabledResult = await startJobs(
    injected,
    disabled.services,
    {} as never,
  );
  assert.deepEqual(disabled.services.manager.get("job-1")?.request, {
    task: "review disabled",
    agent: "reviewer",
    writeAccess: false,
    cwd: undefined,
    model: "ollama/llama3.1:8b",
  });
  assert.equal(disabledResult.details.jobs[0]?.launchThinkingSource, "parent");
  assert.equal(disabledResult.details.jobs[0]?.launchThinkingLevel, "high");

  const enabled = createServices();
  const enabledResult = await startJobs(
    { tasks: [{ ...injected.tasks[0], task: "review enabled" }] },
    enabled.services,
    {} as never,
    true,
  );
  assert.equal(enabled.services.manager.get("job-1")?.request.thinkingLevel, "low");
  assert.equal(enabledResult.details.jobs[0]?.launchThinkingSource, "job");
  assert.equal(enabledResult.details.jobs[0]?.launchThinkingLevel, "low");
});

test("registered enabled start renders the job model and thinking override", async () => {
  const pi = new FakePi();
  const { services } = createServices();
  registerSubagentTools(pi as never, services, true);
  const start = pi.tools.get("subagent_start");
  assert.ok(start);

  const result = await start.execute(
    "call",
    { tasks: [{ task: "review enabled rendering", model: "ollama/llama3.1:8b", thinkingLevel: "low" }] },
    undefined,
    undefined,
    {} as never,
  );
  const rendered = start.renderResult(
    result,
    { expanded: true },
    { fg: (_color: string, value: string) => value },
  ).render(160).join("\n");

  assert.match(rendered, /Launch model: ollama\/llama3\.1:8b/);
  assert.match(rendered, /Launch thinking: low \(job override\)/);
});

test("startJobs validates an over-eight batch without starting any jobs", async () => {
  const { services, runner } = createServices();
  const result = await startJobs({ tasks: Array.from({ length: 9 }, (_, index) => ({ task: `task ${index}` })) }, services, {} as never);

  assert.match(text(result), /at most 8/i);
  assert.deepEqual(result.details.jobs, []);
  assert.equal(runner.openCalls.length, 0);
});

test("startJobs asks once only for an approved writable batch", async () => {
  let confirmations = 0;
  const { services, runner } = createServices(undefined, {
    confirmWritable: async (requests) => {
      confirmations += 1;
      assert.deepEqual(requests.map((request) => request.task), ["write one", "write two"]);
      return "approved";
    },
  });

  const readOnly = await startJobs({ tasks: [{ task: "read" }] }, services, {} as never);
  const approved = await startJobs({ tasks: [{ task: "write one", writeAccess: true }, { task: "write two", writeAccess: true }] }, services, {} as never);

  assert.match(text(readOnly), /Started 1 job/);
  assert.match(text(approved), /Started 2 jobs/);
  assert.equal(confirmations, 1);
  assert.equal(runner.openCalls.length, 3);
});

test("startJobs reports writable jobs declined without enqueueing", async () => {
  const { services, runner } = createServices(undefined, {
    confirmWritable: async () => "declined",
  });

  const declined = await startJobs({ tasks: [{ task: "write", writeAccess: true }] }, services, {} as never);

  assert.equal(declined.content[0]?.text, "Writable jobs were declined.");
  assert.deepEqual(declined.details.diagnostics, ["Writable jobs were declined."]);
  assert.deepEqual(services.manager.list(), []);
  assert.equal(runner.openCalls.length, 0);
});

test("startJobs reports writable confirmation requiring interactive UI without enqueueing", async () => {
  const { services, runner } = createServices(undefined, {
    confirmWritable: async () => "unavailable",
  });

  const unavailable = await startJobs({ tasks: [{ task: "write", writeAccess: true }] }, services, {} as never);

  assert.equal(unavailable.content[0]?.text, "Writable confirmation requires interactive UI.");
  assert.deepEqual(unavailable.details.diagnostics, ["Writable confirmation requires interactive UI."]);
  assert.deepEqual(services.manager.list(), []);
  assert.equal(runner.openCalls.length, 0);
});

test("startJobs fails closed for an invalid writable confirmation outcome", async () => {
  const { services, runner } = createServices(undefined, {
    confirmWritable: async () => false as unknown as WriteConfirmation,
  });

  const invalid = await startJobs({ tasks: [{ task: "write", writeAccess: true }] }, services, {} as never);

  assert.equal(invalid.content[0]?.text, "Writable confirmation requires interactive UI.");
  assert.deepEqual(invalid.details.diagnostics, ["Writable confirmation requires interactive UI."]);
  assert.deepEqual(services.manager.list(), []);
  assert.equal(runner.openCalls.length, 0);
});

test("startJobs lists available profiles for an unknown profile without enqueueing", async () => {
  const { services, runner } = createServices();

  const result = await startJobs({ tasks: [{ task: "inspect", agent: "missing" }] }, services, {} as never);

  const expected = "Unknown agent profile: missing. Available profiles: generic, reviewer.";
  assert.equal(text(result), expected);
  assert.deepEqual(result.details.diagnostics, [expected]);
  assert.deepEqual(result.details.jobs, []);
  assert.equal(runner.openCalls.length, 0);
});

test("startJobs sanitizes line breaks in unknown profile diagnostics", async () => {
  const { services, runner } = createServices();

  const result = await startJobs({ tasks: [{ task: "inspect", agent: "bad\nname" }] }, services, {} as never);

  assert.doesNotMatch(text(result), /\n/);
  assert.doesNotMatch(result.details.diagnostics[0] ?? "", /\n/);
  assert.equal(runner.openCalls.length, 0);
});

test("statusJobs returns rich bounded status for one job", async () => {
  const { services, runner } = createServices();
  await startJobs({ tasks: [{ task: "one" }] }, services, {} as never);
  settle(runner, 0, completed("PRIVATE_OUTPUT", {
    stderr: "PRIVATE_STDERR",
    errorMessage: "PRIVATE_ERROR",
  }));
  await flush();

  const result = await statusJobs({ id: "job-1" }, services);
  const content = text(result);

  assert.match(content, /job-1.*completed/);
  assert.match(content, /Task: Task details withheld\./);
  assert.match(content, /Agent: generic.*Access: read-only/);
  assert.match(content, /Launch model: parent\/model/);
  assert.match(content, /Launch thinking: high \(parent session\)/);
  assert.match(content, /Usage: input 1, output 2, cache read 3, cache write 4, cost 0.5, turns 1/);
  assert.match(content, /Result ready.*collect job-1/);
  assert.doesNotMatch(content, /one|PRIVATE_OUTPUT|PRIVATE_STDERR|PRIVATE_ERROR|systemPrompt|stderr|malformed/);
  const details = result.details as ToolDetails & { statuses?: { length: number } };
  assert.equal(details.statuses?.length, 1);
  assert.equal(details.jobs.length, 1);
  assertPublicJobDetails(details);
  assert.ok(Buffer.byteLength(content, "utf8") < 50 * 1024);
});

test("statusJobs exposes only a bounded collected result preview", async () => {
  const { services, runner } = createServices();
  await startJobs({ tasks: [{ task: "collect preview" }] }, services, {} as never);
  settle(runner, 0, completed(`visible result\n\u001b[2J${"😀".repeat(400)} PRIVATE_RESULT_TAIL`, {
    stderr: "PRIVATE_STDERR",
    errorMessage: "PRIVATE_ERROR",
  }));
  await flush();
  services.manager.collect("job-1");

  const result = await statusJobs({ id: "job-1" }, services);
  assert.match(text(result), /Result preview: visible result/u);
  assert.ok(Buffer.byteLength(text(result), "utf8") < 50 * 1024);
  assert.doesNotMatch(text(result), /\u001b|PRIVATE_RESULT_TAIL|PRIVATE_STDERR|PRIVATE_ERROR/u);
});

test("statusJobs groups a bounded list of safe session projections", async () => {
  const sessions: SubagentSessionSnapshot[] = Array.from({ length: 25 }, (_, index) => ({
    id: `job-${index + 1}`,
    request: { task: `PRIVATE_PROMPT_${index + 1}`, agent: "generic", writeAccess: false },
    profile: { name: "generic" },
    state: "open",
    createdAt: 1_000,
    openedAt: 1_500,
    reports: [{ sessionId: `job-${index + 1}`, generation: 1, reportId: `report-${index + 1}`, kind: "progress", message: "PRIVATE_PROGRESS", timestamp: 3_000 }],
    reportBytes: 16,
    omittedReports: 0,
    generation: {
      number: 1,
      state: index % 3 === 0 ? "running" : "completed",
      resultState: index % 3 === 1 ? "ready" : index % 3 === 2 ? "collected" : "none",
      usage: usage(),
      activity: [],
      createdAt: 1_000,
      startedAt: 2_000,
      finishedAt: index % 3 === 0 ? undefined : 3_000,
    },
    launchThinkingSource: "parent",
    queuedFollowUp: false,
    blockedByResult: false,
    cancellable: false,
  }));
  const manager = { list: () => sessions } as unknown as SubagentManager;

  const result = await statusJobs({}, { manager } as ToolServices);

  const details = result.details as ToolDetails & { statuses?: { length: number }; omittedStatuses?: number };
  assert.equal(details.statuses?.length, 20);
  assert.equal(details.omittedStatuses, 5);
  assert.equal(details.jobs.length, 20);
  assert.match(text(result), /5 additional jobs omitted/);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_PROMPT|PRIVATE_PROFILE_PROMPT|PRIVATE_PROGRESS/);
  assertPublicJobDetails(details);
});

test("statusJobs returns an ordinary diagnostic for an unknown ID", async () => {
  const { services } = createServices();
  const result = await statusJobs({ id: "missing" }, services);

  assert.match(text(result), /Unknown job: missing/);
  assert.deepEqual(result.details.jobs, []);
  assert.deepEqual(result.details.diagnostics, ["Unknown job: missing"]);
});

test("unknown job diagnostics use bounded terminal-safe IDs", async () => {
  const { services } = createServices();
  const unsafeId = `job-\u0000\u0001\u0085\u001b[2J\u001b]0;private\u0007${"x".repeat(10_000)}`;
  const results = await Promise.all([
    statusJobs({ id: unsafeId }, services),
    readInbox({ id: unsafeId }, services),
    waitJobs({ ids: [unsafeId] }, services),
    controlJobs({ action: "close", ids: [unsafeId] }, services),
  ]);

  for (const result of results) {
    const displayed = text(result);
    assert.match(displayed, /^((No jobs changed\. )?Unknown job: )job-x+/u);
    assert.ok(Buffer.byteLength(displayed, "utf8") <= Buffer.byteLength("No jobs changed. Unknown job: ", "utf8") + 512);
    assert.doesNotMatch(displayed, /[\u0000-\u001f\u007f-\u009f]/u);
    assert.doesNotMatch(displayed, /private/u);
  }
});

test("subagent_inbox reads one session's reports oldest first and then clears them", async () => {
  const { services, runner } = createServices();
  await startJobs({ tasks: [{ task: "PRIVATE_TASK_ONE" }, { task: "PRIVATE_TASK_TWO" }] }, services, {} as never);
  runner.sessions[1]?.emit({ type: "report", reportId: "later", kind: "progress", message: "later report", timestamp: 30 });
  runner.sessions[0]?.emit({ type: "report", reportId: "help", kind: "help_request", message: "need help", timestamp: 10 });
  runner.sessions[0]?.emit({ type: "report", reportId: "progress", kind: "progress", message: "first progress", timestamp: 20 });

  const result = await readInbox({ id: "job-1" }, services);

  assert.equal(text(result), [
    "Unread subagent reports:",
    "- help · job-1 · gen 1 · help_request · 10",
    "  need help",
    "- progress · job-1 · gen 1 · progress · 20",
    "  first progress",
  ].join("\n"));
  assert.deepEqual(result.details.inboxReports, [
    { id: "help", session: "job-1", generation: 1, kind: "help_request", timestamp: 10 },
    { id: "progress", session: "job-1", generation: 1, kind: "progress", timestamp: 20 },
  ]);
  assert.deepEqual(result.details.omittedReports, [{ session: "job-1", omittedReports: 0 }]);
  assert.deepEqual(services.manager.get("job-1")?.reports, []);
  assert.equal(services.manager.get("job-2")?.reports.length, 1);
  assert.equal(services.manager.get("job-1")?.state, "open");
  assert.equal(services.manager.get("job-1")?.generation.resultState, "none");
  assert.equal(runner.sessions[0]?.closeCalls, 0);
});

test("subagent_inbox reads all sessions in deterministic oldest order", async () => {
  const { services, runner } = createServices();
  await startJobs({ tasks: [{ task: "one" }, { task: "two" }] }, services, {} as never);
  runner.sessions[1]?.emit({ type: "report", reportId: "second", kind: "progress", message: "second", timestamp: 20 });
  runner.sessions[0]?.emit({ type: "report", reportId: "first", kind: "progress", message: "first", timestamp: 10 });

  const result = await readInbox({}, services);

  assert.deepEqual(result.details.inboxReports?.map((report) => report.id), ["first", "second"]);
  assert.deepEqual(result.details.omittedReports, [
    { session: "job-1", omittedReports: 0 },
    { session: "job-2", omittedReports: 0 },
  ]);
  assert.deepEqual(services.manager.list().map((session) => session.reports), [[], []]);
});

test("subagent_inbox returns a clear result on an empty or already-read inbox", async () => {
  const { services, runner } = createServices();
  await startJobs({ tasks: [{ task: "one" }] }, services, {} as never);
  const empty = await readInbox({}, services);
  runner.sessions[0]?.emit({ type: "report", reportId: "once", kind: "progress", message: "once", timestamp: 10 });
  await readInbox({ id: "job-1" }, services);
  const second = await readInbox({ id: "job-1" }, services);

  for (const result of [empty, second]) {
    assert.equal(text(result), "No unread subagent reports.");
    assert.deepEqual(result.details.inboxReports, []);
    assert.deepEqual(result.details.omittedReports, [{ session: "job-1", omittedReports: 0 }]);
  }
});

test("subagent_inbox exposes cumulative omissions even with no retained reports", async () => {
  let reads = 0;
  const snapshot = { id: "job-1", omittedReports: 3 } as SubagentSessionSnapshot;
  const manager = {
    get: () => snapshot,
    list: () => [snapshot],
    readInbox: () => { reads += 1; return []; },
  } as unknown as SubagentManager;

  const result = await readInbox({ id: "job-1" }, { manager } as ToolServices);

  assert.equal(reads, 1);
  assert.equal(text(result), "No unread subagent reports.\nReports omitted: job-1 (3).");
  assert.deepEqual(result.details.inboxReports, []);
  assert.deepEqual(result.details.omittedReports, [{ session: "job-1", omittedReports: 3 }]);
});

test("subagent_inbox reads once and returns a safe diagnostic for an unknown ID", async () => {
  const { services } = createServices();
  let reads = 0;
  const original = services.manager.readInbox;
  services.manager.readInbox = (id) => {
    reads += 1;
    return original.call(services.manager, id);
  };

  const result = await readInbox({ id: "missing\n\u001b[2J" }, services);

  assert.equal(reads, 0);
  assert.equal(text(result), "Unknown job: missing");
  assert.deepEqual(result.details.inboxReports, []);
  assert.deepEqual(result.details.omittedReports, []);
  assert.doesNotMatch(JSON.stringify(result), /\u001b|\n\\u001b|PRIVATE_PROFILE_PROMPT/u);
});

test("subagent_inbox has a strict boundary and retains only sanitized bounded displayed reports", async () => {
  const pi = new FakePi();
  const { services, runner } = createServices();
  registerSubagentTools(pi as never, services);
  const inbox = pi.tools.get("subagent_inbox");
  assert.ok(inbox);

  assert.equal(Check(InboxParams, {}), true);
  assert.equal(Check(InboxParams, { id: "job-1" }), true);
  assert.equal(Check(InboxParams, { id: "job-1", page: 1 }), false);
  assert.equal(Check(InboxParams, { filter: "progress" }), false);
  assert.equal(Check(InboxParams, { history: true }), false);

  await startJobs({ tasks: [{ task: "PRIVATE_TASK" }] }, services, {} as never);
  const raw = `visible\u001b[2J ${"x".repeat(REPORT_MAX_BYTES * 2)}`;
  runner.sessions[0]?.emit({ type: "report", reportId: "report\u001b[2J", kind: "progress", message: raw, timestamp: 10 });
  const result = await inbox.execute("call", { id: "job-1" }, undefined, undefined, {} as never);
  const rendered = inbox.renderResult(result, { expanded: true }, { fg: (_color: string, value: string) => value }).render(160).join("\n");
  const displayed = result.details.inboxReports[0];

  assert.ok(displayed);
  assert.equal("message" in displayed, false);
  assert.ok(Buffer.byteLength(text(result), "utf8") <= 50 * 1024);
  assert.doesNotMatch(JSON.stringify(result.details), /visible|PRIVATE_TASK|PRIVATE_PROFILE_PROMPT|\u001b/u);
  assert.match(text(result), /visible/);
  assert.match(rendered, /visible/);
  assert.ok(Buffer.byteLength(rendered, "utf8") <= 50 * 1024);
  assert.doesNotMatch(rendered, /\u001b/u);
  assert.doesNotMatch(inbox.renderCall({ id: "job-1\u001b[2J" }, { fg: (_color: string, value: string) => value }).render(160).join("\n"), /\u001b/u);
});

test("subagent_inbox bounds aggregate output for eight full inboxes and many reports", async () => {
  const pi = new FakePi();
  const { services, runner } = createServices();
  registerSubagentTools(pi as never, services);
  const inbox = pi.tools.get("subagent_inbox");
  assert.ok(inbox);

  await startJobs({ tasks: Array.from({ length: 8 }, (_, index) => ({ task: `task-${index}` })) }, services, {} as never);
  const fillSessions = (start: number, end: number): void => {
    for (let sessionIndex = start; sessionIndex < end; sessionIndex += 1) {
      for (let reportIndex = 0; reportIndex < 13; reportIndex += 1) {
        runner.sessions[sessionIndex]?.emit({
          type: "report",
          reportId: `full-${sessionIndex}-${reportIndex}`,
          kind: "progress",
          message: String(sessionIndex).repeat(REPORT_MAX_BYTES),
          timestamp: sessionIndex * 100 + reportIndex,
        });
      }
    }
  };
  fillSessions(0, 4);
  for (let sessionIndex = 0; sessionIndex < 4; sessionIndex += 1) settle(runner, sessionIndex);
  await flush();
  fillSessions(4, 8);

  const full = await inbox.execute("full", {}, undefined, undefined, {} as never);

  assert.equal(full.details.inboxReports.length, 10);
  assert.ok(Buffer.byteLength(text(full), "utf8") <= 50 * 1024);
  assert.equal(services.manager.list().reduce((count, session) => count + session.reports.length, 0), 86);
  assert.deepEqual(services.manager.list().map((session) => session.omittedReports), Array(8).fill(1));
  assert.ok(services.manager.list().every((session) =>
    session.reportBytes === session.reports.reduce(
      (bytes, report) => bytes
        + Buffer.byteLength(report.sessionId, "utf8")
        + Buffer.byteLength(report.reportId, "utf8")
        + Buffer.byteLength(report.message, "utf8")
        + REPORT_RECORD_FIXED_BYTES,
      0,
    )));

  services.manager.readInbox();
  for (let reportIndex = 0; reportIndex < 80; reportIndex += 1) {
    runner.sessions[4 + (reportIndex % 4)]?.emit({
      type: "report",
      reportId: `many-${reportIndex}-${"id".repeat(300)}`,
      kind: "progress",
      message: `${reportIndex.toString().padStart(2, "0")}:${"x".repeat(637)}`,
      timestamp: 1_000 + reportIndex,
    });
  }

  const many = await inbox.execute("many", {}, undefined, undefined, {} as never);
  const expanded = inbox.renderResult(
    many,
    { expanded: true },
    { fg: (_color: string, value: string) => value },
  ).render(160).map((line: string) => line.trimEnd()).join("\n");

  assert.equal(many.details.inboxReports.length, 64);
  assert.ok(Buffer.byteLength(text(many), "utf8") <= 50 * 1024);
  assert.ok(Buffer.byteLength(expanded, "utf8") <= 50 * 1024, `expanded inbox is ${Buffer.byteLength(expanded, "utf8")} bytes`);
  assert.equal("message" in many.details.inboxReports[0], false);
  assert.doesNotMatch(JSON.stringify(many.details), /x{100}/u);
  assert.equal(services.manager.list().reduce((count, session) => count + session.reports.length, 0), 16);
  assert.deepEqual(services.manager.list().map((session) => session.omittedReports), Array(8).fill(1));

  services.manager.readInbox();
  for (let reportIndex = 0; reportIndex < 80; reportIndex += 1) {
    runner.sessions[4 + (reportIndex % 4)]?.emit({
      type: "report",
      reportId: `tiny-${reportIndex}-${"id".repeat(300)}`,
      kind: "progress",
      message: "x",
      timestamp: 2_000 + reportIndex,
    });
  }
  const tiny = await inbox.execute("tiny", {}, undefined, undefined, {} as never);

  assert.equal(tiny.details.inboxReports.length, 64);
  assert.ok(Buffer.byteLength(text(tiny), "utf8") <= 50 * 1024);
  assert.equal(services.manager.list().reduce((count, session) => count + session.reports.length, 0), 16);
  assert.deepEqual(services.manager.list().map((session) => session.omittedReports), Array(8).fill(1));
});

test("wait schema bounds IDs, condition, and timeout", () => {
  const schema = WaitParams as unknown as {
    properties: {
      ids: { minItems: number; maxItems: number };
      until: { enum: string[]; default: string };
      timeoutMs: { type: string; minimum: number; maximum: number; default: number };
    };
  };

  assert.equal(schema.properties.ids.minItems, 1);
  assert.equal(schema.properties.ids.maxItems, 8);
  assert.deepEqual(schema.properties.until.enum, ["any", "all"]);
  assert.equal(schema.properties.until.default, "all");
  assert.equal(schema.properties.timeoutMs.type, "integer");
  assert.equal(schema.properties.timeoutMs.minimum, 100);
  assert.equal(schema.properties.timeoutMs.maximum, 300_000);
  assert.equal(schema.properties.timeoutMs.default, 60_000);
  assert.equal(Check(StatusParams, {}), true);
  assert.equal(Check(StatusParams, { id: "job-1" }), true);
  assert.equal(Check(StatusParams, { identifer: "job-1" }), false);
  assert.equal(Check(WaitParams, { ids: ["job-1"], timeoutMs: 100 }), true);
  assert.equal(Check(WaitParams, { ids: ["job-1"], timeoutMs: 300_000 }), true);
  assert.equal(Check(WaitParams, { ids: ["job-1"], untils: "all" }), false);
  assert.equal(Check(WaitParams, { ids: ["job-1"], timeoutMs: 99 }), false);
  assert.equal(Check(WaitParams, { ids: ["job-1"], timeoutMs: 300_001 }), false);
  assert.equal(Check(WaitParams, { ids: ["job-1"], timeoutMs: 100.5 }), false);
});

test("waitJobs returns generation and result-barrier facts without consuming ready work", async () => {
  const { services, runner } = createServices();
  await startJobs({ tasks: [{ task: "secret task" }] }, services, {} as never);
  await services.manager.send("job-1", "queued follow-up");
  settle(runner, 0, completed("secret output"));
  await flush();

  assert.equal(services.manager.get("job-1")?.generation.resultState, "ready");
  const result = await waitJobs({ ids: ["job-1"] }, services);

  assert.equal(
    text(result),
    "Wait completed: job-1 (gen 1 · completed · result ready · follow-up queued · blocked by result).",
  );
  assert.ok("outcome" in result.details);
  assert.deepEqual(result.details, {
    operation: "wait",
    outcome: "completed",
    until: "all",
    timeoutMs: 60_000,
    elapsedMs: result.details.elapsedMs,
    jobs: [{
      id: "job-1",
      generation: 1,
      state: "completed",
      resultReady: true,
      queuedFollowUp: true,
      blockedByResult: true,
    }],
  });
  const serialized = JSON.stringify(result);
  assert.doesNotMatch(serialized, /secret task|secret output|progress|stderr|profile|usage/);
  assert.equal(services.manager.get("job-1")?.generation.resultState, "ready");
  assert.equal(services.manager.get("job-1")?.state, "open");
  assert.equal(runner.sessions[0]?.closeCalls, 0);
});

test("waitJobs returns atomic diagnostics for duplicate and unknown IDs", async () => {
  const { services } = createServices();
  await startJobs({ tasks: [{ task: "one" }] }, services, {} as never);

  const duplicate = await waitJobs({ ids: ["job-1", "job-1"] }, services);
  const unknown = await waitJobs({ ids: ["job-1", "missing"] }, services);

  assert.equal(text(duplicate), "Duplicate job ID: job-1");
  assert.deepEqual(duplicate.details, {
    jobs: [],
    diagnostics: ["Duplicate job ID: job-1"],
    operation: "wait",
  });
  assert.equal(text(unknown), "Unknown job: missing");
  assert.deepEqual(unknown.details, {
    jobs: [],
    diagnostics: ["Unknown job: missing"],
    operation: "wait",
  });
});

test("waitJobs formats timeout guidance and compact abort text", async () => {
  const timedOutManager = {
    waitFor: async () => ({
      operation: "wait" as const,
      outcome: "timed_out" as const,
      until: "any" as const,
      timeoutMs: 100,
      elapsedMs: 100,
      jobs: [{
        id: "job-1",
        generation: 1,
        state: "running" as const,
        resultReady: false,
        queuedFollowUp: true,
        blockedByResult: false,
      }],
    }),
  } as unknown as SubagentManager;
  const timedOut = await waitJobs(
    { ids: ["job-1"], until: "any", timeoutMs: 100 },
    { manager: timedOutManager } as ToolServices,
  );
  assert.equal(
    text(timedOut),
    "Wait timed out after 100 ms: job-1 (gen 1 · running · follow-up queued).\nDo not wait again immediately; continue other work or return control.",
  );

  const abortedManager = {
    waitFor: async () => ({
      operation: "wait" as const,
      outcome: "aborted" as const,
      until: "all" as const,
      timeoutMs: 30_000,
      elapsedMs: 5,
      jobs: [{
        id: "job-1",
        generation: 1,
        state: "running" as const,
        resultReady: false,
        queuedFollowUp: false,
        blockedByResult: false,
      }],
    }),
  } as unknown as SubagentManager;
  const aborted = await waitJobs(
    { ids: ["job-1"], timeoutMs: 30_000 },
    { manager: abortedManager } as ToolServices,
  );
  assert.equal(text(aborted), "Wait aborted: job-1 (gen 1 · running).");
});

test("controlJobs handles multi-ID cancellation and leaves unknown IDs as diagnostics", async () => {
  const { services, runner } = createServices();
  await startJobs({ tasks: [{ task: "one" }, { task: "two" }] }, services, {} as never);

  const result = await controlJobs({ action: "cancel", ids: ["job-1", "missing", "job-2"] }, services);

  assert.deepEqual(result.details.jobs.map((job) => [job.id, job.sessionState, job.workState]), [
    ["job-1", "open", "cancelling"],
    ["job-2", "open", "cancelling"],
  ]);
  assertPublicJobDetails(result.details);
  assert.deepEqual(result.details.diagnostics, ["Unknown job: missing"]);
  assert.equal(runner.sessions[0]?.abortCalls, 1);
  assert.equal(runner.sessions[1]?.abortCalls, 1);
  assert.equal(runner.sessions[0]?.closeCalls, 0);
  assert.equal(runner.sessions[1]?.closeCalls, 0);
});

test("controlJobs prevalidates terminal cancellation while preserving cancelled idempotence", async () => {
  const { services, runner } = createServices();
  await startJobs({ tasks: [{ task: "settled" }, { task: "still running" }] }, services, {} as never);
  settle(runner, 0);
  await flush();

  const mixed = await controlJobs({ action: "cancel", ids: ["job-1", "job-2"] }, services);

  assert.deepEqual(mixed.details.jobs.map((job) => [job.id, job.sessionState, job.workState]), [["job-2", "open", "cancelling"]]);
  assert.deepEqual(mixed.details.diagnostics, ["Cannot cancel job: job-1 has no cancellable work."]);
  assert.equal(runner.sessions[0]?.abortCalls, 0);
  assert.equal(runner.sessions[1]?.abortCalls, 1);
  assert.equal(runner.sessions[1]?.closeCalls, 0);

  const repeated = await controlJobs({ action: "cancel", ids: ["job-2"] }, services);

  assert.deepEqual(repeated.details.jobs.map((job) => [job.id, job.sessionState, job.workState]), [["job-2", "open", "cancelling"]]);
  assert.deepEqual(repeated.details.diagnostics, []);
});

test("controlJobs formats one generation and collects it without closing the session", async () => {
  const { services, runner } = createServices();
  await startJobs({ tasks: [{ task: "find the answer" }] }, services, {} as never);
  settle(runner, 0, completed("PRIVATE_OUTPUT"));
  await flush();

  const result = await controlJobs({ action: "collect", ids: ["job-1"] }, services);

  assert.match(text(result), /# Subagent result: job-1 · Generation: 1/);
  assert.match(text(result), /Session: open/);
  assert.match(text(result), /Work: completed/);
  assert.match(text(result), /Result: ready/);
  assert.match(text(result), /PRIVATE_OUTPUT/);
  assert.doesNotMatch(JSON.stringify(result.details.jobs), /PRIVATE_OUTPUT/u);
  assert.match(text(result), /Reported model: test-model/);
  assert.match(text(result), /Usage: input 1, output 2, cache read 3, cache write 4, cost 0.5, turns 1/);
  assert.deepEqual(result.details.jobs.map((job) => [job.state, job.sessionState, job.generationNumber, job.workState, job.resultState]), [
    ["collected", "open", 1, "completed", "collected"],
  ]);
  assertPublicJobDetails(result.details);
  assert.equal(services.manager.get("job-1")?.state, "open");
  assert.equal(services.manager.get("job-1")?.generation.resultState, "collected");
  assert.equal(runner.sessions[0]?.closeCalls, 0);
});

test("collected child output is terminal-safe in tool content and expanded rendering without mutation", async () => {
  const pi = new FakePi();
  const { services, runner } = createServices();
  registerSubagentTools(pi as never, services);
  const rawOutput = "Visible output\nSecond line\twith\u0000\u0001\u000b\u007f\u0080\u009b2J\u009d0;owned\u0007\u001b[2KCSI\u001b]8;;https://invalid.example\u0007after 😀";
  await startJobs({ tasks: [{ task: "sanitize collected output" }] }, services, {} as never);
  const settled = completed(rawOutput);
  settle(runner, 0, settled);
  await flush();

  const result = await controlJobs({ action: "collect", ids: ["job-1"] }, services);
  const content = text(result);
  const rendered = pi.tools.get("subagent_control")?.renderResult(
    result,
    { expanded: true },
    { fg: (_color: string, value: string) => value },
  ).render(160).map((line: string) => line.trimEnd()).join("\n") ?? "";

  assert.equal(settled.output, rawOutput);
  for (const displayed of [content, rendered]) {
    assert.match(displayed, /Visible output\nSecond line   withCSIafter 😀/u);
    assert.doesNotMatch(displayed, /owned|https:\/\/invalid\.example|\u001b|[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/u);
  }
});

test("collected metadata stays terminal-safe and bounded through tool content and rendering", async () => {
  const attack = (label: string): string => `${label}\tkept\n## forged ${label}\u0000\u0080\u009b31mCSI\u009d0;PRIVATE_METADATA\u0007\u001b[2J`;
  const unsafeSession: SubagentSession = {
    id: attack("session"),
    request: { task: attack("task"), agent: attack("agent"), writeAccess: false },
    profile: { name: attack("profile") },
    state: "open",
    createdAt: 0,
    reports: [],
    reportBytes: 0,
    omittedReports: 0,
    launchModel: `${attack("launch-model")}${"m".repeat(COLLECTED_OUTPUT_MAX_BYTES)}`,
    launchThinkingLevel: "high",
    launchThinkingSource: "profile",
    generation: {
      number: 1,
      state: "completed",
      resultState: "ready",
      usage: usage(),
      activity: [],
      reportedModel: attack("reported-model"),
      createdAt: 0,
      result: completed("visible collected output", { model: attack("result-model") }),
    },
  };
  const original = structuredClone(unsafeSession);
  const runner = new ControlledSessionRunner();
  const { services } = createServices(runner);
  await startJobs({ tasks: [{ task: "seed" }] }, services, {} as never);
  const { generation, ...metadata } = unsafeSession;
  runner.sessions[0]!.emit({ type: "settled", result: generation.result! });
  const entries = (services.manager as unknown as { sessions: Map<string, { session: typeof metadata }> }).sessions;
  const entry = entries.get("job-1")!;
  entry.session = metadata;
  entries.delete("job-1");
  entries.set(unsafeSession.id, entry);
  const pi = new FakePi();
  registerSubagentTools(pi as never, services);

  const result = await controlJobs({ action: "collect", ids: [unsafeSession.id] }, services);
  const content = text(result);
  const rendered = pi.tools.get("subagent_control")?.renderResult(
    result,
    { expanded: true },
    { fg: (_color: string, value: string) => value },
  ).render(160).map((line: string) => line.trimEnd()).join("\n") ?? "";

  assert.equal(unsafeSession.request.task, original.request.task);
  assert.equal(unsafeSession.launchModel, original.launchModel);
  for (const displayed of [content, rendered]) {
    assert.ok(
      Buffer.byteLength(displayed, "utf8") <= COLLECTED_OUTPUT_MAX_BYTES,
      `${displayed === content ? "content" : "renderer"} is ${Buffer.byteLength(displayed, "utf8")} bytes`,
    );
    assert.match(displayed, /launch-model kept/u);
    assert.doesNotMatch(displayed, /PRIVATE_METADATA|\u001b|[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/u);
    assert.doesNotMatch(displayed, /^## forged/mu);
  }
});

test("generation collection fully formats the current ready generation before result release", async () => {
  const { services, runner } = createServices();
  await startJobs({ tasks: [{ task: "first generation" }] }, services, {} as never);
  await services.manager.send("job-1", "PRIVATE_FOLLOW_UP");
  settle(runner, 0, completed("first generation output"));
  await flush();

  const result = await controlJobs({ action: "collect", ids: ["job-1"] }, services);

  assert.match(text(result), /# Subagent result: job-1 · Generation: 1/);
  assert.match(text(result), /Result: ready/);
  assert.match(text(result), /first generation output/);
  assert.ok(Buffer.byteLength(text(result), "utf8") <= COLLECTED_OUTPUT_MAX_BYTES);
  assert.deepEqual(result.details.jobs.map((job) => [job.generationNumber, job.resultState, job.sessionState]), [
    [1, "collected", "open"],
  ]);
  assertPublicJobDetails(result.details);
  assert.doesNotMatch(JSON.stringify(result.details), /first generation output|PRIVATE_FOLLOW_UP/u);
  assert.equal(services.manager.get("job-1")?.state, "open");
  assert.equal(services.manager.get("job-1")?.generation.number, 2);
  assert.equal(services.manager.get("job-1")?.generation.state, "running");
  assert.deepEqual(runner.sessions[0]?.prompts, ["first generation", "PRIVATE_FOLLOW_UP"]);
  assert.equal(runner.sessions[0]?.closeCalls, 0);
});

test("a later collection failure preserves earlier output and continues remaining IDs", async () => {
  const { services, runner } = createServices();
  await startJobs(
    { tasks: [{ task: "first" }, { task: "second" }, { task: "third" }] },
    services,
    {} as never,
  );
  settle(runner, 0, completed("FIRST_VISIBLE_RESULT"));
  settle(runner, 1, completed("SECOND_UNRELEASED_RESULT"));
  settle(runner, 2, completed("THIRD_VISIBLE_RESULT"));
  await flush();

  const collect = services.manager.collect.bind(services.manager);
  services.manager.collect = (id) => {
    if (id === "job-2") throw new Error("PRIVATE_COLLECT_FAILURE\u001b[2J");
    return collect(id);
  };

  const result = await controlJobs(
    { action: "collect", ids: ["job-1", "job-2", "job-3"] },
    services,
  );
  const content = text(result);

  assert.match(content, /FIRST_VISIBLE_RESULT/u);
  assert.match(content, /THIRD_VISIBLE_RESULT/u);
  assert.match(content, /Unable to collect job: job-2\. Check the job status and try again\./u);
  assert.doesNotMatch(content, /SECOND_UNRELEASED_RESULT|PRIVATE_COLLECT_FAILURE|\u001b/u);
  assert.deepEqual(result.details.jobs.map((job) => [job.id, job.state]), [
    ["job-1", "collected"],
    ["job-3", "collected"],
  ]);
  assert.deepEqual(result.details.diagnostics, [
    "Unable to collect job: job-2. Check the job status and try again.",
  ]);
  assert.doesNotMatch(JSON.stringify(result.details), /VISIBLE_RESULT|UNRELEASED_RESULT|PRIVATE_COLLECT_FAILURE/u);
  assert.equal(services.manager.get("job-2")?.generation.resultState, "ready");
});

test("a collection formatting failure in the middle of a batch preserves other results", async () => {
  const runner = new ControlledSessionRunner();
  let fail = true;
  const manager = new SubagentManager({ runner, formatResult: (session: SubagentSession) => {
    if (fail && session.id === "job-2") throw new Error("PRIVATE_FORMAT_FAILURE");
    return formatCollectedResult(session);
  } });
  const { services } = createServices(runner, { manager });
  await startJobs({ tasks: [{ task: "first" }, { task: "second" }, { task: "third" }] }, services, {} as never);
  await manager.send("job-2", "follow-up");
  settle(runner, 0, completed("first result"));
  settle(runner, 1, completed("second result"));
  settle(runner, 2, completed("third result"));
  await flush();

  const result = await controlJobs({ action: "collect", ids: ["job-1", "job-2", "job-3"] }, services);
  assert.deepEqual(result.details.jobs.map(({ id }) => id), ["job-1", "job-3"]);
  assert.deepEqual(result.details.diagnostics, ["Unable to collect job: job-2. Check the job status and try again."]);
  assert.match(text(result), /first result[\s\S]*third result/u);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_FORMAT_FAILURE/u);
  assert.equal(manager.get("job-2")?.generation.resultState, "ready");
  assert.equal(manager.get("job-2")?.blockedByResult, true);
  assert.deepEqual(runner.sessions[1]?.prompts, ["second"]);

  fail = false;
  const retried = await controlJobs({ action: "collect", ids: ["job-2"] }, services);
  assert.match(text(retried), /second result/u);
  assert.equal(manager.get("job-2")?.generation.number, 2);
  assert.deepEqual(runner.sessions[1]?.prompts, ["second", "follow-up"]);
});

test("result release by discard never selects or formats output", async () => {
  const runner = new ControlledSessionRunner();
  let formatterCalls = 0;
  const manager = new SubagentManager({ runner, formatResult: (session: SubagentSession) => {
    formatterCalls += 1;
    return formatCollectedResult(session);
  } });
  const { services } = createServices(runner, { manager });
  await startJobs({ tasks: [{ task: "discard generation" }] }, services, {} as never);
  await services.manager.send("job-1", "discard follow-up");
  settle(runner, 0, completed("PRIVATE_DISCARDED_OUTPUT"));
  await flush();

  const result = await controlJobs({ action: "discard", ids: ["job-1"] }, services);

  assert.equal(formatterCalls, 0);
  assert.doesNotMatch(text(result), /PRIVATE_DISCARDED_OUTPUT/u);
  assert.doesNotMatch(JSON.stringify(result.details), /PRIVATE_DISCARDED_OUTPUT/u);
  assert.deepEqual(result.details.jobs.map((job) => [job.generationNumber, job.resultState, job.sessionState]), [
    [1, "discarded", "open"],
  ]);
  assert.equal(services.manager.get("job-1")?.generation.number, 2);
  assert.deepEqual(runner.sessions[0]?.prompts, ["discard generation", "discard follow-up"]);
  assert.equal(runner.sessions[0]?.closeCalls, 0);
});

test("control collection preserves durable capture notices", async () => {
  const { services, runner } = createServices();
  await startJobs({ tasks: [{ task: "collect capture diagnostics" }] }, services, {} as never);
  settle(runner, 0, {
    ...completed("😀".repeat(12_800)),
    outputTruncation: { originalBytes: 70_000, keptBytes: 50 * 1024 },
  });
  await flush();

  const result = await controlJobs({ action: "collect", ids: ["job-1"] }, services);
  const collected = text(result);
  assert.ok(Buffer.byteLength(collected, "utf8") <= 50 * 1024);
  assert.match(collected, /Output capture truncated: retained 51200 of 70000 bytes/);
});

test("control collection caps eight maximum-size results before collecting all snapshots", async () => {
  const { services, runner } = createServices();
  await startJobs(
    { tasks: Array.from({ length: 8 }, (_, index) => ({ task: `collect result ${index + 1}` })) },
    services,
    {} as never,
  );
  await services.manager.send("job-8", "follow-up after clipped result");
  for (let index = 0; index < 4; index += 1) settle(runner, index, completed("😀".repeat(12_800)));
  await flush();
  for (let index = 4; index < 8; index += 1) settle(runner, index, completed("😀".repeat(12_800)));
  await flush();

  const result = await controlJobs({ action: "collect", ids: Array.from({ length: 8 }, (_, index) => `job-${index + 1}`) }, services);
  const collected = text(result);
  const collectedBytes = Buffer.byteLength(collected, "utf8");

  assert.ok(collectedBytes <= COLLECTED_OUTPUT_MAX_BYTES, `collected ${collectedBytes} bytes, exceeding the ${COLLECTED_OUTPUT_MAX_BYTES}-byte cap`);
  assert.equal(Buffer.from(collected, "utf8").toString("utf8"), collected);
  assert.doesNotMatch(collected, /\uFFFD/);
  assert.match(collected, /\n\nOutput truncated: retained \d+ of \d+ bytes\.$/);
  assert.deepEqual(result.details.jobs.map((job) => [job.id, job.state, job.generationNumber]), Array.from({ length: 8 }, (_, index) => [`job-${index + 1}`, "collected", 1]));
  assert.equal(services.manager.get("job-8")?.generation.number, 2);
  assert.deepEqual(runner.sessions[7]?.prompts, ["collect result 8", "follow-up after clipped result"]);
  assert.deepEqual(services.manager.list().slice(0, 7).map((session) => [session.id, session.state, session.generation.resultState]), Array.from({ length: 7 }, (_, index) => [`job-${index + 1}`, "open", "collected"]));
});

test("controlJobs reports invalid transitions while continuing other IDs", async () => {
  const { services, runner } = createServices();
  await startJobs({ tasks: [{ task: "running" }, { task: "settled" }] }, services, {} as never);
  settle(runner, 1);
  await flush();

  const result = await controlJobs({ action: "collect", ids: ["job-1", "job-2", "missing"] }, services);
  const content = text(result);

  assert.equal(result.details.jobs[0]?.id, "job-2");
  assert.equal(result.details.jobs[0]?.state, "collected");
  assert.equal(result.details.diagnostics.length, 2);
  assert.match(result.details.diagnostics[0] ?? "", /Cannot collect/i);
  assert.match(result.details.diagnostics[1] ?? "", /Unknown job/i);
  assert.match(content, /# Subagent result: job-2/u);
  assert.match(content, /Cannot collect job: job-1 has no ready result\./u);
  assert.match(content, /Unknown job: missing/u);
});

test("mixed collection reserves capped model-visible space for every safe diagnostic", async () => {
  const { services, runner } = createServices();
  await startJobs(
    { tasks: [{ task: "maximum result" }, { task: "not ready" }, { task: "collect failure" }] },
    services,
    {} as never,
  );
  settle(runner, 0, completed("😀".repeat(12_800)));
  settle(runner, 2, completed("PRIVATE_UNRELEASED_RESULT"));
  await flush();

  const collect = services.manager.collect.bind(services.manager);
  services.manager.collect = (id) => {
    if (id === "job-3") throw new Error("PRIVATE_LATE_COLLECT_ERROR\u001b[31m");
    return collect(id);
  };
  const unsafeUnknownId = `missing\u001b]0;PRIVATE_RAW_ID\u0007${"x".repeat(600)}`;

  const result = await controlJobs(
    { action: "collect", ids: ["job-1", "job-2", unsafeUnknownId, "job-3"] },
    services,
  );
  const content = text(result);

  assert.ok(Buffer.byteLength(content, "utf8") <= COLLECTED_OUTPUT_MAX_BYTES);
  assert.equal(Buffer.from(content, "utf8").toString("utf8"), content);
  assert.doesNotMatch(content, /\uFFFD|\u001b|PRIVATE_RAW_ID|PRIVATE_LATE_COLLECT_ERROR|PRIVATE_UNRELEASED_RESULT/u);
  assert.match(content, /# Subagent result: job-1/u);
  assert.match(content, /Output truncated: retained \d+ of \d+ bytes\./u);
  assert.match(content, /Cannot collect job: job-2 has no ready result\./u);
  assert.match(content, new RegExp(`Unknown job: missing${"x".repeat(153)}`, "u"));
  assert.match(content, /Unable to collect job: job-3\. Check the job status and try again\./u);
  assert.deepEqual(result.details.jobs.map((job) => [job.id, job.state]), [["job-1", "collected"]]);
  assert.equal(result.details.diagnostics.length, 3);
  assert.doesNotMatch(JSON.stringify(result.details), /😀|PRIVATE_/u);
  assert.equal(services.manager.get("job-2")?.generation.resultState, "none");
  assert.equal(services.manager.get("job-3")?.generation.resultState, "ready");
});

test("controlJobs discards multiple completed jobs without placing output into model content", async () => {
  const { services, runner } = createServices();
  await startJobs({ tasks: [{ task: "discard one" }, { task: "discard two" }] }, services, {} as never);
  settle(runner, 0, completed("do not surface one"));
  settle(runner, 1, completed("do not surface two"));
  await flush();

  const result = await controlJobs({ action: "discard", ids: ["job-1", "job-2"] }, services);

  assert.deepEqual(result.details.jobs.map((job) => [job.id, job.state]), [["job-1", "discarded"], ["job-2", "discarded"]]);
  assertPublicJobDetails(result.details);
  assert.doesNotMatch(text(result), /do not surface/);
  assert.deepEqual(services.manager.list().map((session) => session.state), ["open", "open"]);
  assert.deepEqual(runner.sessions.map((session) => session.closeCalls), [0, 0]);
});

test("controlJobs closes active, idle, and waiting sessions only once", async () => {
  const pi = new FakePi();
  const { services, runner } = createServices();
  registerSubagentTools(pi as never, services);
  await startJobs({ tasks: [{ task: "active" }, { task: "idle" }, { task: "waiting" }] }, services, {} as never);
  settle(runner, 1);
  runner.sessions[2]?.emit({ type: "report", reportId: "help", kind: "help_request", message: "need input", timestamp: 1 });
  settle(runner, 2);
  await flush();

  const closed = await controlJobs({ action: "close", ids: ["job-1", "job-2", "job-3"] }, services);

  assert.equal(closed.details.operation, "close");
  assert.deepEqual(closed.details.jobs.map((job) => job.sessionState), ["closed", "closed", "closed"]);
  assert.deepEqual(runner.sessions.map((session) => [session.abortCalls, session.closeCalls]), [[1, 1], [0, 1], [0, 1]]);
  assert.match(text(closed), /^Closed:/);
  const rendered = pi.tools.get("subagent_control")?.renderResult(
    closed,
    { expanded: false },
    { fg: (_color: string, value: string) => value },
  ).render(160).join("\n") ?? "";
  assert.match(rendered, /^Closed 3 jobs/);

  const repeated = await controlJobs({ action: "close", ids: ["job-1", "job-2", "job-3"] }, services);

  assert.deepEqual(repeated.details.jobs.map((job) => job.sessionState), ["closed", "closed", "closed"]);
  assert.deepEqual(runner.sessions.map((session) => [session.abortCalls, session.closeCalls]), [[1, 1], [0, 1], [0, 1]]);
});

test("controlJobs reports close failures safely while continuing a batch", async () => {
  const runner = new ControlledSessionRunner({ closeThrows: new Error("PRIVATE_CLOSE_FAILURE\u001b[2J") });
  const { services } = createServices(runner);
  await startJobs({ tasks: [{ task: "will fail close" }, { task: "also fails close" }] }, services, {} as never);

  const result = await controlJobs({ action: "close", ids: ["job-1", "missing", "job-2"] }, services);

  assert.deepEqual(result.details.jobs, []);
  assert.deepEqual(result.details.diagnostics, [
    "Unable to close job: job-1. Check the job status and try again.",
    "Unknown job: missing",
    "Unable to close job: job-2. Check the job status and try again.",
  ]);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_CLOSE_FAILURE|\u001b/u);
  assert.deepEqual(services.manager.list().map((session) => session.state), ["failed", "failed"]);
});

test("subagent_control settles a close during a failed open with a safe diagnostic and continues its batch", async () => {
  const pi = new FakePi();
  const runner = new ControlledSessionRunner({ deferOpens: true });
  const { services } = createServices(runner);
  registerSubagentTools(pi as never, services);
  const control = pi.tools.get("subagent_control");
  assert.ok(control);

  const started = startJobs({
    tasks: [{ task: "first opening task" }, { task: "second opening task" }],
  }, services, {} as never);
  await flush();
  const closing = control.execute(
    "call",
    { action: "close", ids: ["job-1", "job-2"] },
    undefined,
    undefined,
    {} as never,
  ) as ReturnType<typeof controlJobs>;

  runner.rejectOpen(0, new Error("PRIVATE_OPEN_FAILURE\u001b[2J"));
  runner.resolveOpen(1);
  const [startResult, closeResult] = await Promise.all([started, closing]);

  assert.deepEqual(startResult.details.jobs.map((job) => job.sessionState), ["failed", "closed"]);
  assert.deepEqual(closeResult.details.jobs.map((job) => job.id), ["job-2"]);
  assert.deepEqual(closeResult.details.diagnostics, [
    "Unable to close job: job-1. Check the job status and try again.",
  ]);
  assert.equal(text(closeResult), "Closed: job-2 (cancelled). Unable to close job: job-1. Check the job status and try again.");
  assert.ok(Buffer.byteLength(text(closeResult), "utf8") <= 128);
  assert.doesNotMatch(JSON.stringify(closeResult), /PRIVATE_OPEN_FAILURE|\u001b/u);
  assert.deepEqual(services.manager.list().map((session) => session.state), ["failed", "closed"]);

  const replacement = startJobs({
    tasks: Array.from({ length: 8 }, (_, index) => ({ task: `replacement task ${index + 1}` })),
  }, services, {} as never);
  await flush();
  for (let index = 2; index < 10; index += 1) runner.resolveOpen(index);
  const replacementResult = await replacement;
  assert.deepEqual(replacementResult.details.jobs.map((job) => job.sessionState), Array(8).fill("open"));
});

test("controlJobs contains non-error close failures", async () => {
  const manager = {
    get: () => ({ id: "job-1" }),
    close: async () => { throw "PRIVATE_NON_ERROR_CLOSE_FAILURE\u001b[2J"; },
  } as unknown as SubagentManager;

  const result = await controlJobs({ action: "close", ids: ["job-1"] }, { manager } as ToolServices);

  assert.equal(text(result), "No jobs changed. Unable to close job: job-1. Check the job status and try again.");
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_NON_ERROR_CLOSE_FAILURE|\u001b/u);
});

test("subagent_control cancel and subagent_send contain child transport failures without leaking details", async () => {
  const pi = new FakePi();
  const privateDetail = "PRIVATE_CHILD_REJECTION\u001b[2J\u001b]0;secret\u0007";
  const manager = {
    get: () => ({ id: "job-1" }),
    cancel: async () => { throw new Error(privateDetail); },
    send: async () => { throw privateDetail; },
  } as unknown as SubagentManager;
  registerSubagentTools(pi as never, { manager } as ToolServices);
  const control = pi.tools.get("subagent_control");
  const send = pi.tools.get("subagent_send");
  assert.ok(control && send);

  const cancelled = await control.execute(
    "call",
    { action: "cancel", ids: ["job-1"] },
    undefined,
    undefined,
    {} as never,
  ) as Awaited<ReturnType<typeof controlJobs>>;
  const sent = await send.execute(
    "call",
    { id: "job-1", message: "private message" },
    undefined,
    undefined,
    {} as never,
  ) as Awaited<ReturnType<typeof sendJob>>;

  assert.equal(text(cancelled), "No jobs changed. Unable to cancel job: job-1. Check the job status and try again.");
  assert.deepEqual(cancelled.details.diagnostics, ["Unable to cancel job: job-1. Check the job status and try again."]);
  assert.equal(text(sent), "Unable to send message. Check the job status and try again.");
  assert.deepEqual(sent.details.diagnostics, ["Unable to send message. Check the job status and try again."]);
  for (const result of [cancelled, sent]) {
    const rendered = (result === cancelled ? control : send).renderResult(
      result,
      { expanded: true },
      { fg: (_color: string, value: string) => value },
    ).render(160).join("\n");
    assert.doesNotMatch(`${JSON.stringify(result)}\n${rendered}`, /PRIVATE_CHILD_REJECTION|\u001b/u);
  }
});

test("control cancel reports failure when a child exits before deferred abort dispatch", async () => {
  const { services, runner } = createServices();
  await startJobs({ tasks: [{ task: "running work" }] }, services, {} as never);
  const child = runner.sessions[0]!;
  let cancellation: ReturnType<typeof controlJobs> | undefined;
  const unsubscribe = services.manager.subscribe(([job]) => {
    if (cancellation || !job?.generation.activity.length) return;
    // Queue the exit callback ahead of the deferred abort.
    child.exit({ exitCode: 1, expected: false, error: "PRIVATE_EXIT_FAILURE", stderr: "" });
    cancellation = controlJobs({ action: "cancel", ids: [job.id] }, services);
  });
  child.emit({ type: "progress", text: "Model reasoning", timestamp: 1 });
  unsubscribe();

  assert.ok(cancellation);
  const result = await cancellation;
  assert.equal(text(result), "No jobs changed. Unable to cancel job: job-1. Check the job status and try again.");
  assert.deepEqual(result.details.jobs, []);
  assert.deepEqual(result.details.diagnostics, ["Unable to cancel job: job-1. Check the job status and try again."]);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_EXIT_FAILURE/u);
  assert.equal(child.abortCalls, 0);
  assert.equal(services.manager.get("job-1")?.generation.state, "failed");
});

test("controlJobs waits for close to resolve", async () => {
  const { services, runner } = createServices();
  await startJobs({ tasks: [{ task: "close after release" }] }, services, {} as never);
  const close = services.manager.close.bind(services.manager);
  let releaseClose!: () => void;
  services.manager.close = async (id) => {
    await new Promise<void>((resolve) => { releaseClose = resolve; });
    return close(id);
  };

  const closing = controlJobs({ action: "close", ids: ["job-1"] }, services);
  let settled = false;
  void closing.then(() => { settled = true; });
  await flush();

  assert.equal(settled, false);
  assert.equal(runner.sessions[0]?.closeCalls, 0);
  releaseClose();
  const result = await closing;

  assert.equal(result.details.jobs[0]?.sessionState, "closed");
  assert.equal(runner.sessions[0]?.closeCalls, 1);
});

test("registered close invokes no writable-job confirmation", async () => {
  let confirmations = 0;
  const pi = new FakePi();
  const { services } = createServices(undefined, {
    confirmWritable: async () => {
      confirmations += 1;
      return "approved";
    },
  });
  registerSubagentTools(pi as never, services);
  await startJobs({ tasks: [{ task: "write before close", writeAccess: true }] }, services, {} as never);
  confirmations = 0;
  const control = pi.tools.get("subagent_control");
  assert.ok(control);

  await control.execute("call", { action: "close", ids: ["job-1"] }, undefined, undefined, {} as never);

  assert.equal(confirmations, 0);
});

test("tool renderers preserve task detail when expanded and keep compact control outcomes concise", async () => {
  const pi = new FakePi();
  const { services, runner } = createServices();
  registerSubagentTools(pi as never, services);
  const theme = { fg: (_color: string, value: string) => value };
  const render = (toolName: string, result: unknown, expanded: boolean): string =>
    pi.tools.get(toolName)?.renderResult(result, { expanded }, theme).render(160).join("\n") ?? "";

  const started = await startJobs({ tasks: [{ task: "one" }, { task: "two" }] }, services, {} as never);
  const compactStart = render("subagent_start", started, false);
  assert.match(compactStart, /Started 2 jobs/);
  assert.match(compactStart, /… job-1 running/);
  assert.match(compactStart, /… job-2 running/);
  assert.doesNotMatch(compactStart, /Launch model|Launch thinking/);
  const expandedStart = render("subagent_start", started, true);
  assert.match(expandedStart, / {2}one/);
  assert.match(expandedStart, / {2}two/);

  runner.sessions[0]?.emit({ type: "report", reportId: "progress-1", kind: "progress", message: "PRIVATE_PROGRESS", timestamp: 1_500 });
  const runningStatus = await statusJobs({ id: "job-1" }, services);
  assert.match(render("subagent_status", runningStatus, true), /Progress reported/u);
  assert.doesNotMatch(JSON.stringify(runningStatus), /PRIVATE_PROGRESS/u);

  settle(runner, 0, completed("collected secret"));
  await flush();
  const successfulStatus = await statusJobs({ id: "job-1" }, services);
  const compactStatus = render("subagent_status", successfulStatus, false);
  assert.match(compactStatus, /Jobs: 1/);
  assert.match(compactStatus, /✓ job-1 completed/);
  assert.doesNotMatch(compactStatus, /Task: one|collected secret/);
  const expandedStatus = render("subagent_status", successfulStatus, true);
  assert.match(expandedStatus, /Task: Task details withheld\./);
  assert.match(expandedStatus, /Recent activity:/);
  assert.match(expandedStatus, /Result ready/);
  assert.doesNotMatch(expandedStatus, /collected secret/);

  const collected = await controlJobs({ action: "collect", ids: ["job-1"] }, services);
  const compactCollect = render("subagent_control", collected, false);
  assert.match(compactCollect, /Collected 1 result/);
  assert.match(compactCollect, /↳ job-1 collected/);
  assert.doesNotMatch(compactCollect, /collected secret/);
  assert.match(render("subagent_control", collected, true), /collected secret/);

  const unknown = await statusJobs({ id: "missing" }, services);
  const declined = await startJobs(
    { tasks: [{ task: "write", writeAccess: true }] },
    { ...services, confirmWritable: async () => "declined" },
    {} as never,
  );
  const invalid = await controlJobs({ action: "collect", ids: ["job-2"] }, services);
  const compactUnknown = render("subagent_status", unknown, false);
  assert.match(compactUnknown, /Unknown job: missing/);
  for (const rendered of [
    compactUnknown,
    render("subagent_start", declined, false),
    render("subagent_control", invalid, false),
  ]) assert.doesNotMatch(rendered, /No jobs/);
  assert.match(render("subagent_status", unknown, true), /Unknown job: missing/);
  assert.match(render("subagent_start", declined, true), /Writable jobs were declined\./);
  assert.match(render("subagent_control", invalid, true), /Cannot collect/i);

  const profileThinkingServices = createServices(undefined, {
    getProfiles: async () => new Map([
      ["generic", { ...profile, name: "generic", source: "builtin" as const }],
      ["reviewer", { ...profile, thinking: "medium" as const }],
    ]),
  }).services;
  const profileJobs = await startJobs({ tasks: [{ task: "profile thinking", agent: "reviewer" }] }, profileThinkingServices, {} as never);
  const profilePi = new FakePi();
  registerSubagentTools(profilePi as never, profileThinkingServices);
  const profileRendered = (toolName: string, result: unknown, expanded: boolean): string =>
    profilePi.tools.get(toolName)?.renderResult(result, { expanded }, theme).render(160).join("\n") ?? "";
  assert.match(profileRendered("subagent_start", profileJobs, true), /Launch thinking: medium \(profile\)/);
  const profileStatus = await statusJobs({ id: "job-1" }, profileThinkingServices);
  assert.match(profileRendered("subagent_status", profileStatus, true), /Launch thinking: medium \(profile\)/);
  await controlJobs({ action: "cancel", ids: ["job-1"] }, profileThinkingServices);

  const agents = await listAgents(profileThinkingServices);
  const compactAgents = profileRendered("subagent_agents", agents, false);
  assert.match(compactAgents, /Available subagent profiles:/);
  assert.match(compactAgents, /- generic — Reviews code/);
  assert.match(compactAgents, /- reviewer — Reviews code/);
  assert.doesNotMatch(compactAgents, /Configured model|launch allowlist/);
  const expandedAgents = profileRendered("subagent_agents", agents, true);
  assert.match(expandedAgents, /reviewer — Reviews code/);
  assert.match(expandedAgents, /Model: parent model \(inherited\)/);
  assert.match(expandedAgents, /Thinking: medium/);
  assert.match(expandedAgents, /generic — Reviews code[\s\S]*Thinking: parent thinking \(inherited\)/);
  assert.match(expandedAgents, /Read-only launch allowlist: none/);
  assert.match(expandedAgents, /Writable launch allowlist: none/);
  assert.match(expandedAgents, /Supports write-capable tools: no/);

  await controlJobs({ action: "cancel", ids: ["job-2"] }, services);
  settle(runner, 1, completed("cancelled partial"));
  await flush();
  const discarded = await controlJobs({ action: "discard", ids: ["job-2"] }, services);
  const compactDiscard = render("subagent_control", discarded, false);
  assert.match(compactDiscard, /Discarded 1 job/);
  assert.match(compactDiscard, /⌫ job-2 discarded/);
});

test("expanded cancel rendering includes profile-selected launch thinking only outside compact output", async () => {
  const pi = new FakePi();
  const { services } = createServices(undefined, {
    getProfiles: async () => new Map([
      ["generic", { ...profile, name: "generic", source: "builtin" as const }],
      ["reviewer", { ...profile, thinking: "medium" as const }],
    ]),
  });
  registerSubagentTools(pi as never, services);
  const theme = { fg: (_color: string, value: string) => value };
  const render = (result: unknown, expanded: boolean): string =>
    pi.tools.get("subagent_control")?.renderResult(result, { expanded }, theme).render(160).join("\n") ?? "";

  await startJobs({ tasks: [{ task: "cancel profile thinking", agent: "reviewer" }] }, services, {} as never);
  const cancelled = await controlJobs({ action: "cancel", ids: ["job-1"] }, services);

  assert.deepEqual(cancelled.details.diagnostics, []);
  assert.doesNotMatch(render(cancelled, false), /Launch model|Launch thinking|cancel profile thinking/);
  assert.match(render(cancelled, true), / {2}cancel profile thinking/);
  assert.match(render(cancelled, true), /Launch thinking: medium \(profile\)/);
});

test("expanded discard rendering includes profile-selected launch thinking only outside compact output", async () => {
  const pi = new FakePi();
  const { services, runner } = createServices(undefined, {
    getProfiles: async () => new Map([
      ["generic", { ...profile, name: "generic", source: "builtin" as const }],
      ["reviewer", { ...profile, thinking: "medium" as const }],
    ]),
  });
  registerSubagentTools(pi as never, services);
  const theme = { fg: (_color: string, value: string) => value };
  const render = (result: unknown, expanded: boolean): string =>
    pi.tools.get("subagent_control")?.renderResult(result, { expanded }, theme).render(160).join("\n") ?? "";

  await startJobs({ tasks: [{ task: "discard profile thinking", agent: "reviewer" }] }, services, {} as never);
  settle(runner, 0);
  await flush();
  const discarded = await controlJobs({ action: "discard", ids: ["job-1"] }, services);

  assert.deepEqual(discarded.details.diagnostics, []);
  assert.doesNotMatch(render(discarded, false), /Launch model|Launch thinking|discard profile thinking/);
  assert.match(render(discarded, true), / {2}discard profile thinking/);
  assert.match(render(discarded, true), /Launch thinking: medium \(profile\)/);
});

test("registered subagent_wait forwards the parent tool signal without cancelling jobs", async () => {
  const pi = new FakePi();
  const { services, runner } = createServices();
  registerSubagentTools(pi as never, services);
  await startJobs({ tasks: [{ task: "keep running" }] }, services, {} as never);
  const controller = new AbortController();
  const wait = pi.tools.get("subagent_wait");
  assert.ok(wait);

  const executing = wait.execute(
    "call",
    { ids: ["job-1"], until: "all", timeoutMs: 30_000 },
    controller.signal,
    undefined,
    {} as never,
  );
  controller.abort();
  const result = await executing;

  assert.equal(result.details.outcome, "aborted");
  assert.equal(services.manager.get("job-1")?.state, "open");
  assert.equal(services.manager.get("job-1")?.generation.state, "running");
  assert.equal(runner.sessions[0]?.abortCalls, 0);
  assert.equal(runner.sessions[0]?.closeCalls, 0);
});

test("subagent_wait description limits use to one short near-completion wait", () => {
  const pi = new FakePi();
  const { services } = createServices();
  registerSubagentTools(pi as never, services);

  const description = pi.tools.get("subagent_wait")?.description ?? "";
  assert.match(description, /expected to finish soon/i);
  assert.match(description, /no useful parent work/i);
  assert.match(description, /at most 5 minutes/i);
  assert.match(description, /do not.*again immediately/i);
});

test("subagent_wait renderer shows generation and result-barrier facts", () => {
  const pi = new FakePi();
  const { services } = createServices();
  registerSubagentTools(pi as never, services);
  const theme = { fg: (_color: string, value: string) => value };
  const details = {
    operation: "wait" as const,
    outcome: "timed_out" as const,
    until: "all" as const,
    timeoutMs: 15_000,
    elapsedMs: 15_003,
    jobs: [
      {
        id: "job-1",
        generation: 7,
        state: "running" as const,
        resultReady: false,
        queuedFollowUp: true,
        blockedByResult: false,
      },
      {
        id: "job-2",
        generation: 6,
        state: "completed" as const,
        resultReady: true,
        queuedFollowUp: true,
        blockedByResult: true,
      },
    ],
  };
  const result = {
    content: [{ type: "text" as const, text: "Wait timed out after 15000 ms: job-1 (running), job-2 (completed)." }],
    details,
  };
  const renderer = pi.tools.get("subagent_wait")?.renderResult;
  const compact = renderer(result, { expanded: false }, theme).render(160).join("\n");
  const expanded = renderer(result, { expanded: true }, theme).render(160).join("\n");

  assert.match(compact, /Wait timed out/);
  assert.match(compact, /… job-1 gen 7 · running · follow-up queued/);
  assert.match(compact, /✓ job-2 gen 6 · completed · result ready · follow-up queued · blocked by result/);
  assert.doesNotMatch(compact, /Condition|Configured timeout|Elapsed/);
  assert.match(expanded, /Condition: all/);
  assert.match(expanded, /Configured timeout: 15000 ms/);
  assert.match(expanded, /Elapsed: 15003 ms/);
  assert.doesNotMatch(expanded, /output|stderr|task|profile|usage/i);
});

test("tool renderers bound unsafe IDs in calls and status/control results", () => {
  const pi = new FakePi();
  const { services } = createServices();
  registerSubagentTools(pi as never, services);
  const theme = { fg: (_color: string, value: string) => value };
  const unsafeId = `job-visible\nINJECTED_LINE\u001b[2J\u001b]0;OSC_MARKER\u0007\u009dC1_MARKER\u0085${"x".repeat(10_000)}`;
  const renderCall = (toolName: string, input: unknown): string =>
    pi.tools.get(toolName)?.renderCall(input, theme).render(160).join("\n") ?? "";
  const renderResult = (toolName: string, result: unknown, expanded: boolean): string =>
    pi.tools.get(toolName)?.renderResult(result, { expanded }, theme).render(160).join("\n") ?? "";
  const assertSafe = (rendered: string): void => {
    assert.ok(Buffer.byteLength(rendered, "utf8") <= 4_096);
    assert.ok(rendered.split("\n").every((line) => line.length <= 160));
    assert.doesNotMatch(rendered, /OSC_MARKER|C1_MARKER|visible\nINJECTED_LINE/u);
    assert.doesNotMatch(rendered, /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/u);
  };

  const status = {
    content: [{ type: "text" as const, text: "status" }],
    details: {
      jobs: [],
      diagnostics: [],
      operation: "status" as const,
      statuses: [{
        id: unsafeId,
        state: "running" as const,
        sessionState: "open" as const,
        queued: false,
        queuedFollowUp: false,
        blockedByResult: false,
        unreadReportCount: 0,
        omittedReports: 0,
        task: "Task details withheld.",
        agent: "generic",
        access: "read-only" as const,
        createdAt: 0,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
        recentActivity: [],
        resultReady: false,
        hasError: false,
      }],
      omittedStatuses: 0,
    },
  };
  const wait = {
    content: [{ type: "text" as const, text: "wait" }],
    details: {
      operation: "wait" as const,
      outcome: "completed" as const,
      until: "all" as const,
      timeoutMs: 100,
      elapsedMs: 1,
      jobs: [{
        id: unsafeId,
        generation: 1,
        state: "running" as const,
        resultReady: false,
        queuedFollowUp: false,
        blockedByResult: false,
      }],
    },
  };
  const control = {
    content: [{ type: "text" as const, text: "control" }],
    details: {
      jobs: [{
        id: unsafeId,
        state: "cancelled" as const,
        sessionState: "open" as const,
        generationNumber: 1,
        workState: "cancelled" as const,
        resultState: "none" as const,
        task: "safe task",
      }],
      diagnostics: [],
      operation: "cancel" as const,
    },
  };

  for (const rendered of [
    renderCall("subagent_status", { id: unsafeId }),
    renderResult("subagent_status", status, false),
    renderResult("subagent_status", status, true),
    renderCall("subagent_wait", { ids: [unsafeId], until: "all" }),
    renderResult("subagent_wait", wait, false),
    renderResult("subagent_wait", wait, true),
    renderCall("subagent_control", { action: "cancel", ids: [unsafeId] }),
    renderResult("subagent_control", control, false),
    renderResult("subagent_control", control, true),
    renderCall("subagent_send", { id: unsafeId, delivery: "follow_up" }),
  ]) assertSafe(rendered);
});

test("startJobs propagates profile and default resolution failures", async () => {
  const profileFailure = createServices(undefined, { getProfiles: async () => { throw new Error("profiles unavailable"); } });
  await assert.rejects(startJobs({ tasks: [{ task: "inspect" }] }, profileFailure.services, {} as never), /profiles unavailable/);

  const defaultFailure = createServices(undefined, { defaults: () => { throw new Error("defaults unavailable"); } });
  await assert.rejects(startJobs({ tasks: [{ task: "inspect" }] }, defaultFailure.services, {} as never), /defaults unavailable/);
});

test("startJobs propagates unexpected manager failures", async () => {
  const { services } = createServices();
  const manager = {
    enqueue: async () => { throw new Error("manager unavailable"); },
  } as unknown as SubagentManager;

  await assert.rejects(startJobs(
    { tasks: [{ task: "inspect" }] },
    { ...services, manager },
    {} as never,
  ), /manager unavailable/i);
});

test("subagent_send validates its public boundary and delivers private messages without echoing them", async () => {
  const pi = new FakePi();
  const { services, runner } = createServices();
  registerSubagentTools(pi as never, services);
  const send = pi.tools.get("subagent_send");
  assert.ok(send);

  assert.equal(Check(send.parameters, { id: "job-1", message: "private follow-up" }), true);
  assert.equal(Check(send.parameters, { id: "job-1", message: "private follow-up", delivery: "follow_up" }), true);
  assert.equal(Check(send.parameters, { id: "job-1", message: "private redirect", delivery: "redirect" }), true);
  assert.equal(Check(send.parameters, { id: "job-0", message: "private follow-up" }), false);
  assert.equal(Check(send.parameters, { id: "job-1", message: "" }), false);
  assert.equal(Check(send.parameters, { id: "job-1", message: "x".repeat(51_201) }), false);
  assert.equal(Check(send.parameters, { id: "job-1", message: "private", extra: true }), false);

  await startJobs({ tasks: [{ task: "first task" }] }, services, {} as never);
  const oversized = "😀".repeat(12_801);
  assert.equal(Check(send.parameters, { id: "job-1", message: oversized }), true);
  const rejectedBytes = await send.execute("call", { id: "job-1", message: oversized }, undefined, undefined, {} as never);
  assert.equal(text(rejectedBytes), "Message exceeds 51200 UTF-8 bytes.");
  assert.equal(services.manager.get("job-1")?.queuedFollowUp, false);
  assert.deepEqual(runner.sessions[0]?.prompts, ["first task"]);
  assert.deepEqual(runner.sessions[0]?.steers, []);

  const queued = await send.execute("call", { id: "job-1", message: "PRIVATE_QUEUED_MESSAGE" }, undefined, undefined, {} as never);
  assert.equal(text(queued), "Queued follow-up for job: job-1.");
  assert.equal(services.manager.get("job-1")?.queuedFollowUp, true);
  assertPublicJobDetails(queued.details);
  assert.doesNotMatch(JSON.stringify(queued), /PRIVATE_QUEUED_MESSAGE/u);
  assert.doesNotMatch(send.renderResult(queued, { expanded: true }, { fg: (_color: string, value: string) => value }).render(160).join("\n"), /PRIVATE_QUEUED_MESSAGE/u);
});

test("subagent_send renders its outcome without reading status", async () => {
  const { services, runner } = createServices();
  await startJobs({ tasks: Array.from({ length: 5 }, (_, i) => ({ task: `task-${i}` })) }, services, {} as never);
  settle(runner, 0);
  services.manager.discard("job-1");
  services.manager.get = () => { throw new Error("status read"); };
  const result = await sendJob({ id: "job-1", message: "follow up" }, services);
  assert.equal(text(result), "Queued follow-up for job: job-1.");
  assert.deepEqual(result.details.jobs, [{ id: "job-1", state: "queued", sessionState: "open", generationNumber: 2, workState: "queued", resultState: "none", task: "task-0", launchModel: "parent/model", launchThinkingLevel: "high", launchThinkingSource: "parent" }]);
  assertPublicJobDetails(result.details);
});

test("subagent_send reports a capacity-blocked follow-up as queued rather than started", async () => {
  const pi = new FakePi();
  const { services, runner } = createServices();
  registerSubagentTools(pi as never, services);
  const send = pi.tools.get("subagent_send");
  assert.ok(send);

  await startJobs({ tasks: Array.from({ length: 5 }, (_, index) => ({ task: `task ${index + 1}` })) }, services, {} as never);
  settle(runner, 0);
  await flush();
  assert.deepEqual(runner.sessions.map((session) => session.prompts), [
    ["task 1"],
    ["task 2"],
    ["task 3"],
    ["task 4"],
    ["task 5"],
  ]);

  await controlJobs({ action: "discard", ids: ["job-1"] }, services);
  const queued = await send.execute("call", { id: "job-1", message: "PRIVATE_CAPACITY_BLOCKED" }, undefined, undefined, {} as never);

  assert.equal(text(queued), "Queued follow-up for job: job-1.");
  assert.equal(services.manager.get("job-1")?.generation.state, "queued");
  assert.deepEqual(runner.sessions[0]?.prompts, ["task 1"]);
  assert.doesNotMatch(JSON.stringify(queued), /PRIVATE_CAPACITY_BLOCKED/u);
});

test("control cancel reports the removed generation after follow-up starts", async () => {
  const { services, runner } = createServices();

  await startJobs({
    tasks: Array.from({ length: 5 }, (_, index) => ({ task: `task ${index + 1}` })),
  }, services, {} as never);
  await sendJob({ id: "job-5", message: "follow up after cancellation" }, services);
  const unsubscribe = services.manager.subscribe((sessions) => {
    const job = sessions.find((session) => session.id === "job-5");
    if (job?.generation.number === 2 && job.generation.state === "queued") settle(runner, 0);
  });

  const cancelled = await controlJobs({ action: "cancel", ids: ["job-5"] }, services);
  unsubscribe();

  assert.deepEqual(cancelled.details.jobs.map((job) => [
    job.id,
    job.generationNumber,
    job.workState,
    job.resultState,
  ]), [["job-5", 1, "cancelled", "none"]]);
  assertPublicJobDetails(cancelled.details);
  assert.equal(services.manager.get("job-5")?.queuedFollowUp, false);
  assert.equal(services.manager.get("job-5")?.generation.number, 2);
  assert.equal(services.manager.get("job-5")?.generation.state, "running");
  assert.deepEqual(runner.sessions[4]?.prompts, ["follow up after cancellation"]);
  assert.ok(runner.openCalls.every((call) => call.accessMode === "read-only"));
});

test("subagent_send reports a synchronously settled help reply as sent rather than queued", async () => {
  const pi = new FakePi();
  const { services, runner } = createSynchronousHelpReplyServices(false);
  registerSubagentTools(pi as never, services);
  const send = pi.tools.get("subagent_send");
  assert.ok(send);

  await startJobs({ tasks: [{ task: "first task" }] }, services, {} as never);
  const child = runner.sessions[0];
  assert.ok(child);
  child.emit({ type: "report", reportId: "old-help", kind: "help_request", message: "PRIVATE_OLD_HELP_QUESTION", timestamp: 101 });
  child.emit({ type: "settled", result: completed("paused for help") });
  await flush();

  const reply = await send.execute("call", { id: "job-1", message: "PRIVATE_HELP_REPLY" }, undefined, undefined, {} as never);

  assert.equal(text(reply), "Sent help reply to job: job-1.");
  assert.equal(services.manager.get("job-1")?.generation.state, "completed");
  assert.doesNotMatch(JSON.stringify(reply), /PRIVATE_HELP_REPLY|PRIVATE_OLD_HELP_QUESTION/u);
});

test("subagent_send leaves a synchronously reported new help request waiting", async () => {
  const pi = new FakePi();
  const { services, runner } = createSynchronousHelpReplyServices(true);
  registerSubagentTools(pi as never, services);
  const send = pi.tools.get("subagent_send");
  const status = pi.tools.get("subagent_status");
  assert.ok(send && status);

  await startJobs({ tasks: [{ task: "first task" }] }, services, {} as never);
  const child = runner.sessions[0];
  assert.ok(child);
  child.emit({ type: "report", reportId: "old-help", kind: "help_request", message: "PRIVATE_OLD_HELP_QUESTION", timestamp: 101 });
  child.emit({ type: "settled", result: completed("paused for help") });
  await flush();

  const reply = await send.execute("call", { id: "job-1", message: "PRIVATE_HELP_REPLY" }, undefined, undefined, {} as never);
  const currentStatus = await status.execute("call", { id: "job-1" }, undefined, undefined, {} as never);

  assert.equal(text(reply), "Sent help reply to job: job-1.");
  assert.equal(services.manager.get("job-1")?.generation.state, "waiting_for_parent");
  assert.equal(services.manager.get("job-1")?.pendingHelpReportId, "new-help");
  assert.match(text(currentStatus), /Work: waiting_for_parent/u);
  assert.match(text(currentStatus), /Pending help:/u);
  assert.deepEqual(services.manager.readInbox("job-1").map((report) => report.reportId), ["old-help", "new-help"]);
  assert.doesNotMatch(JSON.stringify(reply), /PRIVATE_HELP_REPLY|PRIVATE_OLD_HELP_QUESTION|PRIVATE_NEW_HELP_QUESTION/u);
  assert.doesNotMatch(JSON.stringify(currentStatus), /PRIVATE_HELP_REPLY|PRIVATE_OLD_HELP_QUESTION/u);
});

test("subagent_send queues a capacity-blocked help reply without exposing it and delivers it after a slot opens", async () => {
  const pi = new FakePi();
  const { services, runner } = createServices();
  registerSubagentTools(pi as never, services);
  const send = pi.tools.get("subagent_send");
  assert.ok(send);

  await startJobs({ tasks: Array.from({ length: 5 }, (_, index) => ({ task: `task ${index + 1}` })) }, services, {} as never);
  const target = runner.sessions[0];
  assert.ok(target);
  target.emit({ type: "report", reportId: "need-help", kind: "help_request", message: "PRIVATE_HELP_QUESTION", timestamp: 1 });
  target.emit({ type: "settled", result: completed("paused for help") });
  await flush();

  assert.equal(services.manager.get("job-1")?.generation.state, "waiting_for_parent");
  assert.deepEqual(runner.sessions.slice(1).map((session) => session.prompts), [
    ["task 2"],
    ["task 3"],
    ["task 4"],
    ["task 5"],
  ]);

  const queued = await send.execute("call", { id: "job-1", message: "PRIVATE_HELP_REPLY" }, undefined, undefined, {} as never);
  assert.equal(text(queued), "Queued help reply to job: job-1.");
  assert.deepEqual(queued.details.jobs.map((job: PublicJobDetail) => [job.state, job.sessionState, job.workState]), [
    ["running", "open", "waiting_for_parent"],
  ]);
  assert.deepEqual(target.prompts, ["task 1"]);
  assert.doesNotMatch(JSON.stringify(queued), /PRIVATE_HELP_REPLY|PRIVATE_HELP_QUESTION/u);
  assert.match(send.renderResult(queued, { expanded: false }, { fg: (_color: string, value: string) => value }).render(160).join("\n"), /Queued help reply to job: job-1\./u);

  settle(runner, 1);
  await flush();
  assert.equal(services.manager.get("job-1")?.generation.state, "running");
  assert.deepEqual(target.prompts, ["task 1", "PRIVATE_HELP_REPLY"]);
});

test("subagent_send returns a safe diagnostic for unexpected redirect transport failures", async () => {
  const pi = new FakePi();
  const { services, runner } = createServices();
  registerSubagentTools(pi as never, services);
  const send = pi.tools.get("subagent_send");
  assert.ok(send);

  await startJobs({ tasks: [{ task: "first task" }] }, services, {} as never);
  const running = runner.sessions[0];
  assert.ok(running);
  running.steer = async () => {
    throw new Error("PRIVATE_TRANSPORT_FAILURE\u001b[2J\u0000");
  };

  const result = await send.execute("call", { id: "job-1", message: "PRIVATE_REDIRECT", delivery: "redirect" }, undefined, undefined, {} as never);

  assert.equal(text(result), "Unable to send message. Check the job status and try again.");
  assert.deepEqual(result.details.diagnostics, ["Unable to send message. Check the job status and try again."]);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_TRANSPORT_FAILURE|\u001b|\u0000/u);
});

test("subagent_send reports immediate follow-ups, redirects, and help replies with safe status", async () => {
  const pi = new FakePi();
  const { services, runner } = createServices();
  registerSubagentTools(pi as never, services);
  const send = pi.tools.get("subagent_send");
  assert.ok(send);

  await startJobs({ tasks: [{ task: "first task" }] }, services, {} as never);
  const redirected = await send.execute("call", { id: "job-1", message: "PRIVATE_REDIRECT", delivery: "redirect" }, undefined, undefined, {} as never);
  assert.equal(text(redirected), "Redirected running job: job-1.");
  assert.deepEqual(runner.sessions[0]?.steers, ["PRIVATE_REDIRECT"]);
  assert.doesNotMatch(JSON.stringify(redirected), /PRIVATE_REDIRECT/u);

  settle(runner, 0);
  await flush();
  await controlJobs({ action: "collect", ids: ["job-1"] }, services);
  const immediate = await send.execute("call", { id: "job-1", message: "PRIVATE_IMMEDIATE" }, undefined, undefined, {} as never);
  assert.equal(text(immediate), "Started follow-up for job: job-1.");
  await flush();
  assert.deepEqual(runner.sessions[0]?.prompts, ["first task", "PRIVATE_IMMEDIATE"]);
  assert.equal(services.manager.get("job-1")?.generation.number, 2);

  runner.sessions[0]?.emit({ type: "report", reportId: "help", kind: "help_request", message: "PRIVATE_HELP_QUESTION", timestamp: 1 });
  settle(runner, 0, completed("stopped for help"));
  await flush();
  const helpReply = await send.execute("call", { id: "job-1", message: "PRIVATE_HELP_REPLY" }, undefined, undefined, {} as never);
  assert.equal(text(helpReply), "Sent help reply to job: job-1.");
  await flush();
  assert.deepEqual(runner.sessions[0]?.prompts, ["first task", "PRIVATE_IMMEDIATE", "PRIVATE_HELP_REPLY"]);
  assert.doesNotMatch(JSON.stringify(helpReply), /PRIVATE_HELP_REPLY|PRIVATE_HELP_QUESTION/u);
});

test("subagent_send reports unknown IDs and invalid delivery states without sending", async () => {
  const pi = new FakePi();
  const { services, runner } = createServices();
  registerSubagentTools(pi as never, services);
  const send = pi.tools.get("subagent_send");
  assert.ok(send);

  const unknown = await send.execute("call", { id: "job-404", message: "PRIVATE_UNKNOWN" }, undefined, undefined, {} as never);
  assert.equal(text(unknown), "Unknown job: job-404");

  await startJobs({ tasks: [{ task: "first task" }] }, services, {} as never);
  settle(runner, 0);
  await flush();
  const invalidDelivery = await send.execute("call", { id: "job-1", message: "PRIVATE_REJECTED", delivery: "redirect" }, undefined, undefined, {} as never);
  assert.equal(text(invalidDelivery), "Cannot redirect job: job-1 is not running; use follow_up instead.");
  assert.deepEqual(runner.sessions[0]?.steers, []);
  assert.doesNotMatch(JSON.stringify(invalidDelivery), /PRIVATE_REJECTED/u);
});

test("registered tools expose strict schema boundaries and required guidance", () => {
  const pi = new FakePi();
  const { services } = createServices();
  registerSubagentTools(pi as never, services, false);

  assert.deepEqual([...pi.tools.keys()], [
    "subagent_agents",
    "subagent_start",
    "subagent_status",
    "subagent_inbox",
    "subagent_wait",
    "subagent_send",
    "subagent_control",
  ]);

  const startSchema = StartParams as unknown as {
    additionalProperties: boolean;
    properties: { tasks: { minItems: number; maxItems: number; items: { properties: { task: { minLength: number }; agent: { default: string }; writeAccess: { default: boolean }; model: { minLength: number; pattern: string } } } } };
  };
  const statusSchema = StatusParams as unknown as { additionalProperties: boolean; properties: { id: { type: string } } };
  const inboxSchema = InboxParams as unknown as {
    properties: Record<string, unknown>;
    additionalProperties: boolean;
  };
  const controlSchema = ControlParams as unknown as {
    properties: { action: { enum: string[] }; ids: { minItems: number; maxItems: number } };
    additionalProperties: boolean;
  };
  assert.equal(startSchema.additionalProperties, false);
  assert.equal(startSchema.properties.tasks.minItems, 1);
  assert.equal(startSchema.properties.tasks.maxItems, 8);
  assert.equal(startSchema.properties.tasks.items.properties.task.minLength, 1);
  assert.equal(startSchema.properties.tasks.items.properties.agent.default, "generic");
  assert.equal(startSchema.properties.tasks.items.properties.writeAccess.default, false);
  const taskProperties = startSchema.properties.tasks.items.properties;
  assert.equal(taskProperties.model.minLength, 1);
  assert.equal(new RegExp(taskProperties.model.pattern).test("ollama/llama3.1:8b"), true);
  assert.equal(new RegExp(taskProperties.model.pattern).test(" leading"), false);
  assert.equal(new RegExp(taskProperties.model.pattern).test("vendor/model\u0000name"), false);
  assert.equal(statusSchema.properties.id.type, "string");
  assert.equal(statusSchema.additionalProperties, false);
  assert.deepEqual(Object.keys(inboxSchema.properties), ["id"]);
  assert.equal(inboxSchema.additionalProperties, false);
  assert.deepEqual(controlSchema.properties.action.enum, ["cancel", "collect", "discard", "close"]);
  assert.equal(controlSchema.additionalProperties, false);
  for (const action of ["cancel", "collect", "discard", "close"]) {
    assert.equal(Check(ControlParams, { action, ids: ["job-1"] }), true);
  }
  assert.equal(Check(ControlParams, { action: "close", ids: ["job-1"], unexpected: true }), false);
  assert.equal(controlSchema.properties.ids.minItems, 1);
  assert.equal(controlSchema.properties.ids.maxItems, 8);
  const agentsSchema = AgentsParams as unknown as {
    type: string;
    properties: Record<string, unknown>;
    additionalProperties: boolean;
  };
  assert.equal(agentsSchema.type, "object");
  assert.deepEqual(agentsSchema.properties, {});
  assert.equal(agentsSchema.additionalProperties, false);
  assert.match(pi.tools.get("subagent_agents")?.description ?? "", /only when.*unknown/i);
  assert.match(pi.tools.get("subagent_agents")?.description ?? "", /launch allowlist.*not.*authorization/i);

  for (const name of ["subagent_start", "subagent_status", "subagent_control"]) {
    const description = pi.tools.get(name)?.description ?? "";
    assert.match(description, /self-contained/i);
    assert.match(description, /read-only/i);
    assert.match(description, /collected.*context/i);
    assert.match(description, /each job.*50 KiB/i);
    assert.match(description, /batched collection.*50 KiB aggregate/i);
    assert.match(description, /concise.*split.*collect.*individually/i);
    assert.match(description, /non-overlapping/i);
  }
  assert.ok(pi.tools.get("subagent_agents"));
  assert.equal(pi.tools.get("subagent_agents")?.parameters, AgentsParams);
  assert.ok(pi.tools.get("subagent_inbox"));
  assert.equal(pi.tools.get("subagent_inbox")?.parameters, InboxParams);
  const inboxDescription = pi.tools.get("subagent_inbox")?.description ?? "";
  assert.match(inboxDescription, /read and clear unread progress and help reports/i);
  assert.match(inboxDescription, /50 KiB aggregate cap/i);
  assert.match(inboxDescription, /remaining reports stay unread/i);
  assert.match(inboxDescription, /does not change job work, results, or session lifecycle/i);
  assert.ok(pi.tools.get("subagent_wait"));
  assert.equal(pi.tools.get("subagent_wait")?.parameters, WaitParams);
  assert.match(pi.tools.get("subagent_wait")?.description ?? "", /at most 5 minutes/i);
  assert.ok(pi.tools.get("subagent_send"));
  assert.equal(pi.tools.get("subagent_send")?.parameters, SendParams);
  const sendDescription = pi.tools.get("subagent_send")?.description ?? "";
  assert.match(sendDescription, /follow_up.*generation.*result.*barrier/i);
  assert.match(sendDescription, /follow_up or redirect.*answers a waiting help request/i);
  assert.match(sendDescription, /otherwise.*redirect.*requires.*running/i);
  assert.match(sendDescription, /sessions stay open/i);
  const controlDescription = pi.tools.get("subagent_control")?.description ?? "";
  assert.match(controlDescription, /cancel, collect, and discard leave sessions open/i);
  assert.match(controlDescription, /close.*when no further work is needed/i);
});

const runtimeStartTool = async (allowThinkingOverrides: boolean) => {
  const pi = new FakePi();
  createSimpleSubagentsExtension({
    loadConfig: async () => ({
      config: { confirmWrites: false, allowThinkingOverrides },
    }),
    discoverProfiles: async () => ({
      agents: [{ ...profile, name: "generic", source: "builtin" as const }],
      diagnostics: [],
    }),
  })(pi as never);

  assert.equal(pi.tools.has("subagent_start"), false);
  await pi.emit("session_start", {}, fakeContext({ hasUI: true }, pi));
  const start = pi.tools.get("subagent_start");
  assert.ok(start);
  return start;
};

const createReplacementRuntime = async (runner = new ControlledSessionRunner()): Promise<{
  pi: FakePi;
  manager: SubagentManager;
  runner: ControlledSessionRunner;
}> => {
  const pi = new FakePi();
  const manager = new SubagentManager({ runner });
  createSimpleSubagentsExtension({
    createManager: () => manager,
    loadConfig: async () => ({ config: { confirmWrites: false, allowThinkingOverrides: false } }),
    discoverProfiles: async () => ({ agents: [{ ...profile, name: "generic", source: "builtin" }], diagnostics: [] }),
  })(pi as never);
  await pi.emit("session_start", {}, fakeContext({ hasUI: true }, pi));
  return { pi, manager, runner };
};

const openReplacementChild = async (manager: SubagentManager): Promise<void> => {
  await manager.enqueue(
    [{ task: "replacement child", agent: "generic", writeAccess: false }],
    new Map([["generic", { ...profile, name: "generic", source: "builtin" }]]),
    { cwd: "/workspace" },
  );
};

test("session_before_switch cancels without closing child sessions when declined", async () => {
  const { pi, manager, runner } = await createReplacementRuntime();
  await openReplacementChild(manager);

  const result = await pi.emit("session_before_switch", {}, fakeContext({ hasUI: true, confirmResult: false }, pi));

  assert.deepEqual(result, [{ cancel: true }]);
  assert.equal(pi.confirmations.length, 1);
  assert.equal(runner.sessions[0]?.closeCalls, 0);
  assert.equal(manager.get("job-1")?.state, "open");
  runner.sessions[0]?.emit({
    type: "report",
    reportId: "still-listening",
    kind: "help_request",
    message: "need help",
    timestamp: 1,
  });
  settle(runner, 0, completed("paused for help"));
  assert.equal(pi.sendAttempts, 1);
});

test("session_before_switch closes child sessions before permitting an accepted replacement", async () => {
  const { pi, manager, runner } = await createReplacementRuntime();
  await openReplacementChild(manager);

  const result = await pi.emit("session_before_switch", {}, fakeContext({ hasUI: true }, pi));

  assert.deepEqual(result, [undefined]);
  assert.equal(pi.confirmations.length, 1);
  assert.match(pi.confirmations[0]?.[1] ?? "", /all child sessions will close/i);
  assert.equal(runner.sessions[0]?.closeCalls, 1);
  assert.equal(manager.get("job-1")?.state, "closed");
});

test("session_before_fork cancels without closing child sessions when declined", async () => {
  const { pi, manager, runner } = await createReplacementRuntime();
  await openReplacementChild(manager);

  const result = await pi.emit("session_before_fork", {}, fakeContext({ hasUI: true, confirmResult: false }, pi));

  assert.deepEqual(result, [{ cancel: true }]);
  assert.equal(pi.confirmations.length, 1);
  assert.equal(runner.sessions[0]?.closeCalls, 0);
  assert.equal(manager.get("job-1")?.state, "open");
});

test("session_before_fork closes child sessions before permitting an accepted replacement", async () => {
  const { pi, manager, runner } = await createReplacementRuntime();
  await openReplacementChild(manager);

  const result = await pi.emit("session_before_fork", {}, fakeContext({ hasUI: true }, pi));

  assert.deepEqual(result, [undefined]);
  assert.equal(pi.confirmations.length, 1);
  assert.equal(runner.sessions[0]?.closeCalls, 1);
  assert.equal(manager.get("job-1")?.state, "closed");
});

for (const event of ["session_before_switch", "session_before_fork"] as const) {
  test(`${event} cancels an accepted replacement when the child close rejects`, async () => {
    const runner = new ControlledSessionRunner({ closeRejects: new Error("child close rejected") });
    const { pi, manager } = await createReplacementRuntime(runner);
    await openReplacementChild(manager);

    const result = await pi.emit(event, {}, fakeContext({ hasUI: true }, pi));

    assert.deepEqual(result, [{ cancel: true }]);
    assert.equal(pi.confirmations.length, 1);
    assert.equal(runner.sessions[0]?.closeCalls, 1);
    assert.equal(manager.get("job-1")?.state, "failed");
  });
}

test("parent replacement is permitted on retry after a close-rejected child exits", async () => {
  const runner = new ControlledSessionRunner({ closeRejects: new Error("child close rejected") });
  const { pi, manager } = await createReplacementRuntime(runner);
  await openReplacementChild(manager);

  const blocked = await pi.emit("session_before_switch", {}, fakeContext({ hasUI: true }, pi));
  assert.deepEqual(blocked, [{ cancel: true }]);

  runner.sessions[0]?.exit({ exitCode: 0, expected: true, stderr: "" });
  await flush();
  const retry = await pi.emit("session_before_switch", {}, fakeContext({ hasUI: false }, pi));

  assert.deepEqual(retry, [undefined]);
  assert.equal(pi.confirmations.length, 1);
  assert.equal(manager.get("job-1")?.state, "closed");
});

test("session_before_switch and session_before_fork permit replacement without UI when no child can be live", async () => {
  const { pi, manager } = await createReplacementRuntime();
  await openReplacementChild(manager);
  await manager.closeAll();

  const closed = await pi.emit("session_before_switch", {}, fakeContext({ hasUI: false }, pi));
  assert.deepEqual(closed, [undefined]);
  assert.equal(pi.confirmations.length, 0);

  const failedRunner = new ControlledSessionRunner();
  failedRunner.failNextOpen(new Error("child exited"));
  const failedRuntime = await createReplacementRuntime(failedRunner);
  await openReplacementChild(failedRuntime.manager);
  assert.equal(failedRuntime.manager.get("job-1")?.state, "failed");
  const failed = await failedRuntime.pi.emit("session_before_fork", {}, fakeContext({ hasUI: false }, failedRuntime.pi));
  assert.deepEqual(failed, [undefined]);
  assert.equal(failedRuntime.pi.confirmations.length, 0);
});

test("session_before_switch cancels in noninteractive mode and waits for accepted child cleanup", async () => {
  const { pi, manager, runner } = await createReplacementRuntime();
  await openReplacementChild(manager);

  const noninteractive = await pi.emit("session_before_switch", {}, fakeContext({ hasUI: false }, pi));
  assert.deepEqual(noninteractive, [{ cancel: true }]);
  assert.equal(runner.sessions[0]?.closeCalls, 0);

  let resolveClose!: () => void;
  const pendingClose = new Promise<void>((resolve) => { resolveClose = resolve; });
  const closeAll = manager.closeAll.bind(manager);
  manager.closeAll = async () => {
    await pendingClose;
    await closeAll();
  };
  let settled = false;
  const replacing = pi.emit("session_before_switch", {}, fakeContext({ hasUI: true }, pi)).then((result) => {
    settled = true;
    return result;
  });
  await flush();
  assert.equal(settled, false);
  assert.equal(runner.sessions[0]?.closeCalls, 0);

  resolveClose();
  assert.deepEqual(await replacing, [undefined]);
});

test("session_before_fork cancels safely when confirmation or closeAll fails", async () => {
  const confirmationFailure = await createReplacementRuntime();
  await openReplacementChild(confirmationFailure.manager);
  const throwingContext = fakeContext({ hasUI: true }, confirmationFailure.pi);
  throwingContext.ui.confirm = async () => { throw new Error("confirmation failed"); };

  const confirmationResult = await confirmationFailure.pi.emit("session_before_fork", {}, throwingContext);
  assert.deepEqual(confirmationResult, [{ cancel: true }]);
  assert.equal(confirmationFailure.runner.sessions[0]?.closeCalls, 0);

  const closeFailure = await createReplacementRuntime();
  await openReplacementChild(closeFailure.manager);
  closeFailure.manager.closeAll = async () => { throw new Error("close failed"); };
  const closeResult = await closeFailure.pi.emit("session_before_fork", {}, fakeContext({ hasUI: true }, closeFailure.pi));
  assert.deepEqual(closeResult, [{ cancel: true }]);
});

test("session_before_switch and session_before_fork share a pending replacement confirmation", async () => {
  const { pi, manager } = await createReplacementRuntime();
  await openReplacementChild(manager);
  let confirmationCalls = 0;
  let resolveConfirmation!: (confirmed: boolean) => void;
  const context = fakeContext({ hasUI: true }, pi);
  context.ui.confirm = async () => {
    confirmationCalls += 1;
    return new Promise<boolean>((resolve) => { resolveConfirmation = resolve; });
  };

  const switchResult = pi.emit("session_before_switch", {}, context);
  const forkResult = pi.emit("session_before_fork", {}, context);
  await flush();
  assert.equal(confirmationCalls, 1);

  resolveConfirmation(false);
  assert.deepEqual(await switchResult, [{ cancel: true }]);
  assert.deepEqual(await forkResult, [{ cancel: true }]);
});

test("runtime registers persistent UI for an empty session without throwing", async () => {
  const pi = new FakePi();
  const manager = new SubagentManager({ runner: new ControlledSessionRunner() });
  let subscriptions = 0;
  const subscribe = manager.subscribe.bind(manager);
  manager.subscribe = (listener) => {
    subscriptions += 1;
    return subscribe(listener);
  };

  createSimpleSubagentsExtension({
    createManager: () => manager,
    loadConfig: async () => ({ config: { confirmWrites: false, allowThinkingOverrides: false } }),
    discoverProfiles: async () => ({ agents: [], diagnostics: [] }),
  })(pi as never);
  await pi.emit("session_start", {}, fakeContext({ hasUI: true, mode: "tui" }, pi));
  await pi.emit("session_shutdown", {}, fakeContext({ hasUI: true, mode: "tui" }, pi));

  assert.equal(pi.commands.has("subagents"), true);
  assert.deepEqual(pi.widgetRegistrations, []);
  assert.equal(subscriptions, 1);
  assert.deepEqual(manager.list(), []);
});

test("runtime registers persistent UI while a session is active without throwing", async () => {
  const pi = new FakePi();
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  let subscriptions = 0;
  const subscribe = manager.subscribe.bind(manager);
  manager.subscribe = (listener) => {
    subscriptions += 1;
    return subscribe(listener);
  };

  createSimpleSubagentsExtension({
    createManager: () => manager,
    loadConfig: async () => ({ config: { confirmWrites: false, allowThinkingOverrides: false } }),
    discoverProfiles: async () => ({
      agents: [{ ...profile, name: "generic", source: "builtin" }],
      diagnostics: [],
    }),
  })(pi as never);
  const ctx = fakeContext({ hasUI: true, mode: "tui" }, pi);
  await pi.emit("session_start", {}, ctx);
  const start = pi.tools.get("subagent_start");
  assert.ok(start);
  await start.execute("call", { tasks: [{ task: "run persistent work" }] }, undefined, undefined, ctx);

  assert.equal(pi.commands.has("subagents"), true);
  assert.equal(typeof pi.widgetRegistrations.at(-1)?.[1], "function");
  assert.equal(subscriptions, 1);

  await pi.emit("session_shutdown", {}, ctx);
  assert.equal(pi.widgetRegistrations.at(-1)?.[1], undefined);
  assert.deepEqual(runner.sessions.map((session) => [session.abortCalls, session.closeCalls]), [[1, 1]]);
});

test("runtime constructs a Pi RPC runner for the persistent manager", () => {
  const pi = new FakePi();
  const controlledRunner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner: controlledRunner });
  let receivedRunner: unknown;

  createSimpleSubagentsExtension({
    createManager: (runner) => {
      receivedRunner = runner;
      return manager;
    },
  })(pi as never);

  assert.ok(receivedRunner instanceof PiRpcSessionRunner);
});

test("runtime registers the disabled start schema after config loads", async () => {
  const start = await runtimeStartTool(false);
  assert.equal(Check(start.parameters, {
    tasks: [{ task: "review", thinkingLevel: "high" }],
  }), false);
});

test("runtime registers the enabled start schema after opt-in", async () => {
  const start = await runtimeStartTool(true);
  assert.equal(Check(start.parameters, {
    tasks: [{ task: "review", thinkingLevel: "high" }],
  }), true);
});

test("runtime delivers help context only after settlement and resumes an immediate reply in the same generation", async () => {
  const pi = new FakePi();
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  const subscribedListeners: Array<(event: Parameters<Parameters<SubagentManager["subscribeEvents"]>[0]>[0]) => void> = [];
  const subscribeEvents = manager.subscribeEvents.bind(manager);
  manager.subscribeEvents = (listener) => {
    subscribedListeners.push(listener);
    return subscribeEvents(listener);
  };

  createSimpleSubagentsExtension({
    createManager: () => manager,
    loadConfig: async () => ({ config: { confirmWrites: false, allowThinkingOverrides: false } }),
    discoverProfiles: async () => ({
      agents: [{ ...profile, name: "generic", source: "builtin" }],
      diagnostics: [],
    }),
  })(pi as never);
  const ctx = fakeContext({ hasUI: true }, pi);
  await pi.emit("session_start", {}, ctx);
  await manager.enqueue(
    [{ task: "request help", agent: "generic", writeAccess: false }],
    new Map([["generic", { ...profile, name: "generic", source: "builtin" }]]),
    { cwd: "/workspace" },
  );

  const child = runner.sessions[0];
  assert.ok(child);
  child.emit({
    type: "report",
    reportId: "progress-1",
    kind: "progress",
    message: "PRIVATE_PROGRESS",
    timestamp: 1,
  });
  const unsafeHelp = `Need\u0000 help\u001b[2J now\n${"😀".repeat(REPORT_MAX_BYTES)}`;
  child.emit({
    type: "report",
    reportId: "help-1",
    kind: "help_request",
    message: unsafeHelp,
    timestamp: 2,
  });

  await manager.send("job-1", "Independent follow-up before settlement");
  assert.equal(subscribedListeners.length, 1);
  assert.equal(pi.sendAttempts, 0);
  assert.deepEqual(pi.notifications, []);
  assert.equal(manager.get("job-1")?.generation.state, "running");
  assert.equal(manager.get("job-1")?.queuedFollowUp, true);
  assert.deepEqual(child.prompts, ["request help"]);

  const paused = completed("stopped for help");
  child.emit({ type: "settled", result: paused });
  child.emit({ type: "settled", result: paused });
  await flush();

  assert.equal(pi.sendAttempts, 1);
  assert.equal(pi.sentMessages.length, 1);
  assert.deepEqual(pi.notifications, [["Subagent job-1 requested help.", "warning"]]);
  const delivered = pi.sentMessages[0];
  assert.deepEqual(delivered?.options, { deliverAs: "steer", triggerTurn: true });
  assert.equal(delivered?.message.customType, "simple-subagents-help");
  assert.equal(delivered?.message.display, true);
  assert.equal(Object.hasOwn(delivered?.message ?? {}, "details"), false);
  assert.match(delivered?.message.content ?? "", /Subagent help request\nSession: job-1\nGeneration: 1\n\nNeed help now/u);
  assert.ok(Buffer.byteLength(delivered?.message.content ?? "", "utf8") <= REPORT_MAX_BYTES);
  assert.doesNotMatch(delivered?.message.content ?? "", /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]|PRIVATE_PROGRESS/u);
  assert.equal(manager.get("job-1")?.generation.state, "waiting_for_parent");

  await manager.send("job-1", "Use the stable API");
  await flush();
  assert.equal(manager.get("job-1")?.generation.number, 1);
  assert.equal(manager.get("job-1")?.generation.state, "running");
  assert.deepEqual(child.prompts, ["request help", "Use the stable API"]);

  child.emit({
    type: "report",
    reportId: "help-1",
    kind: "help_request",
    message: "duplicate through the manager",
    timestamp: 3,
  });
  assert.equal(pi.sendAttempts, 1);
  assert.equal(pi.notifications.length, 1);
  assert.equal(manager.get("job-1")?.reports.length, 2);
  await pi.emit("session_shutdown", {}, ctx);
});

test("runtime injects one newly selected help report per resumed run in the same generation", async () => {
  const pi = new FakePi();
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  createSimpleSubagentsExtension({
    createManager: () => manager,
    loadConfig: async () => ({ config: { confirmWrites: false, allowThinkingOverrides: false } }),
    discoverProfiles: async () => ({
      agents: [{ ...profile, name: "generic", source: "builtin" }],
      diagnostics: [],
    }),
  })(pi as never);
  const ctx = fakeContext({ hasUI: true }, pi);
  await pi.emit("session_start", {}, ctx);
  await manager.enqueue(
    [{ task: "request repeated help", agent: "generic", writeAccess: false }],
    new Map([["generic", { ...profile, name: "generic", source: "builtin" }]]),
    { cwd: "/workspace" },
  );

  const child = runner.sessions[0];
  assert.ok(child);
  child.emit({ type: "report", reportId: "help-a", kind: "help_request", message: "Question A", timestamp: 1 });
  child.emit({ type: "report", reportId: "help-a2", kind: "help_request", message: "Extra question A2", timestamp: 2 });
  settle(runner, 0, completed("paused for A"));
  await flush();

  assert.equal(manager.get("job-1")?.generation.number, 1);
  assert.equal(manager.get("job-1")?.pendingHelpReportId, "help-a");
  assert.equal(pi.sentMessages.length, 1);
  assert.match(pi.sentMessages[0]?.message.content ?? "", /Question A/u);
  assert.doesNotMatch(pi.sentMessages[0]?.message.content ?? "", /A2/u);

  await manager.send("job-1", "Answer A");
  await flush();
  child.emit({ type: "report", reportId: "help-b", kind: "help_request", message: "Question B", timestamp: 3 });
  settle(runner, 0, completed("paused for B"));
  await flush();

  assert.equal(manager.get("job-1")?.generation.number, 1);
  assert.equal(manager.get("job-1")?.pendingHelpReportId, "help-b");
  assert.equal(pi.sentMessages.length, 2);
  assert.match(pi.sentMessages[1]?.message.content ?? "", /Question B/u);

  await manager.send("job-1", "Answer B");
  await flush();
  settle(runner, 0, completed("complete"));
  await flush();

  assert.equal(manager.get("job-1")?.generation.number, 1);
  assert.equal(manager.get("job-1")?.generation.state, "completed");
  assert.deepEqual(child.prompts, ["request repeated help", "Answer A", "Answer B"]);
  assert.deepEqual(manager.readInbox("job-1").map((report) => report.reportId), ["help-a", "help-a2", "help-b"]);
  assert.deepEqual(pi.sentMessages.map((message) => message.options), [
    { deliverAs: "steer", triggerTurn: true },
    { deliverAs: "steer", triggerTurn: true },
  ]);
  await pi.emit("session_shutdown", {}, ctx);
});

test("runtime delivers one bounded private-free session failure notice without triggering a turn", async () => {
  const pi = new FakePi();
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  createSimpleSubagentsExtension({
    createManager: () => manager,
    loadConfig: async () => ({ config: { confirmWrites: false, allowThinkingOverrides: false } }),
    discoverProfiles: async () => ({
      agents: [{ ...profile, name: "generic", source: "builtin" }],
      diagnostics: [],
    }),
  })(pi as never);
  const ctx = fakeContext({ hasUI: true }, pi);
  await pi.emit("session_start", {}, ctx);
  await manager.enqueue(
    [{ task: "PRIVATE_TASK", agent: "generic", writeAccess: false }],
    new Map([["generic", { ...profile, name: "generic", source: "builtin" }]]),
    { cwd: "/workspace" },
  );

  const child = runner.sessions[0];
  assert.ok(child);
  child.emit({ type: "output", text: "PRIVATE_OUTPUT" });
  child.exit({ exitCode: 1, expected: false, error: "PRIVATE_ERROR", stderr: "PRIVATE_STDERR" });
  child.exit({ exitCode: 1, expected: false, error: "PRIVATE_LATE_ERROR", stderr: "PRIVATE_LATE_STDERR" });
  await flush();

  assert.equal(pi.sendAttempts, 1);
  assert.deepEqual(pi.notifications, [["Subagent job-1 exited unexpectedly.", "warning"]]);
  const delivered = pi.sentMessages[0];
  assert.deepEqual(delivered?.options, { deliverAs: "nextTurn" });
  assert.equal(Object.hasOwn(delivered?.options ?? {}, "triggerTurn"), false);
  assert.equal(delivered?.message.customType, "simple-subagents-session-failed");
  assert.equal(delivered?.message.display, true);
  assert.equal(delivered?.message.content, "Subagent session exited unexpectedly.\nSession: job-1\nGeneration: 1\nPartial result ready: yes.");
  assert.ok(Buffer.byteLength(delivered?.message.content ?? "", "utf8") <= 1024);
  assert.doesNotMatch(JSON.stringify({ messages: pi.sentMessages, notifications: pi.notifications }), /PRIVATE_TASK|PRIVATE_OUTPUT|PRIVATE_ERROR|PRIVATE_STDERR|PRIVATE_LATE_ERROR|PRIVATE_LATE_STDERR/u);
  await pi.emit("session_shutdown", {}, ctx);
});

test("runtime contains synchronous session failure delivery and uses one fixed warning", async () => {
  const pi = new FakePi();
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  createSimpleSubagentsExtension({
    createManager: () => manager,
    loadConfig: async () => ({ config: { confirmWrites: false, allowThinkingOverrides: false } }),
    discoverProfiles: async () => ({
      agents: [{ ...profile, name: "generic", source: "builtin" }],
      diagnostics: [],
    }),
  })(pi as never);
  const ctx = fakeContext({ hasUI: true }, pi);
  await pi.emit("session_start", {}, ctx);
  await manager.enqueue(
    [{ task: "request work", agent: "generic", writeAccess: false }],
    new Map([["generic", { ...profile, name: "generic", source: "builtin" }]]),
    { cwd: "/workspace" },
  );
  pi.sendBehavior = () => { throw new Error("PRIVATE_SYNC_SEND_FAILURE"); };

  runner.sessions[0]?.exit({ exitCode: 1, expected: false, error: "PRIVATE_EXIT", stderr: "PRIVATE_STDERR" });
  await flush();

  assert.equal(pi.sendAttempts, 1);
  assert.equal(pi.sentMessages.length, 1);
  assert.deepEqual(pi.notifications, [["Unable to deliver subagent failure context.", "warning"]]);
  assert.doesNotMatch(JSON.stringify(pi.notifications), /PRIVATE_SYNC_SEND_FAILURE|PRIVATE_EXIT|PRIVATE_STDERR|exited unexpectedly/u);
  await pi.emit("session_shutdown", {}, ctx);
});

test("runtime replaces and cleans up the parent help listener", async () => {
  const pi = new FakePi();
  const manager = new SubagentManager({ runner: new ControlledSessionRunner() });
  const subscribedListeners: Array<(event: Parameters<Parameters<SubagentManager["subscribeEvents"]>[0]>[0]) => void> = [];
  let cleanups = 0;
  const subscribeEvents = manager.subscribeEvents.bind(manager);
  manager.subscribeEvents = (listener) => {
    subscribedListeners.push(listener);
    const unsubscribe = subscribeEvents(listener);
    return () => {
      cleanups += 1;
      unsubscribe();
    };
  };
  createSimpleSubagentsExtension({
    createManager: () => manager,
    loadConfig: async () => ({ config: { confirmWrites: false, allowThinkingOverrides: false } }),
    discoverProfiles: async () => ({ agents: [], diagnostics: [] }),
  })(pi as never);
  const firstContext = fakeContext({ hasUI: true }, pi);
  const secondContext = fakeContext({ hasUI: false }, pi);
  const event = (reportId: string, sessionId = "job-1") => ({
    type: "help_waiting" as const,
    report: {
      sessionId,
      generation: 7,
      reportId,
      kind: "help_request" as const,
      message: "help text",
      timestamp: 1,
    },
  });
  const failedEvent = {
    type: "session_failed" as const,
    sessionId: "job-1",
    generation: 7,
    reason: "unexpected_child_exit" as const,
    partialResultReady: true,
  };

  await pi.emit("session_start", {}, firstContext);
  subscribedListeners[0]?.(event("first"));
  await pi.emit("session_start", {}, secondContext);
  subscribedListeners[0]?.(event("captured-old", `unsafe\u001b[2J-${"x".repeat(2_000)}`));
  subscribedListeners[1]?.(event("second", `safe\u001b[2J-${"x".repeat(2_000)}`));

  assert.equal(subscribedListeners.length, 2);
  assert.equal(cleanups, 1);
  assert.equal(pi.sendAttempts, 2);
  assert.equal(pi.notifications.length, 1);
  const replacementContent = pi.sentMessages[1]?.message.content ?? "";
  assert.ok(Buffer.byteLength(replacementContent, "utf8") <= REPORT_MAX_BYTES);
  assert.doesNotMatch(replacementContent, /\u001b|\[2J/u);

  await pi.emit("session_shutdown", {}, secondContext);
  subscribedListeners[1]?.(event("captured-shutdown"));
  subscribedListeners[1]?.(failedEvent);

  assert.equal(cleanups, 2);
  assert.equal(pi.sendAttempts, 2);
});

test("runtime reports one bounded failure warning when synchronous help delivery throws", async () => {
  const pi = new FakePi();
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  createSimpleSubagentsExtension({
    createManager: () => manager,
    loadConfig: async () => ({ config: { confirmWrites: false, allowThinkingOverrides: false } }),
    discoverProfiles: async () => ({
      agents: [{ ...profile, name: "generic", source: "builtin" }],
      diagnostics: [],
    }),
  })(pi as never);
  const ctx = fakeContext({ hasUI: true }, pi);
  await pi.emit("session_start", {}, ctx);
  await manager.enqueue(
    [{ task: "request help", agent: "generic", writeAccess: false }],
    new Map([["generic", { ...profile, name: "generic", source: "builtin" }]]),
    { cwd: "/workspace" },
  );
  pi.sendBehavior = () => { throw new Error("PRIVATE_SYNC_SEND_FAILURE"); };

  runner.sessions[0]?.emit({
    type: "report",
    reportId: "help-failure",
    kind: "help_request",
    message: "PRIVATE_HELP_TEXT",
    timestamp: 1,
  });
  settle(runner, 0, completed("paused for help"));

  assert.equal(pi.sendAttempts, 1);
  assert.equal(pi.sentMessages.length, 1);
  assert.deepEqual(pi.notifications, [["Unable to deliver subagent help context.", "warning"]]);
  assert.doesNotMatch(JSON.stringify(pi.notifications), /PRIVATE_.*FAILURE|requested help/u);
  await pi.emit("session_shutdown", {}, ctx);
});

test("runtime contains a normal help notification throw without a duplicate warning", async () => {
  const pi = new FakePi();
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  createSimpleSubagentsExtension({
    createManager: () => manager,
    loadConfig: async () => ({ config: { confirmWrites: false, allowThinkingOverrides: false } }),
    discoverProfiles: async () => ({
      agents: [{ ...profile, name: "generic", source: "builtin" }],
      diagnostics: [],
    }),
  })(pi as never);
  const ctx = fakeContext({ hasUI: true }, pi);
  await pi.emit("session_start", {}, ctx);
  await manager.enqueue(
    [{ task: "request help", agent: "generic", writeAccess: false }],
    new Map([["generic", { ...profile, name: "generic", source: "builtin" }]]),
    { cwd: "/workspace" },
  );
  pi.notifyBehavior = (message) => {
    if (message.includes("requested help")) throw new Error("PRIVATE_NOTIFY_FAILURE");
  };

  runner.sessions[0]?.emit({
    type: "report",
    reportId: "help-notify-throw",
    kind: "help_request",
    message: "PRIVATE_HELP_TEXT",
    timestamp: 1,
  });
  settle(runner, 0, completed("paused for help"));

  assert.equal(pi.sendAttempts, 1);
  assert.deepEqual(pi.notifications, [["Subagent job-1 requested help.", "warning"]]);
  assert.doesNotMatch(JSON.stringify(pi.notifications), /PRIVATE_NOTIFY_FAILURE|Unable to deliver/u);
  await pi.emit("session_shutdown", {}, ctx);
});

test("runtime does not register or emit automatic completion messages", async () => {
  const pi = new FakePi();
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  createSimpleSubagentsExtension({
    createManager: () => manager,
    loadConfig: async () => ({ config: { confirmWrites: false, allowThinkingOverrides: false } }),
    discoverProfiles: async () => ({
      agents: [{ ...profile, name: "generic", source: "builtin" }],
      diagnostics: [],
    }),
  })(pi as never);
  await pi.emit("session_start", {}, fakeContext({ hasUI: false }, pi));

  await manager.enqueue(
    [{ task: "finish without a message", agent: "generic", writeAccess: false }],
    new Map([["generic", { ...profile, name: "generic", source: "builtin" }]]),
    { cwd: "/workspace" },
  );
  settle(runner, 0);
  await flush();
  await new Promise((resolve) => setTimeout(resolve, 150));

  assert.equal(pi.sendAttempts, 0);
  assert.equal(pi.messageRenderers.has(["simple", "subagents", "ready"].join("-")), false);
  await pi.emit("session_shutdown", {}, fakeContext({ hasUI: false }, pi));
});

test("runtime loads config only from Pi's agent directory, never the project config directory", async () => {
  const pi = new FakePi();
  const configPaths: string[] = [];
  const dependencies: ExtensionDependencies & { getAgentDir: () => string } = {
    createManager: () => new SubagentManager({ runner: new ControlledSessionRunner() }),
    getAgentDir: () => "/pi-agent",
    loadConfig: async (path) => {
      configPaths.push(path);
      return { config: { confirmWrites: false, allowThinkingOverrides: false } };
    },
    discoverProfiles: async () => ({ agents: [], diagnostics: [] }),
  };

  createSimpleSubagentsExtension(dependencies)(pi as never);
  await pi.emit("session_start", {}, fakeContext({ hasUI: false }, pi));

  assert.deepEqual(configPaths, ["/pi-agent/simple-subagents.json"]);
  assert.equal(configPaths.includes("/workspace/.pi/simple-subagents.json"), false);
});

test("runtime loads config and profiles, preserves parent launch defaults, and shuts down exactly once", async () => {
  const pi = new FakePi();
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  let shutdownCalls = 0;
  const shutdown = manager.shutdown.bind(manager);
  manager.shutdown = () => {
    shutdownCalls += 1;
    return shutdown();
  };
  const dependencies: ExtensionDependencies = {
    createManager: () => manager,
    getAgentDir: () => "/pi-agent",
    loadConfig: async (path) => {
      assert.equal(path, "/pi-agent/simple-subagents.json");
      return { config: { confirmWrites: true, allowThinkingOverrides: false }, warning: "config warning" };
    },
    discoverProfiles: async () => ({ agents: [{ ...profile, name: "writer" }], diagnostics: ["profile warning"] }),
  };
  createSimpleSubagentsExtension(dependencies)(pi as never);
  await pi.emit("session_start", {}, fakeContext({ hasUI: true }, pi));

  assert.deepEqual(pi.notifications, [["config warning", "warning"], ["profile warning", "warning"]]);
  const agents = pi.tools.get("subagent_agents");
  assert.ok(agents);
  const discovered = await agents.execute("call", {}, undefined, undefined, fakeContext({ hasUI: true }, pi));
  assert.match(text(discovered), /writer/);
  assert.doesNotMatch(JSON.stringify(discovered), /profile warning/);
  const start = pi.tools.get("subagent_start");
  assert.ok(start);
  const result = await start.execute("call", { tasks: [{ task: "write", agent: "writer", writeAccess: true }, { task: "also write", agent: "writer", writeAccess: true }] }, undefined, undefined, fakeContext({ hasUI: true }, pi));
  assert.equal(pi.confirmations.length, 1);
  assert.match(text(result), /Started 2 jobs/);
  assert.deepEqual(runner.openCalls.map((options) => ({
    cwd: options.cwd,
    profile: options.profile.name,
    launchOptions: options.launchOptions,
  })), [
    {
      cwd: "/workspace",
      profile: "writer",
      launchOptions: {
        modelArgument: "parent/model",
        thinkingArgument: "high",
        launchModel: "parent/model",
        launchThinkingLevel: "high",
        launchThinkingSource: "parent",
        diagnostics: [],
      },
    },
    {
      cwd: "/workspace",
      profile: "writer",
      launchOptions: {
        modelArgument: "parent/model",
        thinkingArgument: "high",
        launchModel: "parent/model",
        launchThinkingLevel: "high",
        launchThinkingSource: "parent",
        diagnostics: [],
      },
    },
  ]);

  await pi.emit("session_shutdown", { reason: "exit" }, fakeContext({ hasUI: true }, pi));
  await pi.emit("session_shutdown", {}, fakeContext({ hasUI: true }, pi));

  assert.equal(shutdownCalls, 1);
  assert.deepEqual(runner.sessions.map((session) => [session.abortCalls, session.closeCalls]), [[1, 1], [1, 1]]);
  assert.deepEqual(manager.list().map((session) => session.state), ["closed", "closed"]);
});

test("session_shutdown closes running, waiting, and idle children without confirmation and shares one shutdown", async () => {
  const pi = new FakePi();
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  let shutdownCalls = 0;
  const shutdown = manager.shutdown.bind(manager);
  manager.shutdown = () => {
    shutdownCalls += 1;
    return shutdown();
  };
  createSimpleSubagentsExtension({
    createManager: () => manager,
    loadConfig: async () => ({ config: { confirmWrites: false, allowThinkingOverrides: false } }),
    discoverProfiles: async () => ({ agents: [{ ...profile, name: "generic", source: "builtin" }], diagnostics: [] }),
  })(pi as never);
  const ctx = fakeContext({ hasUI: true }, pi);
  await pi.emit("session_start", {}, ctx);
  await manager.enqueue(
    [
      { task: "running", agent: "generic", writeAccess: false },
      { task: "idle", agent: "generic", writeAccess: false },
      { task: "waiting", agent: "generic", writeAccess: false },
    ],
    new Map([["generic", { ...profile, name: "generic", source: "builtin" }]]),
    { cwd: "/workspace" },
  );
  settle(runner, 1);
  runner.sessions[2]?.emit({ type: "report", reportId: "help", kind: "help_request", message: "need input", timestamp: 1 });
  settle(runner, 2);
  await flush();

  await Promise.all([
    pi.emit("session_shutdown", {}, ctx),
    pi.emit("session_shutdown", {}, ctx),
  ]);

  assert.equal(shutdownCalls, 1);
  assert.deepEqual(pi.confirmations, []);
  assert.deepEqual(runner.sessions.map((session) => [session.abortCalls, session.closeCalls]), [[1, 1], [0, 1], [0, 1]]);
  assert.deepEqual(manager.list().map((session) => session.state), ["closed", "closed", "closed"]);
});

test("session_shutdown remains pending after close rejection with listeners removed, then reloads after late exit", async () => {
  const pi = new FakePi();
  const runner = new ControlledSessionRunner({ closeRejects: new Error("PRIVATE_CLOSE_FAILURE") });
  const manager = new SubagentManager({ runner });
  const listeners: Array<(event: Parameters<Parameters<SubagentManager["subscribeEvents"]>[0]>[0]) => void> = [];
  let listenerCleanups = 0;
  const subscribeEvents = manager.subscribeEvents.bind(manager);
  manager.subscribeEvents = (listener) => {
    listeners.push(listener);
    const unsubscribe = subscribeEvents(listener);
    return () => {
      listenerCleanups += 1;
      unsubscribe();
    };
  };
  createSimpleSubagentsExtension({
    createManager: () => manager,
    loadConfig: async () => ({ config: { confirmWrites: false, allowThinkingOverrides: false } }),
    discoverProfiles: async () => ({ agents: [{ ...profile, name: "generic", source: "builtin" }], diagnostics: [] }),
  })(pi as never);
  const ctx = fakeContext({ hasUI: true }, pi);
  await pi.emit("session_start", {}, ctx);
  await manager.enqueue(
    [{ task: "close failure", agent: "generic", writeAccess: false }],
    new Map([["generic", { ...profile, name: "generic", source: "builtin" }]]),
    { cwd: "/workspace" },
  );

  let shutdownSettled = false;
  const stopping = pi.emit("session_shutdown", {}, ctx).then(() => { shutdownSettled = true; });
  await flush();
  listeners[0]?.({
    type: "report_added",
    report: { sessionId: "job-1", generation: 1, reportId: "captured", kind: "help_request", message: "must not deliver", timestamp: 1 },
  });

  assert.equal(shutdownSettled, false);
  assert.equal(listenerCleanups, 1);
  assert.equal((manager as unknown as { eventSubscribers: Set<unknown> }).eventSubscribers.size, 0);
  assert.equal(pi.confirmations.length, 0);
  assert.equal(pi.sendAttempts, 0);
  assert.deepEqual(pi.notifications, []);
  assert.equal(manager.get("job-1")?.state, "failed");
  assert.equal(manager.hasOpenChildren(), true);

  let startSettled = false;
  const restarting = pi.emit("session_start", {}, ctx).then(() => { startSettled = true; });
  await flush();
  assert.equal(startSettled, false);
  assert.equal(listeners.length, 1);

  runner.sessions[0]?.exit({ exitCode: 0, expected: true, stderr: "" });
  await Promise.all([stopping, restarting]);

  assert.equal(shutdownSettled, true);
  assert.equal(startSettled, true);
  assert.equal(manager.hasOpenChildren(), false);
  assert.equal(listeners.length, 2);
  await pi.emit("session_shutdown", {}, ctx);
  assert.equal(listenerCleanups, 2);
});

test("session_shutdown resets for a later session_start and closes its next child epoch", async () => {
  const pi = new FakePi();
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  let shutdownCalls = 0;
  let releaseFirstShutdown!: () => void;
  const firstShutdown = new Promise<void>((resolve) => { releaseFirstShutdown = resolve; });
  const shutdown = manager.shutdown.bind(manager);
  manager.shutdown = async () => {
    shutdownCalls += 1;
    if (shutdownCalls === 1) await firstShutdown;
    return shutdown();
  };
  let uiSubscriptions = 0;
  const subscribe = manager.subscribe.bind(manager);
  manager.subscribe = (listener) => {
    uiSubscriptions += 1;
    return subscribe(listener);
  };
  const listeners: Array<(event: Parameters<Parameters<SubagentManager["subscribeEvents"]>[0]>[0]) => void> = [];
  let listenerCleanups = 0;
  const subscribeEvents = manager.subscribeEvents.bind(manager);
  manager.subscribeEvents = (listener) => {
    listeners.push(listener);
    const unsubscribe = subscribeEvents(listener);
    return () => {
      listenerCleanups += 1;
      unsubscribe();
    };
  };
  createSimpleSubagentsExtension({
    createManager: () => manager,
    loadConfig: async () => ({ config: { confirmWrites: false, allowThinkingOverrides: false } }),
    discoverProfiles: async () => ({ agents: [{ ...profile, name: "generic", source: "builtin" }], diagnostics: [] }),
  })(pi as never);
  const firstContext = fakeContext({ hasUI: true, mode: "tui" }, pi);
  await pi.emit("session_start", {}, firstContext);
  const start = pi.tools.get("subagent_start");
  assert.ok(start);
  await start.execute("first", { tasks: [{ task: "first child" }] }, undefined, undefined, firstContext);
  const firstShutdownComplete = pi.emit("session_shutdown", {}, firstContext);
  await flush();

  const secondContext = fakeContext({ hasUI: true, mode: "tui" }, pi);
  let secondStartComplete = false;
  const secondStart = pi.emit("session_start", {}, secondContext).then(() => { secondStartComplete = true; });
  await flush();
  assert.equal(secondStartComplete, false);
  releaseFirstShutdown();
  await Promise.all([firstShutdownComplete, secondStart]);
  listeners[0]?.({
    type: "report_added",
    report: { sessionId: "job-1", generation: 1, reportId: "old", kind: "help_request", message: "must not deliver", timestamp: 1 },
  });
  await start.execute("second", { tasks: [{ task: "second child" }] }, undefined, undefined, secondContext);
  await pi.emit("session_shutdown", {}, secondContext);

  assert.equal(shutdownCalls, 2);
  assert.equal(uiSubscriptions, 2);
  assert.equal(listeners.length, 2);
  assert.equal(listenerCleanups, 2);
  assert.equal(pi.sendAttempts, 0);
  assert.deepEqual(pi.confirmations, []);
  assert.deepEqual(runner.sessions.map((session) => session.closeCalls), [1, 1]);
  assert.deepEqual(manager.list().map((session) => session.state), ["closed", "closed"]);
});

test("runtime reports writable jobs declined when UI confirmation rejects", async () => {
  const pi = new FakePi();
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  createSimpleSubagentsExtension({
    createManager: () => manager,
    loadConfig: async () => ({ config: { confirmWrites: true, allowThinkingOverrides: false } }),
    discoverProfiles: async () => ({ agents: [{ ...profile, name: "writer" }], diagnostics: [] }),
  })(pi as never);
  await pi.emit("session_start", {}, fakeContext({ hasUI: true, confirmResult: false }, pi));

  const start = pi.tools.get("subagent_start");
  assert.ok(start);
  const declined = await start.execute("call", { tasks: [{ task: "write", agent: "writer", writeAccess: true }] }, undefined, undefined, fakeContext({ hasUI: true, confirmResult: false }, pi));

  assert.equal(declined.content[0]?.text, "Writable jobs were declined.");
  assert.deepEqual(declined.details.diagnostics, ["Writable jobs were declined."]);
  assert.equal(pi.confirmations.length, 1);
  assert.deepEqual(manager.list(), []);
  assert.equal(runner.openCalls.length, 0);
});

test("runtime starts writable jobs without confirmation when configuration disables it", async () => {
  const pi = new FakePi();
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner });
  createSimpleSubagentsExtension({
    createManager: () => manager,
    loadConfig: async () => ({ config: { confirmWrites: false, allowThinkingOverrides: false } }),
    discoverProfiles: async () => ({ agents: [{ ...profile, name: "writer" }], diagnostics: [] }),
  })(pi as never);
  await pi.emit("session_start", {}, fakeContext({ hasUI: false }, pi));

  const start = pi.tools.get("subagent_start");
  assert.ok(start);
  const result = await start.execute("call", { tasks: [{ task: "write", agent: "writer", writeAccess: true }] }, undefined, undefined, fakeContext({ hasUI: false }, pi));

  assert.match(text(result), /Started 1 job/);
  assert.deepEqual(pi.confirmations, []);
  await pi.emit("session_shutdown", {}, fakeContext({ hasUI: false }, pi));
  assert.equal(runner.sessions[0]?.closeCalls, 1);
});

test("runtime reports writable confirmation requiring interactive UI when confirmation cannot be shown", async () => {
  const pi = new FakePi();
  const manager = new SubagentManager({ runner: new ControlledSessionRunner() });
  createSimpleSubagentsExtension({
    createManager: () => manager,
    loadConfig: async () => ({ config: { confirmWrites: true, allowThinkingOverrides: false } }),
    discoverProfiles: async () => ({ agents: [{ ...profile, name: "writer" }], diagnostics: [] }),
  })(pi as never);
  await pi.emit("session_start", {}, fakeContext({ hasUI: false }, pi));

  const start = pi.tools.get("subagent_start");
  assert.ok(start);
  const result = await start.execute("call", { tasks: [{ task: "write", agent: "writer", writeAccess: true }] }, undefined, undefined, fakeContext({ hasUI: false }, pi));

  assert.equal(result.content[0]?.text, "Writable confirmation requires interactive UI.");
  assert.deepEqual(result.details.diagnostics, ["Writable confirmation requires interactive UI."]);
  assert.deepEqual(manager.list(), []);
  assert.ok(pi.tools.get("subagent_start")?.renderCall);
  assert.ok(pi.tools.get("subagent_start")?.renderResult);
});

class FakePi {
  readonly tools = new Map<string, any>();
  readonly handlers = new Map<string, Array<(event: unknown, ctx: any) => unknown>>();
  sendAttempts = 0;
  readonly sentMessages: Array<{ message: any; options: any }> = [];
  sendBehavior?: (message: any, options: any) => void;
  notifyBehavior?: (message: string, level: string) => void;
  sendMessage(message: any, options: any): void {
    this.sendAttempts += 1;
    this.sentMessages.push({ message, options });
    this.sendBehavior?.(message, options);
  }
  readonly notifications: Array<[string, string]> = [];
  readonly confirmations: Array<[string, string]> = [];
  readonly messageRenderers = new Map<string, unknown>();
  readonly commands = new Map<string, unknown>();
  readonly widgetRegistrations: Array<[string, unknown]> = [];

  registerTool(tool: any): void { this.tools.set(tool.name, tool); }
  registerCommand(name: string, command: unknown): void { this.commands.set(name, command); }
  on(event: string, handler: (event: unknown, ctx: any) => unknown): void {
    const handlers = this.handlers.get(event) ?? [];
    handlers.push(handler);
    this.handlers.set(event, handlers);
  }
  async emit(event: string, payload: unknown, ctx: unknown): Promise<unknown[]> {
    const results: unknown[] = [];
    for (const handler of this.handlers.get(event) ?? []) results.push(await handler(payload, ctx));
    return results;
  }
  registerMessageRenderer(type: string, renderer: unknown): void { this.messageRenderers.set(type, renderer); }
}

const fakeContext = ({ hasUI, confirmResult = true, mode }: { hasUI: boolean; confirmResult?: boolean; mode?: "tui" }, pi: FakePi) => ({
  mode,
  cwd: "/workspace",
  hasUI,
  model: { provider: "parent", id: "model" },
  thinkingLevel: "high",
  ui: {
    notify: (message: string, level: string): void => {
      pi.notifications.push([message, level]);
      pi.notifyBehavior?.(message, level);
    },
    confirm: async (title: string, message: string) => {
      pi.confirmations.push([title, message]);
      return confirmResult;
    },
    setWidget: (name: string, widget: unknown) => { pi.widgetRegistrations.push([name, widget]); },
  },
});


test("redirect transport errors cannot spoof manager validation", async () => {
  const { services, runner } = createServices();
  await startJobs({ tasks: [{ task: "one" }] }, services, {} as never);
  runner.sessions[0]!.steer = async () => { throw new Error("Unknown subagent session: job-1"); };
  const result = await sendJob({ id: "job-1", message: "PRIVATE_PAYLOAD", delivery: "redirect" }, services);
  assert.equal(text(result), "Unable to send message. Check the job status and try again.");
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_PAYLOAD|Unknown job/u);
});

test("fatal redirect channel failure has a fixed safe diagnostic", async () => {
  const { services, runner } = createServices();
  await startJobs({ tasks: [{ task: "one" }] }, services, {} as never);
  runner.sessions[0]!.steer = async () => { throw Object.assign(new SessionChannelFailureError("stdin_failure"), { cause: "PRIVATE_CAUSE" }); };
  const result = await sendJob({ id: "job-1", message: "PRIVATE_PAYLOAD", delivery: "redirect" }, services);
  assert.equal(text(result), "Unable to send message. Check the job status and try again.");
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_CAUSE|PRIVATE_PAYLOAD/u);
});

test("cancel batch validates each job when its turn comes", async () => {
  const { services } = createServices();
  const activeIds = (services.manager as unknown as { activeIds: Set<string> }).activeIds;
  for (const id of ["occupied-1", "occupied-2", "occupied-3"]) activeIds.add(id);
  await startJobs({ tasks: [{ task: "one" }, { task: "two" }, { task: "three" }] }, services, {} as never);
  assert.equal(services.manager.get("job-2")?.generation.state, "queued");
  let entered = false;
  const unsubscribe = services.manager.subscribe((sessions) => {
    if (!entered && sessions.find((s) => s.id === "job-1")?.generation.state === "cancelling") {
      entered = true;
      void services.manager.close("job-2");
    }
  });
  const result = await controlJobs({ action: "cancel", ids: ["job-1", "job-2", "job-3"] }, services);
  unsubscribe();
  assert.deepEqual(result.details.jobs.map((job) => job.id), ["job-1", "job-3"]);
  assert.deepEqual(result.details.diagnostics, ["Unable to cancel job: job-2. Check the job status and try again."]);
});

test("control does not preflight reads and continues after an unknown ID", async () => {
  const { services } = createServices();
  await startJobs({ tasks: [{ task: "one" }, { task: "two" }] }, services, {} as never);
  services.manager.get = () => { throw new Error("unexpected preflight"); };
  const result = await controlJobs({ action: "cancel", ids: ["job-1", "missing", "job-2"] }, services);
  assert.deepEqual(result.details.jobs.map((job) => job.id), ["job-1", "job-2"]);
  assert.deepEqual(result.details.diagnostics, ["Unknown job: missing"]);
});
