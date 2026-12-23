import assert from "node:assert/strict";
import test from "node:test";
import { initTheme, InteractiveMode, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Container, TUI, visibleWidth } from "@earendil-works/pi-tui";
import { createSimpleSubagentsExtension } from "../src/index.js";
import { registerSubagentsUi, SubagentsDashboard } from "../src/dashboard.ts";
import { SubagentManager, type SubagentGenerationSnapshot, type SubagentSessionSnapshot } from "../src/subagent-manager.js";
import type { AgentProfile, SessionState, WorkState } from "../src/types.js";
import { ControlledSessionRunner } from "./helpers/controlled-session.ts";
import { LiveTranscript } from "../src/live-transcript.ts";

const theme = {
  fg: (color: string, value: string) => `\u001B[${color === "error" ? 31 : 36}m${value}\u001B[0m`,
  bold: (value: string) => `\u001B[1m${value}\u001B[0m`,
} as never;

const plain = (text: string): string => text.replace(/\u001B\[[0-9;]*m/g, "");

const session = (
  id: string,
  state: SessionState,
  workState: WorkState,
  overrides: Omit<Partial<SubagentSessionSnapshot>, "generation"> & { generation?: Partial<SubagentGenerationSnapshot> } = {},
): SubagentSessionSnapshot => {
  const { generation: generationOverrides, ...sessionOverrides } = overrides;
  return {
    id,
    request: { task: `PRIVATE_PROMPT_${id}`, agent: "reviewer", writeAccess: id === "job-2" },
    profile: { name: "reviewer" },
    state,
    createdAt: 1_000,
    openedAt: state === "opening" ? undefined : 1_500,
    reports: [],
    reportBytes: 0,
    omittedReports: 0,
    generation: {
      number: 1,
      state: workState,
      resultState: "none",
      usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, cost: 0.5, turns: 1 },
      activity: [],
      reportedModel: "provider/reported-model",
      createdAt: 2_000,
      startedAt: workState === "queued" ? undefined : 3_000,
      finishedAt: ["completed", "failed", "cancelled"].includes(workState) ? 4_000 : undefined,
      ...generationOverrides,
    },
    launchModel: "provider/launch-model",
    launchThinkingLevel: "medium",
    launchThinkingSource: "profile",
    queuedFollowUp: false,
    blockedByResult: false,
    cancellable: false,
    ...sessionOverrides,
  };
};

class FakeManager {
  sessions: SubagentSessionSnapshot[];
  readonly listeners = new Set<(sessions: readonly SubagentSessionSnapshot[]) => void>();
  readonly capturedListeners: Array<(sessions: readonly SubagentSessionSnapshot[]) => void> = [];
  readonly calls: string[] = [];
  readonly transcripts = new Map<string, LiveTranscript>();
  getTranscript(id: string) { return this.transcripts.get(id)?.snapshot(); }
  subscribeTranscript(id: string, listener: () => void) { return this.transcripts.get(id)?.subscribe(listener) ?? (() => {}); }
  lifecycleEvents: string[] | undefined;
  listCalls = 0;
  unsubscribeCalls = 0;
  shutdownCalls = 0;
  cancelError: Error | undefined;

  constructor(sessions: SubagentSessionSnapshot[] = []) { this.sessions = sessions; }
  list(): readonly SubagentSessionSnapshot[] { this.listCalls += 1; return structuredClone(this.sessions); }
  subscribe(listener: (sessions: readonly SubagentSessionSnapshot[]) => void): () => void {
    this.lifecycleEvents?.push("new manager subscribe");
    this.listeners.add(listener);
    this.capturedListeners.push(listener);
    listener(this.list());
    return () => {
      this.lifecycleEvents?.push("old manager unsubscribe");
      this.unsubscribeCalls += 1;
      this.listeners.delete(listener);
    };
  }
  async cancel(id: string): Promise<SubagentSessionSnapshot> {
    this.calls.push(`cancel:${id}`);
    if (this.cancelError) throw this.cancelError;
    const entry = this.sessions.find((candidate) => candidate.id === id);
    assert.ok(entry);
    if (!entry.cancellable) throw new Error(`Session ${id} has no cancellable work`);
    return structuredClone(entry);
  }
  shutdown(): Promise<void> { this.shutdownCalls += 1; return Promise.resolve(); }
  setSessions(sessions: SubagentSessionSnapshot[]): void { this.sessions = sessions; this.notify(); }
  private notify(): void { for (const listener of this.listeners) listener(this.list()); }
}

class FakeUi {
  readonly theme = theme;
  readonly widgets: Array<unknown> = [];
  readonly notifications: Array<[string, string | undefined]> = [];
  rows = 24;
  lifecycleEvents: string[] | undefined;
  doneCalls = 0;
  renderRequests = 0;
  readonly tui: TUI;
  widgetFactory: ((tui: any, activeTheme: typeof theme) => { render(width: number): string[] }) | undefined;
  private dashboardMount?: { dispose(): void };

  constructor() {
    const ui = this;
    this.tui = new TUI({ get rows() { return ui.rows; }, columns: 120, hideCursor() {} } as never);
    this.tui.requestRender = () => { this.renderRequests += 1; };
  }

  get component(): SubagentsDashboard | undefined {
    const { focusedComponent } = this.tui as unknown as { focusedComponent: unknown };
    return focusedComponent instanceof SubagentsDashboard ? focusedComponent : undefined;
  }

