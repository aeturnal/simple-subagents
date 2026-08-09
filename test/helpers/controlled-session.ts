import type {
  RunningSubagentSession,
  SessionEvent,
  SessionExit,
  SessionOpenOptions,
  SessionRunner,
} from "../../src/session-runner.ts";

export class ControlledSession implements RunningSubagentSession {
  readonly prompts: string[] = [];
  readonly steers: string[] = [];
  abortCalls = 0;
  closeCalls = 0;
  private readonly listeners = new Set<(event: SessionEvent) => void>();
  private resolveClosed!: (exit: SessionExit) => void;
  readonly closed = new Promise<SessionExit>((resolve) => {
    this.resolveClosed = resolve;
  });

  async prompt(message: string): Promise<void> {
    this.prompts.push(message);
  }

  async steer(message: string): Promise<void> {
    this.steers.push(message);
  }

  async abort(): Promise<void> {
    this.abortCalls += 1;
  }

  async close(): Promise<void> {
    this.closeCalls += 1;
    this.exit({ exitCode: 0, expected: true, stderr: "" });
  }

  subscribe(listener: (event: SessionEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(event: SessionEvent): void {
    for (const listener of this.listeners) listener(structuredClone(event));
  }

  exit(exit: SessionExit): void {
    this.resolveClosed(structuredClone(exit));
  }
}

export class ControlledSessionRunner implements SessionRunner {
  readonly openCalls: SessionOpenOptions[] = [];
  readonly sessions: ControlledSession[] = [];
  private readonly openFailures: Error[] = [];

  failNextOpen(error: Error): void {
    this.openFailures.push(error);
  }

  async open(options: SessionOpenOptions): Promise<RunningSubagentSession> {
    this.openCalls.push(structuredClone(options));
    const error = this.openFailures.shift();
    if (error) throw error;

    const session = new ControlledSession();
    this.sessions.push(session);
    return session;
  }
}
