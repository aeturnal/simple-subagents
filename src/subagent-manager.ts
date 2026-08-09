import { resolveLaunchOptions, type LaunchDefaults, type LaunchOptions } from "./launch-options.js";
import type { RunningSubagentSession, SessionEvent, SessionRunner } from "./session-runner.js";
import type { AgentProfile, JobRequest, SubagentSession } from "./types.js";

const MAX_OPEN_SESSIONS = 8;

interface InternalSession {
  session: SubagentSession;
  launchOptions: LaunchOptions;
  running?: RunningSubagentSession;
}

export class SubagentManager {
  private readonly runner: SessionRunner;
  private readonly now: () => number;
  private readonly sessions = new Map<string, InternalSession>();
  private readonly subscribers = new Set<(sessions: readonly SubagentSession[]) => void>();
  private readonly readyQueue: string[] = [];
  private readonly activeIds = new Set<string>();
  private nextId = 1;
  private nextReadyId = 1;
  private pumping = false;

  constructor(options: { runner: SessionRunner; now?: () => number }) {
    this.runner = options.runner;
    this.now = options.now ?? Date.now;
  }

  async enqueue(
    requests: JobRequest[],
    profiles: ReadonlyMap<string, AgentProfile>,
    defaults: LaunchDefaults & { cwd: string },
  ): Promise<SubagentSession[]> {
    if (requests.length === 0) throw new Error("Enqueue requires at least one session");

    const selected = requests.map((request) => {
      const profile = profiles.get(request.agent);
      if (!profile) throw new Error(`Unknown agent profile: ${request.agent}`);
      const launchOptions = resolveLaunchOptions(request, profile, defaults);
      return { request, profile, launchOptions };
    });
    const diagnostic = selected.flatMap((entry) => entry.launchOptions.diagnostics)[0];
    if (diagnostic) throw new Error(diagnostic);

    if (this.openCapacity() + selected.length > MAX_OPEN_SESSIONS) {
      throw new Error("Enqueue would exceed the limit of eight open sessions");
    }

    const createdAt = this.now();
    const added = selected.map(({ request, profile, launchOptions }) => {
      const session: SubagentSession = {
        id: `job-${this.nextId++}`,
        request: structuredClone(request),
        profile: structuredClone(profile),
        state: "opening",
        createdAt,
        generation: {
          number: 1,
          state: "queued",
          resultState: "none",
          createdAt,
        },
        launchModel: launchOptions.launchModel,
        launchThinkingLevel: launchOptions.launchThinkingLevel,
        launchThinkingSource: launchOptions.launchThinkingSource,
      };
      const entry: InternalSession = { session, launchOptions: structuredClone(launchOptions) };
      this.sessions.set(session.id, entry);
      return entry;
    });

    this.notify();
    await Promise.all(added.map((entry) => this.open(entry, defaults)));
    return added.map((entry) => this.snapshot(entry.session));
  }

  list(): readonly SubagentSession[] {
    return [...this.sessions.values()].map((entry) => this.snapshot(entry.session));
  }

  get(id: string): SubagentSession | undefined {
    const entry = this.sessions.get(id);
    return entry ? this.snapshot(entry.session) : undefined;
  }

  subscribe(listener: (sessions: readonly SubagentSession[]) => void): () => void {
    this.subscribers.add(listener);
    try {
      listener(this.list());
    } catch {
      // A listener cannot disrupt the manager.
    }
    return () => this.subscribers.delete(listener);
  }

  private async open(entry: InternalSession, defaults: LaunchDefaults & { cwd: string }): Promise<void> {
    try {
      entry.running = await this.runner.open({
        cwd: entry.session.request.cwd ?? defaults.cwd,
        profile: structuredClone(entry.session.profile),
        accessMode: entry.session.request.writeAccess ? "write" : "read-only",
        launchOptions: structuredClone(entry.launchOptions),
      });
      entry.running.subscribe((event) => this.handleEvent(entry, event));
      entry.session.state = "open";
      entry.session.openedAt = this.now();
    } catch (error) {
      entry.session.state = "failed";
      entry.session.failedAt = this.now();
      entry.session.generation.state = "failed";
      entry.session.errorMessage = error instanceof Error ? error.message : String(error);
    }
    this.pump();
    this.notify();
  }

  private pump(): void {
    if (this.pumping) return;
    this.pumping = true;
    try {
      this.moveOpenedSessionsToReadyQueue();
      while (this.activeIds.size < 4) {
        const id = this.readyQueue[0];
        if (!id) return;
        const entry = this.sessions.get(id);
        if (!entry || entry.session.state === "failed") {
          this.readyQueue.shift();
          continue;
        }
        if (entry.session.state !== "open" || !entry.running) return;

        this.readyQueue.shift();
        this.activeIds.add(id);
        void this.promptGeneration(entry);
      }
    } finally {
      this.pumping = false;
    }
  }

  private async promptGeneration(entry: InternalSession): Promise<void> {
    const { session, running } = entry;
    try {
      await running?.prompt(session.request.task);
      if (!this.activeIds.has(session.id) || session.generation.state !== "queued") return;
      session.generation.state = "running";
      session.generation.startedAt = this.now();
      this.notify();
    } catch (error) {
      if (!this.activeIds.delete(session.id)) return;
      session.state = "failed";
      session.failedAt = this.now();
      session.generation.state = "failed";
      session.errorMessage = error instanceof Error ? error.message : String(error);
      this.pump();
      this.notify();
    }
  }

  private handleEvent(entry: InternalSession, event: SessionEvent): void {
    if (event.type !== "settled" || !this.activeIds.delete(entry.session.id)) return;

    entry.session.generation.state = "completed";
    entry.session.generation.resultState = "ready";
    entry.session.generation.finishedAt = this.now();
    this.pump();
    this.notify();
  }

  private moveOpenedSessionsToReadyQueue(): void {
    for (;;) {
      const entry = this.sessions.get(`job-${this.nextReadyId}`);
      if (!entry || entry.session.state === "opening") return;
      this.nextReadyId += 1;
      if (entry.session.state === "open") this.readyQueue.push(entry.session.id);
    }
  }

  private openCapacity(): number {
    let count = 0;
    for (const { session } of this.sessions.values()) {
      if (session.state === "opening" || session.state === "open" || session.state === "closing") count += 1;
    }
    return count;
  }

  private notify(): void {
    for (const listener of this.subscribers) {
      try {
        listener(this.list());
      } catch {
        // A listener cannot disrupt the manager or later listeners.
      }
    }
  }

  private snapshot(session: SubagentSession): SubagentSession {
    return structuredClone(session);
  }
}