  setWidget(key: string, content: unknown): void {
    if (key !== "simple-subagents") {
      this.dashboardMount?.dispose();
      this.dashboardMount = typeof content === "function" ? content(this.tui, theme) : undefined;
      return;
    }
    this.widgets.push(content);
    if (typeof content === "function") this.widgetFactory = content as typeof this.widgetFactory;
    if (content === undefined) {
      this.lifecycleEvents?.push("old live widget clear");
      this.widgetFactory = undefined;
    }
  }
  notify(message: string, level?: "info" | "warning" | "error"): void { this.notifications.push([message, level]); }
}

class FakePi {
  readonly handlers = new Map<string, Array<(event: unknown, ctx: any) => unknown>>();
  readonly commands = new Map<string, (args: string, ctx: any) => Promise<void>>();
  readonly ui = new FakeUi();
  registerTool(): void {}
  on(event: string, handler: (event: unknown, ctx: any) => unknown): void {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler]);
  }
  registerCommand(name: string, options: { handler: (args: string, ctx: any) => Promise<void> }): void { this.commands.set(name, options.handler); }
  async emit(event: string, ctx: any): Promise<void> { for (const handler of this.handlers.get(event) ?? []) await handler({}, ctx); }
}

const context = (pi: FakePi, mode: "tui" | "rpc" = "tui") => ({
  mode,
  hasUI: true,
  cwd: "/workspace",
  ui: pi.ui,
  model: undefined,
  thinkingLevel: undefined,
});

const render = (dashboard: SubagentsDashboard, width = 120): string => plain(dashboard.render(width).join("\n"));

const dashboard = (manager: FakeManager, pi = new FakePi(), options: Record<string, unknown> = {}): SubagentsDashboard => new SubagentsDashboard({
  sessions: manager.list(),
  manager: manager as never,
  theme,
  terminalRows: () => pi.ui.rows,
  requestRender: () => { pi.ui.renderRequests += 1; },
  notify: (message: string) => pi.ui.notify(message, "error"),
  close: () => { pi.ui.doneCalls += 1; },
  now: () => 10_000,
  ...options,
} as never);

const nextTurn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

const assertBounded = (view: SubagentsDashboard, rows: number, widths = [24, 60, 120]): void => {
  for (const width of widths) {
    const lines = view.render(width);
    assert.ok(lines.length <= rows, `${lines.length} lines at width ${width}`);
    for (const line of lines) assert.ok(visibleWidth(line) <= width, `${visibleWidth(line)} > ${width}: ${line}`);
  }
};

test("opens transcript follows output and returns to the prior mode", () => {
  const manager = new FakeManager([session("job-1", "open", "running")]);
  const transcript = new LiveTranscript();
  manager.transcripts.set("job-1", transcript);
  const view = dashboard(manager);
  view.handleInput?.("\r");
  view.handleInput?.("t");
  assert.match(render(view), /Following live/u);
  assert.match(render(view), /No transcript entries yet/u);
  transcript.put({ type: "parent", id: transcript.reserve(), generation: 2, timestamp: 0, text: "A task", label: "Follow-up" });
  transcript.answer(2, 1, "Live answer", 1);
  assert.match(render(view), /Generation 2/u);
  assert.match(render(view), /Live answer/u);
  transcript.interrupt(2, "failed", 0);
  assert.match(render(view), /Interrupted — failed/u);
  view.handleInput?.("\x1b");
  assert.match(render(view), /Session: open/u);
  view.dispose();
});

test("Escape removes only the dashboard underneath a noncapturing overlay and restores editor focus", async () => {
  initTheme("dark");
  const pi = new FakePi();
  const manager = new FakeManager();
  const tui = new TUI({ rows: 10, columns: 80, hideCursor() {} } as never);
  tui.requestRender = () => {};
  const editorInput: string[] = [];
  const editor = {
    render: () => ["Pi editor"], invalidate() {}, getText: () => "", setText() {},
    handleInput: (data: string) => { editorInput.push(data); },
  };
  const editorContainer = new Container();
  const widgetContainerAbove = new Container();
  const widgetContainerBelow = new Container();
  editorContainer.addChild(editor);
  tui.addChild(widgetContainerAbove);
  tui.addChild(editorContainer);
  tui.addChild(widgetContainerBelow);
  tui.setFocus(editor);
  // Exercise Pi's real mounting methods without constructing a session or starting the terminal.
  const host = Object.assign(Object.create(InteractiveMode.prototype), {
    ui: tui, editor, editorContainer, widgetContainerAbove, widgetContainerBelow,
    extensionWidgetsAbove: new Map(), extensionWidgetsBelow: new Map(), extensionOverlays: new Map(),
  }) as { showExtensionCustom: ExtensionContext["ui"]["custom"]; setExtensionWidget: ExtensionContext["ui"]["setWidget"] };
  const ui = { custom: host.showExtensionCustom.bind(host), setWidget: host.setExtensionWidget.bind(host) };
  const cleanup = registerSubagentsUi(pi as never, manager as never);
  const opening = pi.commands.get("subagents")!("", { ...context(pi), ui });
  const driver = tui as unknown as {
    compositeOverlays(lines: string[], width: number, rows: number): string[];
    handleInput(data: string): void;
  };
  const screen = () => plain(driver.compositeOverlays(tui.render(80), 80, 10).join("\n"));
  await Promise.resolve(); // Pi 0.82.1 mounts custom overlays in a microtask.
  const banner = tui.showOverlay({ render: () => ["Unrelated banner"], invalidate() {} }, { nonCapturing: true, anchor: "top-right", width: 20 });
  try {
    assert.match(screen(), /Subagents/u);
    assert.match(screen(), /Unrelated banner/u);
    driver.handleInput("\x1b");
    assert.deepEqual(editorInput, [], "Escape went to the dashboard");
    assert.doesNotMatch(screen(), /Subagents/u);
    assert.match(screen(), /Unrelated banner/u);
    driver.handleInput("x");
    assert.deepEqual(editorInput, ["x"], "editor regained keyboard focus");
    assert.equal(manager.listeners.size, 0);
  } finally {
    cleanup();
    banner.hide();
    await opening;
  }
});

