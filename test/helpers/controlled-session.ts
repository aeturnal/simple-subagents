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

interface DeferredOpen {
  resolve: (session: ControlledSession) => void;
  reject: (error: Error) => void;
}

export class ControlledSessionRunner implements SessionRunner {
  readonly openCalls: SessionOpenOptions[] = [];
  readonly sessions: ControlledSession[] = [];
  private readonly openFailures: Error[] = [];
  private readonly deferredOpens: Array<DeferredOpen | undefined> = [];
  private readonly deferOpens: boolean;

  constructor(options: { deferOpens?: boolean } = {}) {
    this.deferOpens = options.deferOpens ?? false;
  }

  failNextOpen(error: Error): void {
    this.openFailures.push(error);
  }

  resolveOpen(index: number): ControlledSession {
    const deferred = this.takeDeferredOpen(index);
    const session = new ControlledSession();
    this.sessions.push(session);
    deferred.resolve(session);
    return session;
  }

  rejectOpen(index: number, error: Error): void {
    this.takeDeferredOpen(index).reject(error);
  }

  open(options: SessionOpenOptions): Promise<RunningSubagentSession> {
    const index = this.openCalls.push(structuredClone(options)) - 1;
    const error = this.openFailures.shift();
    if (error) return Promise.reject(error);

    if (!this.deferOpens) {
      const session = new ControlledSession();
      this.sessions.push(session);
      return Promise.resolve(session);
    }

    return new Promise<RunningSubagentSession>((resolve, reject) => {
      this.deferredOpens[index] = { resolve, reject };
    });
  }

  private takeDeferredOpen(index: number): DeferredOpen {
    const deferred = this.deferredOpens[index];
    if (!deferred) throw new Error(`No deferred open at index ${index}`);
    this.deferredOpens[index] = undefined;
    return deferred;
  }
}
