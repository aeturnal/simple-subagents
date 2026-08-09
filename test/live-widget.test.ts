import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { formatLiveWidgetLines, LiveSubagentsWidget } from "../src/live-widget.js";
import type { SubagentGenerationSnapshot, SubagentSessionSnapshot } from "../src/subagent-manager.js";
import type { SessionState, WorkState } from "../src/types.js";

const colorCodes: Record<string, number> = { accent: 35, dim: 2, error: 31, muted: 90, success: 32 };
const theme = {
  fg: (color: string, text: string) => `\u001B[${colorCodes[color] ?? 37}m${text}\u001B[0m`,
  bold: (text: string) => `\u001B[1m${text}\u001B[0m`,
} as never;

const plain = (text: string): string => text.replace(/\u001B\[[0-9;]*m/gu, "");

const terminalStates = new Set<WorkState>(["completed", "failed", "cancelled"]);

const generation = (
  state: WorkState,
  overrides: Partial<SubagentGenerationSnapshot> = {},
): SubagentGenerationSnapshot => ({
  number: 1,
  state,
  resultState: terminalStates.has(state) ? "ready" : "none",
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
  activity: [],
  createdAt: 1_000,
  startedAt: state === "running" || state === "cancelling" || terminalStates.has(state) ? 2_000 : undefined,
  finishedAt: terminalStates.has(state) ? 8_000 : undefined,
  ...overrides,
});

const session = (
  id: string,
  state: SessionState,
  workState: WorkState,
  overrides: Omit<Partial<SubagentSessionSnapshot>, "generation"> & { generation?: Partial<SubagentGenerationSnapshot> } = {},
): SubagentSessionSnapshot => {
  const { generation: generationOverrides, ...sessionOverrides } = overrides;
  return {
    id,
    request: { task: `Private prompt for ${id}`, agent: "reviewer", writeAccess: false },
    profile: { name: "reviewer", description: "Reviews", systemPrompt: "Private profile prompt.", source: "user" },
    state,
    createdAt: 1_000,
    reports: [],
    reportBytes: 0,
    omittedReports: 0,
    generation: generation(workState, generationOverrides),
    queuedFollowUp: false,
    blockedByResult: false,
    cancellable: false,
    ...sessionOverrides,
  };
};

const render = (sessions: readonly SubagentSessionSnapshot[], now = 10_000, frame = 0, width = 120): string[] =>
  formatLiveWidgetLines(sessions, { now, frame, width, theme });

const rows = (sessions: readonly SubagentSessionSnapshot[], now = 10_000): string[] =>
  render(sessions, now).map(plain).filter((line) => line.includes("job-"));

test("renders persistent sessions in stable actionable order without private text", () => {
  const sessions = [
    session("job-idle", "open", "completed", { generation: { finishedAt: 4_999 } }),
    session("job-terminal", "open", "completed"),
    session("job-wait", "open", "waiting_for_parent", {
      pendingHelpQuestion: "Private question that must not appear",
      reports: [{ sessionId: "job-wait", generation: 1, reportId: "help-1", kind: "help_request", message: "Private report text", timestamp: 9_000 }],
    }),
    session("job-follow-up", "open", "completed", { queuedFollowUp: true, blockedByResult: true }),
    session("job-queued", "open", "queued"),
    session("job-cancelling", "open", "cancelling", { generation: { number: 3 } }),
    session("job-running", "open", "running", { generation: { number: 2 } }),
    session("job-opening", "opening", "queued"),
    session("job-closed", "closed", "running"),
  ];
  const text = render(sessions).map(plain);

  assert.equal(text[0], "● Subagents");
  assert.deepEqual(rows(sessions).map((line) => line.match(/job-[a-z-]+/u)?.[0]), [
    "job-opening",
    "job-running",
    "job-cancelling",
    "job-follow-up",
    "job-queued",
    "job-wait",
    "job-terminal",
  ]);
  assert.match(text.join("\n"), /job-opening.*opening/u);
  assert.match(text.join("\n"), /reviewer.*job-running.*gen 2.*running/u);
  assert.match(text.join("\n"), /job-cancelling.*gen 3.*cancelling/u);
  assert.match(text.join("\n"), /job-queued.*queued/u);
  assert.match(text.join("\n"), /job-follow-up.*follow-up queued/u);
  assert.match(text.join("\n"), /job-wait.*waiting for parent/u);
  assert.match(text.join("\n"), /job-terminal.*completed/u);
  assert.match(text.join("\n"), /1 idle subagent session remains open/u);
  assert.doesNotMatch(text.join("\n"), /Private (prompt|question|report|profile)/u);
  assert.doesNotMatch(text.join("\n"), /job-closed/u);
});

test("keeps terminal generations visible for exactly five seconds before collapsing their open sessions", () => {
  const completed = session("job-done", "open", "completed");

  assert.match(render([completed], 12_999).map(plain).join("\n"), /job-done.*completed/u);
  const expired = render([completed], 13_000).map(plain).join("\n");
  assert.doesNotMatch(expired, /job-done/u);
  assert.match(expired, /^○ Subagents\n1 idle subagent session remains open$/u);
});

test("renders one plural idle-open summary and hides closed sessions", () => {
  const text = render([
    session("job-idle-first", "open", "completed", { generation: { finishedAt: 4_999 } }),
    session("job-idle-second", "open", "failed", { generation: { finishedAt: 4_999 } }),
    session("job-closed", "closed", "completed"),
  ]).map(plain);

  assert.deepEqual(text, ["○ Subagents", "2 idle subagent sessions remain open"]);
});

test("preserves manager order across mixed terminal row kinds", () => {
  const sessions = [
    session("job-completed-first", "open", "completed"),
    session("job-failed-second", "open", "failed"),
    session("job-cancelled-third", "open", "cancelled"),
    session("job-failed-fourth", "open", "failed"),
  ];

  assert.deepEqual(rows(sessions).map((line) => line.match(/job-[a-z-]+/u)?.[0]), [
    "job-completed-first",
    "job-failed-second",
    "job-cancelled-third",
    "job-failed-fourth",
  ]);
});

test("uses an actionable heading only for visible actionable row kinds", () => {
  const actionable = [
    session("job-queued", "open", "queued"),
    session("job-follow-up", "open", "completed", { queuedFollowUp: true }),
    session("job-waiting", "open", "waiting_for_parent"),
    session("job-running", "open", "running"),
  ];

  for (const item of actionable) assert.equal(plain(render([item])[0] ?? ""), "● Subagents");
  assert.equal(plain(render([session("job-terminal", "open", "completed")])[0] ?? ""), "○ Subagents");
  assert.equal(plain(render([session("job-idle", "open", "completed", { generation: { finishedAt: 4_999 } })])[0] ?? ""), "○ Subagents");
});

test("appends the latest projected activity to actionable rows at normal width", () => {
  const active = session("job-active", "open", "running", {
    generation: {
      activity: [
        { type: "model", text: "Older model activity", timestamp: 8_000 },
        {
          type: "tool",
          text: "Started read \r\u0007\u001B]8;;https://example.test\u0007safe-tool\u001B[2J",
          timestamp: 9_000,
        },
      ],
    },
  });
  const queued = session("job-queued", "open", "queued", {
    reports: [{ sessionId: "job-queued", generation: 1, reportId: "progress-1", kind: "progress", message: "PRIVATE_PROGRESS_BODY", timestamp: 9_000 }],
  });
  const waiting = session("job-waiting", "open", "waiting_for_parent", {
    reports: [{ sessionId: "job-waiting", generation: 1, reportId: "help-1", kind: "help_request", message: "PRIVATE_HELP_BODY", timestamp: 9_000 }],
  });
  const text = render([active, queued, waiting]).map(plain).join("\n");

  assert.match(text, /job-active.*Started read safe-tool/u);
  assert.match(text, /job-queued.*Progress reported/u);
  assert.match(text, /job-waiting.*Help requested/u);
  assert.doesNotMatch(text, /[\r\u0007]|Older model activity|PRIVATE_(?:PROGRESS|HELP)_BODY|\u001B\]|\u001B\[2J/u);
});

test("drops activity before the state, ID, and generation on narrow rows", () => {
  const active = session("job-active", "open", "running", {
    generation: { activity: [{ type: "tool", text: "Started read safe-tool", timestamp: 9_000 }] },
  });
  const text = plain(render([active], 10_000, 0, 55)[1] ?? "");

  assert.match(text, /job-active.*gen 1.*running/u);
  assert.doesNotMatch(text, /Started read safe-tool/u);
});

test("truncates activity only after the state, ID, and generation at constrained width", () => {
  const active = session("job-active", "open", "running", {
    generation: { activity: [{ type: "tool", text: "Started read safe-tool", timestamp: 9_000 }] },
  });
  const text = plain(render([active], 10_000, 0, 95)[1] ?? "");

  assert.match(text, /job-active.*gen 1.*running.*Started read/u);
  assert.doesNotMatch(text, /Started read safe-tool/u);
  assert.ok(visibleWidth(text) <= 95);
});

test("keeps terminal and idle rows free of activity summaries", () => {
  const terminal = session("job-terminal", "open", "completed", {
    generation: { activity: [{ type: "tool", text: "Terminal activity", timestamp: 9_000 }] },
  });
  const idle = session("job-idle", "open", "completed", {
    generation: { finishedAt: 4_999, activity: [{ type: "tool", text: "Idle activity", timestamp: 4_000 }] },
  });
  const text = render([terminal, idle]).map(plain).join("\n");

  assert.match(text, /job-terminal.*completed/u);
  assert.match(text, /1 idle subagent session remains open/u);
  assert.doesNotMatch(text, /Terminal activity|Idle activity/u);
});

test("uses project status telemetry in compact, width-bounded state rows", () => {
  const running = session("job-running", "open", "running", {
    generation: {
      number: 4,
      usage: { input: 12_000, output: 400, cacheRead: 9_000, cacheWrite: 8_000, cost: 1, turns: 2 },
      reportedModel: "openai-codex/gpt-5.6-sol",
    },
    launchModel: "openai-codex/gpt-5.6-terra",
    launchThinkingLevel: "high",
  });
  const text = plain(render([running])[1] ?? "");

  assert.match(text, /reviewer.*job-running.*gen 4.*running/u);
  assert.match(text, /↻2 · 12\.4k tokens · gpt-5\.6-sol · high · 8\.0s$/u);
  for (const width of [1, 4, 8, 20, 40, 120]) {
    for (const line of render([running], 10_000, 0, width)) assert.ok(visibleWidth(line) <= width);
  }
});

class FakeClock {
  now = 10_000;
  nextId = 1;
  intervals = new Map<number, { callback(): void; delay: number }>();
  timeouts = new Map<number, { callback(): void; delay: number }>();
  setInterval = (callback: () => void, delay: number): unknown => {
    const id = this.nextId++;
    this.intervals.set(id, { callback, delay });
    return id;
  };
  clearInterval = (handle: unknown): void => { this.intervals.delete(handle as number); };
  setTimeout = (callback: () => void, delay: number): unknown => {
    const id = this.nextId++;
    this.timeouts.set(id, {
      callback: () => { this.timeouts.delete(id); callback(); },
      delay,
    });
    return id;
  };
  clearTimeout = (handle: unknown): void => { this.timeouts.delete(handle as number); };
}

class WidgetHarness {
  readonly clock = new FakeClock();
  readonly widgets: unknown[] = [];
  renderRequests = 0;
  factory: ((tui: any, theme: any) => { render(width: number): string[] }) | undefined;
  readonly ui = {
    setWidget: (_key: string, content: unknown) => {
      this.widgets.push(content);
      if (typeof content === "function") this.factory = content as typeof this.factory;
      if (content === undefined) this.factory = undefined;
    },
  };
  create() {
    const widget = new LiveSubagentsWidget({
      now: () => this.clock.now,
      setInterval: this.clock.setInterval,
      clearInterval: this.clock.clearInterval,
      setTimeout: this.clock.setTimeout,
      clearTimeout: this.clock.clearTimeout,
    });
    widget.setUi(this.ui as never);
    return widget;
  }
  render(width = 120): string[] {
    return this.factory?.({ requestRender: () => { this.renderRequests += 1; }, terminal: { columns: width } }, theme)?.render(width) ?? [];
  }
}

test("owns one animation interval only while a generation is running", () => {
  const h = new WidgetHarness();
  const widget = h.create();
  widget.setSessions([session("job-running", "open", "running")]);
  assert.equal(h.widgets.filter((entry) => typeof entry === "function").length, 1);
  assert.equal(h.clock.intervals.size, 1);
  assert.equal([...h.clock.intervals.values()][0]?.delay, 80);

  assert.match(plain(h.render()[1] ?? ""), /⠋/u);
  const interval = [...h.clock.intervals.values()][0]!;
  interval.callback();
  assert.equal(h.renderRequests, 1);
  assert.match(plain(h.render()[1] ?? ""), /⠙/u);

  widget.setSessions([session("job-wait", "open", "waiting_for_parent")]);
  assert.equal(h.clock.intervals.size, 0);
});

test("does not schedule a linger timeout for a terminal generation with a queued follow-up row", () => {
  const h = new WidgetHarness();
  const widget = h.create();
  widget.setSessions([session("job-follow-up", "open", "completed", { queuedFollowUp: true, blockedByResult: true })]);

  assert.match(plain(h.render().join("\n")), /job-follow-up.*follow-up queued/u);
  assert.equal(h.clock.timeouts.size, 0);
});

test("uses the existing nearest-deadline linger timer before retaining the idle summary", () => {
  const h = new WidgetHarness();
  const widget = h.create();
  widget.setSessions([
    session("job-first", "open", "completed"),
    session("job-second", "open", "failed", { generation: { finishedAt: 9_000 } }),
  ]);
  h.render();

  assert.equal(h.clock.timeouts.size, 1);
  assert.equal([...h.clock.timeouts.values()][0]?.delay, 3_000);

  h.clock.now = 13_000;
  [...h.clock.timeouts.values()][0]!.callback();
  assert.equal(h.clock.timeouts.size, 1);
  assert.equal([...h.clock.timeouts.values()][0]?.delay, 1_000);
  assert.doesNotMatch(plain(h.render().join("\n")), /job-first/u);
  assert.match(plain(h.render().join("\n")), /job-second.*failed/u);

  h.clock.now = 14_000;
  [...h.clock.timeouts.values()][0]!.callback();
  assert.equal(h.clock.timeouts.size, 0);
  assert.match(plain(h.render().join("\n")), /2 idle subagent sessions remain open/u);

  widget.setSessions([session("job-first", "closed", "completed")]);
  assert.equal(h.factory, undefined);
});

test("dispose clears the existing timers and makes captured callbacks inert", () => {
  const h = new WidgetHarness();
  const widget = h.create();
  widget.setSessions([
    session("job-running", "open", "running"),
    session("job-done", "open", "completed"),
  ]);
  h.render();
  const interval = [...h.clock.intervals.values()][0]!;
  const timeout = [...h.clock.timeouts.values()][0]!;
  widget.dispose();
  const requests = h.renderRequests;

  assert.equal(h.clock.intervals.size, 0);
  assert.equal(h.clock.timeouts.size, 0);
  assert.equal(h.factory, undefined);
  interval.callback();
  timeout.callback();
  assert.equal(h.renderRequests, requests);
});