test("Pi's visible viewport keeps the transcript title and navigation above host chrome", async () => {
  const pi = new FakePi();
  pi.ui.rows = 6;
  const manager = new FakeManager([session("job-1", "open", "running")]);
  const transcript = new LiveTranscript();
  manager.transcripts.set("job-1", transcript);
  transcript.answer(1, 1, Array.from({ length: 20 }, (_, i) => `row-${i}`).join("\n"), 1);
  const { tui } = pi.ui;
  const editor = { render: () => ["Pi editor"], invalidate() {} };
  tui.addChild(editor);
  tui.setFocus(editor);
  tui.addChild({ render: () => ["Pi widget", "Pi footer", "Pi extension status"], invalidate() {} });
  const cleanup = registerSubagentsUi(pi as never, manager as never);
  const opening = pi.commands.get("subagents")!("", context(pi));
  const view = pi.ui.component!;
  const screen = (width: number): string[] => {
    const rows = pi.ui.rows;
    const compositor = tui as unknown as { compositeOverlays(lines: string[], width: number, rows: number): string[] };
    return compositor.compositeOverlays(tui.render(width), width, rows).slice(-rows).map((line) => plain(line).replaceAll("\x1b]8;;\x07", "").trimEnd());
  };
  try {
    view.handleInput("t");
    assert.equal(screen(60)[0], "Following live · job-1 · Transcript");
    assert.equal(screen(60)[1], "row-16");
    assert.match(screen(60).at(-1)!, /End live · Esc back/u);
    pi.ui.rows = 4;
    const narrow = screen(18);
    assert.match(narrow[0]!, /^Following live/u);
    assert.equal(narrow[1], "row-18");
    assert.equal(narrow.at(-1), "End Esc");
  } finally {
    cleanup();
    await opening;
  }
  assert.deepEqual(screen(60), ["Pi editor", "Pi widget", "Pi footer", "Pi extension status"]);
});

test("keeps a paused entry anchored through streaming and resize", () => {
  const pi = new FakePi(); pi.ui.rows = 6;
  const manager = new FakeManager([session("job-1", "open", "running")]);
  const transcript = new LiveTranscript(); manager.transcripts.set("job-1", transcript);
  for (let i = 0; i < 10; i++) transcript.put({ type: "report", id: transcript.reserve(), generation: 1, timestamp: i, text: `entry-${i} ${"界".repeat(18)}`, label: "Progress" });
  const view = dashboard(manager, pi);
  view.handleInput?.("t"); view.handleInput?.("\x1b[H");
  assert.match(render(view, 24), /Paused/u);
  assert.match(render(view, 24), /entry-0/u);
  transcript.answer(1, 1, "new answer", 11);
  assert.match(render(view, 30), /entry-0/u);
  assertBounded(view, pi.ui.rows, [12, 24, 30]);
  view.handleInput?.("\x1b[F");
  assert.match(render(view, 30), /Following live/u);
  assert.match(render(view, 30), /new answer/u);
  view.dispose();
});

test("deep single-entry position survives reflow and preserves blank lines", () => {
  const pi = new FakePi(); pi.ui.rows = 8;
  const manager = new FakeManager([session("job-1", "open", "running")]);
  const transcript = new LiveTranscript(); manager.transcripts.set("job-1", transcript);
  const text = Array.from({ length: 80 }, (_, i) => `part${String(i).padStart(3, "0")} ${"界".repeat(20)} text`).join("\n\n");
  transcript.answer(1, 1, text, 1);
  const view = dashboard(manager, pi);
  view.handleInput?.("t"); view.render(32);
  view.handleInput?.("\x1b[H"); view.render(32);
  for (let i = 0; i < 75; i++) { view.handleInput?.("\x1b[B"); view.render(32); }
  const before = plain(view.render(32).slice(1, -1).join("\n"));
  const marker = before.match(/part\d{3}/u)?.[0];
  assert.ok(marker, before);
  assert.match(before, /\n\n/u);
  const narrow = plain(view.render(20).slice(1, -1).join("\n"));
  assert.ok(narrow.includes(marker), `lost ${marker}: ${narrow}`);
  const wide = plain(view.render(48).slice(1, -1).join("\n"));
  assert.ok(wide.includes(marker), `lost ${marker}: ${wide}`);
  view.dispose();
});

