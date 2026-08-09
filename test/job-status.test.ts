import assert from "node:assert/strict";
import test from "node:test";
import { Buffer } from "node:buffer";
import { boundedPreview, formatSingleJobStatus, projectJobStatus, sanitizeTerminalText, selectStatusList } from "../src/job-status.js";
import type { SubagentSessionSnapshot } from "../src/subagent-manager.js";
import type { Job, JobState, SessionState, SubagentGeneration, SubagentReport } from "../src/types.js";

test("removes unsafe terminal controls while optionally retaining SGR", () => {
  const hostile = "ok\rreplace\t😀 e\u0301 漢\u001B]0;owned\u0007\u001B[2J\u001B[H\u001B[K\u001B[31mred\u001B[0m";
  const plain = sanitizeTerminalText(hostile);
  const styled = sanitizeTerminalText(hostile, true);
  assert.doesNotMatch(plain, /\r|\t|\u001B|\u0007/);
  assert.doesNotMatch(styled, /\u001B\](?:.|\n)*|\u001B\[(?:2J|H|K)/);
  assert.match(styled, /\u001B\[31mred\u001B\[0m/);
});

test("bounds previews on grapheme and UTF-8 boundaries", () => {
  const value = boundedPreview("😀".repeat(400), 511, 400);
  assert.equal(Buffer.from(value, "utf8").toString("utf8"), value);
  assert.ok(Buffer.byteLength(value, "utf8") <= 511);
  assert.equal(boundedPreview("a\tb\r\nc", 100, 100), "a b c");
});

const job = (state: JobState, overrides: Partial<Job> = {}): Job => ({
  id: "job-1",
  request: { task: "Review the final branch", agent: "reviewer", writeAccess: false },
  profile: { name: "reviewer", description: "Reviews changes", systemPrompt: "private prompt", source: "user" },
  state,
  createdAt: 1_000,
  startedAt: state === "queued" ? undefined : 2_000,
  finishedAt: state === "completed" || state === "failed" || state === "cancelled" || state === "collected" || state === "discarded" ? 7_000 : undefined,
  progress: [],
  output: "secret complete answer",
  stderr: "secret stderr",
  errorMessage: "secret error",
  malformedEventCount: 1,
  usage: { input: 1_000, output: 500, cacheRead: 20, cacheWrite: 10, cost: 0.25, turns: 3 },
  ...overrides,
});

const session = (overrides: {
  state?: SessionState;
  generation?: Partial<SubagentGeneration>;
  reports?: SubagentReport[];
  pendingHelpQuestion?: string;
  errorMessage?: string;
  queuedFollowUp?: boolean;
  blockedByResult?: boolean;
  cancellable?: boolean;
  omittedReports?: number;
} = {}): SubagentSessionSnapshot => {
  const value: SubagentSessionSnapshot = {
    id: "session-1",
    request: { task: "Summarize private project instructions", agent: "reviewer", writeAccess: false },
    profile: { name: "reviewer", description: "Reviews changes", systemPrompt: "private system instructions", source: "user" },
    state: "open",
    createdAt: 1_000,
    openedAt: 1_500,
    reports: [],
    reportBytes: 0,
    omittedReports: 0,
    queuedFollowUp: false,
    blockedByResult: false,
    cancellable: false,
    generation: {
      number: 2,
      state: "running",
      resultState: "none",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
      activity: [],
      createdAt: 1_600,
      startedAt: 2_000,
    },
    launchModel: "openai/gpt-test",
    launchThinkingLevel: "medium",
    launchThinkingSource: "profile",
  };
  return {
    ...value,
    ...overrides,
    generation: { ...value.generation, ...overrides.generation },
  };
};

test("projects bounded current session and generation status without private records", () => {
  const reports: SubagentReport[] = [
    { sessionId: "session-1", generation: 2, reportId: "r1", kind: "progress", message: "private report one", timestamp: 2_100 },
    { sessionId: "session-1", generation: 2, reportId: "r2", kind: "progress", message: "private report two", timestamp: 2_200 },
    { sessionId: "session-1", generation: 2, reportId: "r3", kind: "help_request", message: "private report three", timestamp: 2_300 },
    { sessionId: "session-1", generation: 2, reportId: "r4", kind: "progress", message: "private report four", timestamp: 2_400 },
  ];
  const pendingHelpQuestion = `\u001B[2JWhich API should I use? ${"x".repeat(1_000)}`;
  const status = projectJobStatus(session({ reports, pendingHelpQuestion }), 6_000);

  assert.equal(status.state, "running");
  assert.equal(status.sessionState, "open");
  assert.equal(status.generationNumber, 2);
  assert.equal(status.workState, "running");
  assert.equal(status.queued, false);
  assert.equal(status.resultReady, false);
  assert.equal(status.unreadReportCount, 4);
  assert.equal(status.launchModel, "openai/gpt-test");
  assert.equal(status.launchThinking, "medium (profile)");
  assert.equal(status.queueDurationMs, 400);
  assert.equal(status.runDurationMs, 4_000);
  assert.equal(status.recentActivity.length, 3);
  assert.deepEqual(status.recentActivity.map((item) => item.timestamp), [2_200, 2_300, 2_400]);
  assert.deepEqual(status.recentActivity.map((item) => item.summary), ["Progress reported", "Help requested", "Progress reported"]);
  assert.ok(Buffer.byteLength(status.pendingHelpQuestion ?? "", "utf8") <= 512);
  assert.doesNotMatch(status.pendingHelpQuestion ?? "", /\u001B/);

  const projected = JSON.stringify(status);
  const formatted = formatSingleJobStatus(status, 6_000);
  assert.doesNotMatch(projected, /Summarize private project instructions|private system instructions|private report (one|two|three|four)/);
  assert.doesNotMatch(formatted, /Summarize private project instructions|private system instructions|private report (one|two|three|four)/);
});

test("merges safe generation activity with report summaries chronologically and caps three", () => {
  const status = projectJobStatus(session({
    reports: [
      { sessionId: "session-1", generation: 2, reportId: "r1", kind: "progress", message: "PRIVATE_REPORT_ONE", timestamp: 2_200 },
      { sessionId: "session-1", generation: 2, reportId: "r2", kind: "help_request", message: "PRIVATE_REPORT_TWO", timestamp: 2_400 },
    ],
    generation: {
      activity: [
        { type: "tool", text: "Started read", timestamp: 2_100 },
        { type: "model", text: "Model reasoning", timestamp: 2_300 },
      ],
    },
  }), 6_000);

  assert.deepEqual(status.recentActivity, [
    { timestamp: 2_200, kind: "progress", summary: "Progress reported" },
    { timestamp: 2_300, kind: "model", summary: "Model reasoning" },
    { timestamp: 2_400, kind: "help", summary: "Help requested" },
  ]);
  assert.doesNotMatch(JSON.stringify(status), /PRIVATE_REPORT/u);
});

test("projects safe session telemetry, queue barriers, and report omissions without report text", () => {
  const status = projectJobStatus(session({
    queuedFollowUp: true,
    blockedByResult: true,
    omittedReports: 2,
    reports: [{
      sessionId: "session-1",
      generation: 2,
      reportId: "private-report",
      kind: "progress",
      message: "private omitted report text",
      timestamp: 2_100,
    }],
    generation: {
      usage: { input: 101, output: 202, cacheRead: 303, cacheWrite: 404, cost: 5.5, turns: 6 },
      reportedModel: "openai/reported-model",
    },
  }), 6_000);

  assert.deepEqual(status.usage, { input: 101, output: 202, cacheRead: 303, cacheWrite: 404, cost: 5.5, turns: 6 });
  assert.equal(status.reportedModel, "openai/reported-model");
  assert.equal(status.queuedFollowUp, true);
  assert.equal(status.blockedByResult, true);
  assert.equal(status.omittedReports, 2);

  const formatted = formatSingleJobStatus(status, 6_000);
  assert.match(formatted, /Queued follow-up: yes/);
  assert.match(formatted, /Blocked by result: yes/);
  assert.match(formatted, /Reports omitted: 2/);
  assert.doesNotMatch(formatted, /private omitted report text/);
});

test("projects opening, failed, closed, queued, and result-ready session states", () => {
  const opening = projectJobStatus(session({ state: "opening", generation: { state: "queued", startedAt: undefined } }), 6_000);
  const withoutGeneration = projectJobStatus({ ...session({ state: "opening" }), generation: undefined } as unknown as SubagentSessionSnapshot, 6_000);
  const ready = projectJobStatus(session({ generation: { state: "completed", resultState: "ready", finishedAt: 5_000 } }), 6_000);
  const failed = projectJobStatus(session({ state: "failed", errorMessage: "private raw failure" }), 6_000);
  const closed = projectJobStatus(session({ state: "closed", generation: { state: "cancelled", finishedAt: 5_000 } }), 6_000);

  assert.equal(opening.queued, true);
  assert.equal(opening.runDurationMs, undefined);
  assert.equal(withoutGeneration.sessionState, "opening");
  assert.equal(withoutGeneration.generationNumber, undefined);
  assert.equal(withoutGeneration.queueDurationMs, undefined);
  assert.equal(ready.resultReady, true);
  assert.equal(ready.runDurationMs, 3_000);
  assert.equal(failed.hasError, true);
  assert.equal(closed.sessionState, "closed");
  assert.doesNotMatch(JSON.stringify(failed), /private raw failure/);
});

test("projects queue, running, and final durations with one injected clock", () => {
  const queued = projectJobStatus(job("queued"), 6_000);
  const running = projectJobStatus(job("running"), 6_000);
  const completed = projectJobStatus(job("completed"), 10_000);
  assert.equal(queued.queueDurationMs, 5_000);
  assert.equal(queued.runDurationMs, undefined);
  assert.equal(running.queueDurationMs, 1_000);
  assert.equal(running.runDurationMs, 4_000);
  assert.equal(completed.queueDurationMs, 1_000);
  assert.equal(completed.runDurationMs, 5_000);
  assert.deepEqual(completed.usage, { input: 1_000, output: 500, cacheRead: 20, cacheWrite: 10, cost: 0.25, turns: 3 });
});

test("projects a terminal queued job duration from creation to finish", () => {
  const cancelled = projectJobStatus(job("cancelled", { startedAt: undefined, finishedAt: 7_000 }), 10_000);

  assert.equal(cancelled.queueDurationMs, 6_000);
  assert.equal(cancelled.runDurationMs, undefined);
});

test("selects three chronological activity previews and caps grouped status", () => {
  const status = projectJobStatus(job("running", { progress: [
    { type: "tool", text: "Completed read", timestamp: 2_200 },
    { type: "diagnostic", text: "Checking diagnostics", timestamp: 2_300 },
    { type: "model", text: "Model reasoning", timestamp: 2_400 },
  ] }), 2_500);
  assert.deepEqual(status.recentActivity.map((item) => item.timestamp), [2_200, 2_300, 2_400]);
  assert.deepEqual(status.recentActivity.map((item) => item.kind), ["tool", "diagnostic", "model"]);
  assert.equal(status.recentActivity.at(-1)?.summary, "Model reasoning");
  for (const item of status.recentActivity) assert.ok(Buffer.byteLength(item.summary, "utf8") <= 512);
  const selected = selectStatusList(Array.from({ length: 25 }, (_, index) => job(index % 3 === 0 ? "running" : index % 3 === 1 ? "completed" : "collected", { id: `job-${index + 1}` })), 10_000);
  assert.equal(selected.statuses.length, 20);
  assert.equal(selected.omitted, 5);
  assert.deepEqual(selected.statuses.slice(0, 2).map((item) => item.state), ["running", "running"]);
});

test("presents profile thinking in projected and single-job status", () => {
  const status = projectJobStatus(job("running", {
    launchThinkingLevel: "medium",
    launchThinkingSource: "profile",
  }), 8_000);

  assert.equal(status.launchThinking, "medium (profile)");
  assert.match(formatSingleJobStatus(status, 8_000), /Launch thinking: medium \(profile\)/);
});

test("preserves job, parent, and default thinking source labels in status", () => {
  assert.equal(projectJobStatus(job("running", {
    launchThinkingLevel: "high",
    launchThinkingSource: "job",
  }), 8_000).launchThinking, "high (job override)");
  assert.equal(projectJobStatus(job("running", {
    launchThinkingLevel: "low",
    launchThinkingSource: "parent",
  }), 8_000).launchThinking, "low (parent session)");
  assert.equal(projectJobStatus(job("running", {
    launchThinkingSource: "model_or_pi_default",
  }), 8_000).launchThinking, "model or Pi default");
});

test("formatters expose facts but exclude all captured and private fields", () => {
  const text = formatSingleJobStatus(projectJobStatus(job("failed"), 8_000), 8_000);
  assert.match(text, /job-1.*failed/);
  assert.match(text, /Result ready/);
  assert.doesNotMatch(text, /secret complete answer|secret stderr|secret error|secret malformed sample|private prompt/);
  assert.ok(Buffer.byteLength(text, "utf8") < 50 * 1024);
});
