import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import test from "node:test";
import { boundedPreview, formatSingleJobStatus, projectJobStatus, sanitizeTerminalText, selectStatusList } from "../src/job-status.js";
import type { SubagentSessionSnapshot } from "../src/subagent-manager.js";
import type { SubagentGeneration, SubagentReport } from "../src/types.js";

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

const session = (
  overrides: Omit<Partial<SubagentSessionSnapshot>, "generation"> & { generation?: Partial<SubagentGeneration> } = {},
): SubagentSessionSnapshot => {
  const { generation: generationOverrides, ...sessionOverrides } = overrides;
  const value: SubagentSessionSnapshot = {
    id: "session-1",
    request: { task: "Summarize private project instructions", agent: "reviewer", writeAccess: false },
    profile: { name: "reviewer" },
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
    ...sessionOverrides,
    generation: { ...value.generation, ...generationOverrides },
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

test("projects a collected result preview only after collection and bounds it again", () => {
  const rawPreview = `first line\nvisible\u0000\u001b[2J\u001b]0;hidden\u0007\u009b31m\u009dprivate\u009c${"😀".repeat(400)}PRIVATE_TAIL`;
  const collected = session({
    generation: { state: "completed", resultState: "collected", resultPreview: rawPreview },
  });
  const ready = session({
    generation: { state: "completed", resultState: "ready", resultPreview: rawPreview },
  });
  const collectedStatus = projectJobStatus(collected, 6_000);
  const readyStatus = projectJobStatus(ready, 6_000);

  assert.match(collectedStatus.resultPreview ?? "", /first line visible/u);
  assert.ok(Buffer.byteLength(collectedStatus.resultPreview ?? "", "utf8") <= 512);
  assert.doesNotMatch(collectedStatus.resultPreview ?? "", /[\u0000-\u001f\u007f-\u009f]|PRIVATE_TAIL/u);
  assert.equal(readyStatus.resultPreview, undefined);
  assert.match(formatSingleJobStatus(collectedStatus, 6_000), /Result preview: first line visible/u);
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

test("filters report activity to the current generation while retaining all unread reports", () => {
  const status = projectJobStatus(session({
    reports: [
      { sessionId: "session-1", generation: 1, reportId: "old-progress", kind: "progress", message: "PRIVATE_OLD_REPORT", timestamp: 2_100 },
      { sessionId: "session-1", generation: 2, reportId: "current-progress", kind: "progress", message: "PRIVATE_CURRENT_REPORT", timestamp: 2_200 },
    ],
    omittedReports: 3,
    pendingHelpQuestion: "Current help remains pending",
    generation: {
      number: 2,
      activity: [{ type: "model", text: "Current generation activity", timestamp: 2_300 }],
    },
  }), 6_000);

  assert.equal(status.unreadReportCount, 2);
  assert.equal(status.omittedReports, 3);
  assert.equal(status.pendingHelpQuestion, "Current help remains pending");
  assert.deepEqual(status.recentActivity, [
    { timestamp: 2_200, kind: "progress", summary: "Progress reported" },
    { timestamp: 2_300, kind: "model", summary: "Current generation activity" },
  ]);
  assert.doesNotMatch(JSON.stringify(status), /PRIVATE_(?:OLD|CURRENT)_REPORT/u);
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

test("projects queued, running, and final persistent generation durations", () => {
  const queued = projectJobStatus(session({ generation: { state: "queued", startedAt: undefined } }), 6_000);
  const running = projectJobStatus(session(), 6_000);
  const completed = projectJobStatus(session({ generation: { state: "completed", resultState: "ready", finishedAt: 7_000 } }), 10_000);

  assert.equal(queued.queueDurationMs, 4_400);
  assert.equal(queued.runDurationMs, undefined);
  assert.equal(running.queueDurationMs, 400);
  assert.equal(running.runDurationMs, 4_000);
  assert.equal(completed.queueDurationMs, 400);
  assert.equal(completed.runDurationMs, 5_000);
});

test("projects a terminal generation that never started as queue duration only", () => {
  const cancelled = projectJobStatus(session({
    generation: { state: "cancelled", resultState: "ready", startedAt: undefined, finishedAt: 7_000 },
  }), 10_000);

  assert.equal(cancelled.queueDurationMs, 5_400);
  assert.equal(cancelled.runDurationMs, undefined);
});

test("selects bounded grouped persistent status", () => {
  const selected = selectStatusList(Array.from({ length: 25 }, (_, index) => session({
    id: `session-${index + 1}`,
    generation: index % 3 === 0
      ? { state: "running", resultState: "none" }
      : index % 3 === 1
        ? { state: "completed", resultState: "ready", finishedAt: 7_000 }
        : { state: "completed", resultState: "collected", finishedAt: 7_000 },
  })), 10_000);

  assert.equal(selected.statuses.length, 20);
  assert.equal(selected.omitted, 5);
  assert.deepEqual(selected.statuses.slice(0, 2).map((item) => item.state), ["running", "running"]);
});

test("presents every persistent launch thinking source", () => {
  const profile = projectJobStatus(session(), 8_000);
  const override = projectJobStatus(session({ launchThinkingLevel: "high", launchThinkingSource: "job" }), 8_000);
  const parent = projectJobStatus(session({ launchThinkingLevel: "low", launchThinkingSource: "parent" }), 8_000);
  const defaults = projectJobStatus(session({ launchThinkingLevel: undefined, launchThinkingSource: "model_or_pi_default" }), 8_000);

  assert.equal(profile.launchThinking, "medium (profile)");
  assert.match(formatSingleJobStatus(profile, 8_000), /Launch thinking: medium \(profile\)/);
  assert.equal(override.launchThinking, "high (job override)");
  assert.equal(parent.launchThinking, "low (parent session)");
  assert.equal(defaults.launchThinking, "model or Pi default");
});

test("formatters expose persistent facts but exclude captured and private fields", () => {
  const text = formatSingleJobStatus(projectJobStatus(session({
    state: "failed",
    errorMessage: "secret error",
    generation: {
      state: "failed",
      resultState: "ready",
      finishedAt: 7_000,
      activity: [{ type: "diagnostic", text: "bounded diagnostic", timestamp: 6_000 }],
    },
  }), 8_000), 8_000);

  assert.match(text, /session-1.*failed/);
  assert.match(text, /Result ready/);
  assert.match(text, /bounded diagnostic/);
  assert.doesNotMatch(text, /Summarize private project instructions|private system instructions|secret error/);
  assert.ok(Buffer.byteLength(text, "utf8") < 50 * 1024);
});