test("paused transcript keeps its clamped top row after height grows and output arrives", () => {
  const pi = new FakePi(); pi.ui.rows = 6;
  const manager = new FakeManager([session("job-1", "open", "running")]);
  const transcript = new LiveTranscript(); manager.transcripts.set("job-1", transcript);
  transcript.answer(1, 1, Array.from({ length: 20 }, (_, i) => `row-${String(i).padStart(2, "0")}`).join("\n"), 1);
  const view = dashboard(manager, pi);
  view.handleInput?.("t"); view.render(40);
  view.handleInput?.("\x1b[A"); view.render(40);
  pi.ui.rows = 12;
  const before = plain(view.render(40)[1] ?? "");
  assert.match(before, /row-/u);
  transcript.answer(1, 1, `${Array.from({ length: 20 }, (_, i) => `row-${String(i).padStart(2, "0")}`).join("\n")}\nnew output`, 2);
  assert.equal(plain(view.render(40)[1] ?? ""), before);
  view.dispose();
});

test("transcript footer keeps End and Esc visible at 12 columns", () => {
  const manager = new FakeManager([session("job-1", "open", "running")]);
  manager.transcripts.set("job-1", new LiveTranscript());
  const view = dashboard(manager);
  view.handleInput?.("t");
  const footer = plain(view.render(12).at(-1) ?? "");
  assert.match(footer, /End/u);
  assert.match(footer, /Esc/u);
  view.dispose();
});

test("transcript close reconciles selection and unsubscribes", () => {
  const pi = new FakePi();
  const manager = new FakeManager([session("job-1", "open", "running"), session("job-2", "open", "running")]);
  const transcript = new LiveTranscript(); manager.transcripts.set("job-1", transcript);
  const view = dashboard(manager, pi);
  view.handleInput?.("t");
  transcript.close();
  assert.deepEqual(pi.ui.notifications, [["Subagent transcript is no longer available.", "error"]]);
  assert.match(render(view), /> job-1/u);
  view.handleInput?.("\x1b[B");
  assert.match(render(view), /> job-2/u);
  const requests = pi.ui.renderRequests;
  transcript.notifyRemoval();
  assert.equal(pi.ui.renderRequests, requests);
  view.dispose();
});

test("real manager streams transcript updates and closes the selected view", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner, now: () => 10_000 });
  const profile: AgentProfile = { name: "reviewer", description: "Reviews", systemPrompt: "Private", source: "user" };
  await manager.enqueue([{ task: "Visible task", agent: "reviewer", writeAccess: false }], new Map([["reviewer", profile]]), { cwd: "/workspace", parentModel: undefined, thinkingLevel: undefined });
  const pi = new FakePi();
  const cleanup = registerSubagentsUi(pi as never, manager);
  const opening = pi.commands.get("subagents")!("", context(pi));
  const view = pi.ui.component!;
  view.handleInput?.("t");
  runner.sessions[0]!.emit({ type: "transcript_answer", message: 1, text: "Visible stream", timestamp: 10_001 });
  assert.match(render(view), /Visible stream/u);
  await manager.close("job-1");
  assert.deepEqual(pi.ui.notifications, [["Subagent transcript is no longer available.", "error"]]);
  assert.doesNotMatch(render(view), /t transcript/u);
  view.handleInput?.("\x1b");
  await opening;
  cleanup(); await manager.shutdown();
});

test("transcript shows eviction and ignores updates after exit or disposal", () => {
  const pi = new FakePi(); pi.ui.rows = 12;
  const manager = new FakeManager([session("job-1", "open", "running"), session("job-2", "closed", "cancelled")]);
  const transcript = new LiveTranscript(); manager.transcripts.set("job-1", transcript);
  for (let i = 0; i < 130; i++) transcript.put({ type: "report", id: transcript.reserve(), generation: 1, timestamp: i, text: `message ${i}`, label: "Progress" });
  const view = dashboard(manager, pi);
  view.handleInput?.("t"); view.handleInput?.("\x1b[H");
  assert.match(render(view), /Earlier transcript entries omitted/u);
  view.handleInput?.("\x1b");
  const requests = pi.ui.renderRequests;
  transcript.answer(1, 1, "late", 1);
  assert.equal(pi.ui.renderRequests, requests);
  view.handleInput?.("\x1b[B");
  assert.doesNotMatch(render(view), /t transcript/u);
  view.handleInput?.("t");
  assert.match(render(view), /> job-2/u);
  view.dispose(); transcript.close();
  assert.equal(pi.ui.renderRequests, requests + 1);
});

test("lists active, waiting, attention, and idle open sessions with persistent state facts", (t) => {
  const pi = new FakePi();
  const view = dashboard(new FakeManager([
    session("job-running", "open", "running", { generation: { number: 2 } }),
    session("job-waiting", "open", "waiting_for_parent", { pendingHelpQuestion: "Need a safe decision" }),
    session("job-ready", "open", "completed", {
      queuedFollowUp: true,
      blockedByResult: true,
      omittedReports: 3,
      reports: [
        { sessionId: "job-ready", generation: 1, reportId: "r1", kind: "progress", message: "PRIVATE_REPORT", timestamp: 8_000 },
        { sessionId: "job-ready", generation: 1, reportId: "r2", kind: "help_request", message: "PRIVATE_HELP_REPORT", timestamp: 9_000 },
      ],
      generation: { resultState: "ready" },
    }),
    session("job-idle", "open", "completed", { generation: { resultState: "collected" } }),
  ]), pi);
  t.after(() => view.dispose());

  const text = render(view);
  for (const id of ["job-running", "job-waiting", "job-ready", "job-idle"]) assert.match(text, new RegExp(id));
  assert.match(text, /job-running.*open.*gen 2.*running/u);
  assert.match(text, /job-waiting.*waiting_for_parent/u);
  assert.match(text, /job-ready.*result ready.*follow-up queued.*blocked.*unread 2.*omitted 3/u);
  assert.match(text, /job-idle.*open.*completed/u);
  assert.doesNotMatch(text, /PRIVATE_/u);
  assertBounded(view, pi.ui.rows);
});

