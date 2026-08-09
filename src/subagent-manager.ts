import { resolveLaunchOptions, type LaunchDefaults, type LaunchOptions } from "./launch-options.js";
import type { RunningSubagentSession, SessionRunner } from "./session-runner.js";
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
  private nextId = 1;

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
      entry.session.state = "open";
      entry.session.openedAt = this.now();
    } catch (error) {
      entry.session.state = "failed";
      entry.session.failedAt = this.now();
      entry.session.generation.state = "failed";
      entry.session.errorMessage = error instanceof Error ? error.message : String(error);
    }
    this.notify();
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