test("compact details show bounded safe session telemetry and at most three activity records", (t) => {
  const pi = new FakePi();
  pi.ui.rows = 80;
  const longHelp = `HELP_PREVIEW ${"😀".repeat(400)} HELP_TAIL_MUST_NOT_APPEAR`;
  const reports = Array.from({ length: 5 }, (_, index) => ({
    sessionId: "job-1", generation: 7, reportId: `r${index}`, kind: index === 4 ? "help_request" as const : "progress" as const,
    message: `PRIVATE_RAW_REPORT_${index}`, timestamp: 5_000 + index,
  }));
  const view = dashboard(new FakeManager([session("job-1", "open", "waiting_for_parent", {
    request: { task: "PRIVATE_PROMPT", agent: "reviewer", writeAccess: true },
    profile: { name: "reviewer" },
    errorMessage: "PRIVATE_RAW_ERROR",
    pendingHelpQuestion: longHelp,
    reports,
    omittedReports: 4,
    queuedFollowUp: true,
    blockedByResult: true,
    generation: { number: 7, resultState: "ready" },
  })]), pi);
  t.after(() => view.dispose());

  view.handleInput?.("\r");
  const text = render(view);
  for (const label of [
    "Session:", "Generation:", "Result:", "Queue:", "Unread reports:", "Pending help:", "Agent:", "Access:",
    "Launch model:", "Launch thinking:", "Reported model:", "Created:", "Queue duration:", "Run duration:", "Usage:", "Recent activity:",
  ]) assert.match(text, new RegExp(label));
  assert.match(text, /Generation: 7 · Work: waiting_for_parent/u);
  assert.match(text, /Result: ready/u);
  assert.match(text, /Follow-up: queued · Barrier: blocked/u);
  assert.match(text, /Unread reports: 5 · Omitted reports: 4/u);
  assert.match(text, /Pending help: HELP_PREVIEW/u);
  assert.doesNotMatch(text, /HELP_TAIL_MUST_NOT_APPEAR/u);
  assert.equal((text.match(/ago  (Progress reported|Help requested)/gu) ?? []).length, 3);
  for (const secret of ["PRIVATE_PROMPT", "PRIVATE_DESCRIPTION", "PRIVATE_SYSTEM_PROMPT", "PRIVATE_RAW_REPORT", "PRIVATE_RAW_ERROR"]) {
    assert.doesNotMatch(text, new RegExp(secret));
  }
  assert.doesNotMatch(text, /output:|stderr:|error:/iu);
  assert.doesNotMatch(text, /x collect|d discard|send|close session/iu);
  assertBounded(view, pi.ui.rows);
});

test("compact and full details show only the bounded collected result preview", (t) => {
  const pi = new FakePi();
  pi.ui.rows = 80;
  const preview = `visible preview\n${"😀".repeat(400)} PRIVATE_PREVIEW_TAIL`;
  const view = dashboard(new FakeManager([session("job-1", "open", "completed", {
    generation: { resultState: "collected", resultPreview: preview },
  })]), pi);
  t.after(() => view.dispose());

  view.handleInput?.("\r");
  assert.match(render(view), /Result preview: visible preview/u);
  assert.doesNotMatch(render(view), /PRIVATE_PREVIEW_TAIL/u);
  view.handleInput?.("v");
  assert.match(render(view), /Result preview: visible preview/u);
});

test("full details remain safe, bounded, scrollable, and return to the prior mode", (t) => {
  const pi = new FakePi();
  pi.ui.rows = 8;
  const view = dashboard(new FakeManager([session("job-1", "open", "waiting_for_parent", {
    request: { task: "PRIVATE_PROMPT", agent: "reviewer", writeAccess: false },
    errorMessage: "PRIVATE_RAW_ERROR",
    pendingHelpQuestion: `bounded help ${"word ".repeat(300)} PRIVATE_HELP_TAIL`,
    reports: Array.from({ length: 6 }, (_, index) => ({
      sessionId: "job-1", generation: 1, reportId: `r${index}`, kind: "progress" as const,
      message: `PRIVATE_REPORT_${index}`, timestamp: 5_000 + index,
    })),
  })]), pi);
  t.after(() => view.dispose());

  view.handleInput?.("\r");
  view.handleInput?.("v");
  const first = view.render(40);
  assert.equal(plain(first[0] ?? ""), "Subagent job-1 · full view");
  assert.match(plain(first.at(-1) ?? ""), /^lines 1–6 of \d+/u);
  view.handleInput?.("\x1b[F");
  const last = view.render(40);
  assert.match(plain(last.at(-1) ?? ""), /^lines \d+–(\d+) of \1 /u);
  const all = plain([...first, ...last].join("\n"));
  assert.doesNotMatch(all, /PRIVATE_PROMPT|PRIVATE_RAW_ERROR|PRIVATE_REPORT|PRIVATE_HELP_TAIL/u);
  assertBounded(view, pi.ui.rows, [12, 40, 80]);

  view.handleInput?.("\x1b");
  assert.match(render(view), /Session: open/u);
  assert.equal(pi.ui.doneCalls, 0);
});

test("list scrolling and selected identity survive reordered snapshots and nearest-session removal", (t) => {
  const pi = new FakePi();
  pi.ui.rows = 4;
  const initial = Array.from({ length: 30 }, (_, index) => session(`job-${index + 1}`, "open", "running"));
  const manager = new FakeManager(initial);
  const view = dashboard(manager, pi);
  t.after(() => view.dispose());

  for (let index = 0; index < 15; index += 1) view.handleInput?.("\x1b[B");
  assert.match(render(view), /> job-16 /u);

  const reordered = [...initial].reverse();
  view.setSessions(reordered);
  assert.match(render(view), /> job-16 /u);

  view.handleInput?.("\r");
  view.setSessions(reordered.filter((entry) => entry.id !== "job-16"));
  assert.doesNotMatch(render(view), /job-16/u);
  assert.match(render(view), /> job-15 /u);
  assertBounded(view, pi.ui.rows);
});

test("full reconciliation returns to list with the nearest selection and reset viewport", (t) => {
  const pi = new FakePi();
  pi.ui.rows = 8;
  const view = dashboard(new FakeManager([
    session("job-1", "open", "completed"),
    session("job-2", "open", "completed"),
    session("job-3", "open", "completed"),
  ]), pi);
  t.after(() => view.dispose());

  view.handleInput?.("\x1b[B");
  view.handleInput?.("v");
  view.handleInput?.("\x1b[F");
  view.setSessions([session("job-1", "open", "completed"), session("job-3", "open", "completed")]);

  const state = view as unknown as { mode: string; fullOffset: number };
  assert.equal(state.mode, "list");
  assert.equal(state.fullOffset, 0);
  assert.match(render(view), /> job-3 /u);
});

test("cancel key and action label use only the manager-owned cancellable fact", async () => {
  const supported = [
    session("job-opening-queued", "opening", "queued", { cancellable: true }),
    session("job-queued", "open", "queued", { cancellable: true }),
    session("job-running", "open", "running", { cancellable: true }),
    session("job-cancelling", "open", "cancelling", { cancellable: true }),
    session("job-followup", "open", "completed", { queuedFollowUp: true, cancellable: true }),
    session("job-waiting-help", "open", "waiting_for_parent", { cancellable: true }),
  ];
  for (const candidate of supported) {
    const manager = new FakeManager([candidate]);
    const view = dashboard(manager);
    assert.match(render(view), /c cancel/u);
    view.handleInput?.("c");
    await nextTurn();
    assert.deepEqual(manager.calls, [`cancel:${candidate.id}`]);
    view.dispose();
  }

  const unsupported = [
    session("job-running-policy-blocked", "open", "running"),
    session("job-waiting", "open", "waiting_for_parent"),
    session("job-idle", "open", "completed"),
    session("job-closed", "closed", "cancelled"),
  ];
  for (const candidate of unsupported) {
    const manager = new FakeManager([candidate]);
    const view = dashboard(manager);
    assert.doesNotMatch(render(view), /c cancel/u);
    view.handleInput?.("c");
    await nextTurn();
    assert.deepEqual(manager.calls, []);
    view.dispose();
  }
});

test("fake manager rejects unsupported cancellation like the real manager", async () => {
  const manager = new FakeManager([session("job-waiting", "open", "waiting_for_parent")]);
  await assert.rejects(manager.cancel("job-waiting"), /no cancellable work/u);
});

test("real dashboard cancels a capacity-blocked help reply but not normal waiting", async (t) => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner, now: () => 10_000 });
  const profile: AgentProfile = {
    name: "reviewer",
    description: "Reviews code",
    systemPrompt: "Review carefully.",
    source: "user",
  };
  await manager.enqueue(
    Array.from({ length: 5 }, (_, index) => ({ task: `Task ${index + 1}`, agent: profile.name, writeAccess: false })),
    new Map([[profile.name, profile]]),
    { cwd: "/workspace", parentModel: undefined, thinkingLevel: undefined },
  );
  const waitingChild = runner.sessions[0];
  assert.ok(waitingChild);
  waitingChild.emit({ type: "report", reportId: "need-help", kind: "help_request", message: "Need input", timestamp: 10_001 });
  waitingChild.emit({
    type: "settled",
    result: {
      output: "paused",
      stderr: "",
      usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, cost: 5, turns: 1 },
      malformedEventCount: 0,
    },
  });
  await nextTurn();

  const pi = new FakePi();
  const cleanup = registerSubagentsUi(pi as never, manager);
  const opening = pi.commands.get("subagents")!("", context(pi));
  const view = pi.ui.component;
  assert.ok(view);
  t.after(async () => {
    view.dispose();
    cleanup();
    await manager.shutdown();
  });
  for (let index = 0; index < 4; index += 1) view.handleInput?.("\x1b[B");
  assert.match(render(view), /> job-1 .*waiting_for_parent/u);
  assert.equal(manager.get("job-1")?.cancellable, false);
  assert.doesNotMatch(render(view), /c cancel/u);

  await manager.send("job-1", "Parent answer");
  assert.equal(manager.get("job-1")?.generation.state, "waiting_for_parent");
  assert.equal(manager.get("job-1")?.cancellable, true);
  assert.match(render(view), /c cancel/u);
  view.handleInput?.("c");
  await nextTurn();

  assert.equal(manager.get("job-1")?.generation.state, "waiting_for_parent");
  assert.equal(manager.get("job-1")?.cancellable, false);
  assert.deepEqual(waitingChild.prompts, ["Task 1"]);
  assert.doesNotMatch(render(view), /c cancel/u);

  view.handleInput?.("\x1b");
  await opening;
});

test("failed cancellation is reported safely and refreshes current sessions", async (t) => {
  const pi = new FakePi();
  const manager = new FakeManager([session("job-1", "open", "running", { cancellable: true })]);
  manager.cancelError = new Error("PRIVATE_CANCEL_FAILURE");
  const view = dashboard(manager, pi);
  t.after(() => view.dispose());

  const listCalls = manager.listCalls;
  view.handleInput?.("c");
  await nextTurn();

  assert.equal(manager.listCalls, listCalls + 1);
  assert.deepEqual(pi.ui.notifications, [["Could not cancel subagent session.", "error"]]);
  assert.doesNotMatch(JSON.stringify(pi.ui.notifications), /PRIVATE_CANCEL_FAILURE/u);
});

test("escape closes list mode while full-view escape only returns", () => {
  const pi = new FakePi();
  const view = dashboard(new FakeManager([session("job-1", "open", "running")]), pi);

  view.handleInput?.("v");
  view.handleInput?.("\x1b");
  assert.equal(pi.ui.doneCalls, 0);
  assert.match(render(view), /> job-1 /u);
  view.handleInput?.("\x1b");
  assert.equal(pi.ui.doneCalls, 1);
});

test("constructing a running dashboard creates no refresh interval", (t) => {
  const originalSetInterval = globalThis.setInterval;
  let intervalCalls = 0;
  globalThis.setInterval = ((..._args: Parameters<typeof setInterval>) => {
    intervalCalls += 1;
    return 0 as unknown as ReturnType<typeof setInterval>;
  }) as typeof setInterval;
  t.after(() => { globalThis.setInterval = originalSetInterval; });

  const view = dashboard(new FakeManager([session("job-1", "open", "running")]));
  t.after(() => view.dispose());
  assert.equal(intervalCalls, 0);
});

test("dashboard ignores snapshots, input, and invalidation after disposal", () => {
  const pi = new FakePi();
  const view = dashboard(new FakeManager([session("job-1", "open", "running")]), pi);
  const initial = render(view);
  view.dispose();
  view.setSessions([session("job-1", "open", "completed")]);
  view.handleInput?.("\r");
  view.invalidate();

  assert.equal(pi.ui.renderRequests, 0);
  assert.equal(render(view), initial);
});

test("real manager progress and telemetry invalidate an open dashboard without a state transition", async () => {
  const runner = new ControlledSessionRunner();
  const manager = new SubagentManager({ runner, now: () => 10_000 });
  const profile: AgentProfile = {
    name: "reviewer",
    description: "Reviews code",
    systemPrompt: "Review carefully.",
    source: "user",
  };
  await manager.enqueue(
    [{ task: "PRIVATE_TASK", agent: profile.name, writeAccess: false }],
    new Map([[profile.name, profile]]),
    { cwd: "/workspace", parentModel: undefined, thinkingLevel: undefined },
  );
  const pi = new FakePi();
  pi.ui.rows = 80;
  const cleanup = registerSubagentsUi(pi as never, manager);
  const opening = pi.commands.get("subagents")!("", context(pi));
  const view = pi.ui.component;
  assert.ok(view);
  view.handleInput?.("\r");
  render(view);
  const before = pi.ui.renderRequests;
  const telemetry = {
    type: "telemetry" as const,
    usage: { input: 11, output: 12, cacheRead: 13, cacheWrite: 14, cost: 1.5, turns: 2 },
    model: "provider/live-model",
  };

  runner.sessions[0]?.emit(telemetry);
  assert.equal(pi.ui.renderRequests, before + 1);
  let text = render(view);
  assert.match(text, /Reported model: provider\/live-model/u);
  assert.match(text, /Usage: input 11, output 12, cache read 13, cache write 14, cost 1.5, turns 2/u);

  runner.sessions[0]?.emit({ type: "progress", text: "Started read", timestamp: 10_001 });
  text = render(view);
  assert.match(text, /Started read/u);
  const afterSafeProgress = pi.ui.renderRequests;
  runner.sessions[0]?.emit({
    type: "progress",
    text: "Started bash\nMALICIOUS_MARKER\u001B[2J\u001B]0;owned\u0007",
    timestamp: 10_002,
  });
  text = render(view);
  assert.equal(manager.get("job-1")?.generation.state, "running");
  assert.match(text, /Subagent activity/u);
  assert.doesNotMatch(text, /MALICIOUS_MARKER|\u001B\[2J|owned/u);
  assert.equal(pi.ui.renderRequests, afterSafeProgress + 1);

  const afterUpdates = pi.ui.renderRequests;
  runner.sessions[0]?.emit(telemetry);
  assert.equal(pi.ui.renderRequests, afterUpdates);

  view.handleInput?.("\x1b");
  await opening;
  cleanup();
  await manager.shutdown();
});

test("registration uses persistent snapshots for the live widget and dashboard", async () => {
  const manager = new FakeManager([]);
  const pi = new FakePi();
  const cleanup = registerSubagentsUi(pi as never, manager as never);
  await pi.emit("session_start", context(pi));
  manager.setSessions([session("job-1", "open", "running", { generation: { number: 3 } })]);

  assert.ok(pi.commands.has("subagents"));
  assert.equal(pi.ui.widgets.filter((entry) => typeof entry === "function").length, 1);
  const factory = pi.ui.widgetFactory;
  assert.ok(factory);
  const widget = factory({ requestRender: () => { pi.ui.renderRequests += 1; }, terminal: { columns: 100 } }, theme);
  assert.match(plain(widget.render(100).join("\n")), /job-1 · gen 3 · running/u);

  const opening = pi.commands.get("subagents")!("", context(pi));
  assert.match(render(pi.ui.component!), /job-1.*gen 3.*running/u);
  pi.ui.component?.handleInput?.("\x1b");
  await opening;
  cleanup();
});

test("captured manager callback cannot render after Escape closes the dashboard", async () => {
  const pi = new FakePi();
  const manager = new FakeManager([session("job-1", "open", "running")]);
  registerSubagentsUi(pi as never, manager as never);
  const opening = pi.commands.get("subagents")!("", context(pi));
  const view = pi.ui.component;
  const captured = manager.capturedListeners.at(-1);
  assert.ok(view);
  assert.ok(captured);
  view.handleInput?.("\x1b");
  await opening;
  const requests = pi.ui.renderRequests;

  captured([session("job-1", "open", "completed")]);
  assert.equal(pi.ui.renderRequests, requests);
});

test("registration cleanup closes active UI and clears subscriptions exactly once", async () => {
  const pi = new FakePi();
  const manager = new FakeManager([session("job-1", "open", "running")]);
  const cleanup = registerSubagentsUi(pi as never, manager as never);
  await pi.emit("session_start", context(pi));
  const opening = pi.commands.get("subagents")!("", context(pi));
  const capturedListeners = [...manager.capturedListeners];
  cleanup();
  cleanup();

  assert.equal(pi.ui.tui.hasOverlay(), false);
  await opening;
  assert.equal(manager.unsubscribeCalls, 2);
  assert.equal(manager.listeners.size, 0);
  assert.equal(pi.ui.widgets.at(-1), undefined);
  const requests = pi.ui.renderRequests;
  manager.setSessions([session("job-1", "open", "completed")]);
  for (const captured of capturedListeners) captured([session("job-1", "open", "completed")]);
  assert.equal(pi.ui.renderRequests, requests);
  assert.equal(manager.unsubscribeCalls, 2);
});

test("replacement session clears the old live widget before subscribing the new session", async (t) => {
  const pi = new FakePi();
  const manager = new FakeManager([session("job-1", "open", "running")]);
  const events: string[] = [];
  pi.ui.lifecycleEvents = events;
  manager.lifecycleEvents = events;
  const cleanup = registerSubagentsUi(pi as never, manager as never);
  t.after(cleanup);
  await pi.emit("session_start", context(pi));
  events.length = 0;

  await pi.emit("session_start", context(pi));

  assert.deepEqual(events, ["old manager unsubscribe", "old live widget clear", "new manager subscribe"]);
  assert.equal(manager.listeners.size, 1);
});

test("subagents command rejects non-TUI mode and reads live terminal rows", async () => {
  const pi = new FakePi();
  const manager = new FakeManager(Array.from({ length: 30 }, (_, index) => session(`job-${index + 1}`, "open", "running")));
  registerSubagentsUi(pi as never, manager as never);
  const command = pi.commands.get("subagents");
  assert.ok(command);

  await command("", context(pi, "rpc"));
  assert.deepEqual(pi.ui.notifications, [["The subagents dashboard requires interactive mode.", "warning"]]);

  pi.ui.rows = 12;
  const opening = command("", context(pi));
  assert.ok(pi.ui.component);
  assert.ok(pi.ui.component.render(80).length <= 12);
  pi.ui.component.handleInput?.("\x1b");
  await opening;
});

test("extension clears persistent UI once before manager shutdown", async () => {
  const pi = new FakePi();
  const manager = new FakeManager([session("job-1", "open", "running")]);
  const events: string[] = [];
  const setWidget = pi.ui.setWidget.bind(pi.ui);
  pi.ui.setWidget = (_key, content) => { if (content === undefined) events.push("clear"); setWidget(_key, content); };
  manager.shutdown = async () => { events.push("shutdown"); manager.shutdownCalls += 1; };
  createSimpleSubagentsExtension({
    createManager: () => manager as never,
    loadConfig: async () => ({ config: { confirmWrites: false, allowThinkingOverrides: false } }),
    discoverProfiles: async () => ({ agents: [], diagnostics: [] }),
  })(pi as never);

  await pi.emit("session_start", context(pi));
  await pi.emit("session_shutdown", context(pi));
  await pi.emit("session_shutdown", context(pi));

  assert.deepEqual(events, ["clear", "shutdown"]);
  assert.equal(manager.shutdownCalls, 1);
  assert.equal(manager.unsubscribeCalls, 1);
});
