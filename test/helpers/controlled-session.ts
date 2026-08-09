import type {
  RunningSubagentSession,
  SessionEvent,
  SessionExit,
  SessionOpenOptions,
  SessionResult,
  SessionRunner,
} from "../../src/session-runner.ts";

export class ControlledSession implements RunningSubagentSession {
  readonly prompts: string[] = [];

  constructor(
    private readonly settleOnPrompt?: SessionResult,
    private readonly rejectAbortOnExit = false,
    private readonly closeThrows?: Error,
    private readonly closeRejects?: Error,
  ) {}
  readonly steers: string[] = [];
  abortCalls = 0;
  closeCalls = 0;
  private readonly listeners = new Set<(event: SessionEvent) => void>();
  private resolveClosed!: (exit: SessionExit) => void;
  private rejectClosed!: (error: Error) => void;
  private rejectAbort?: (error: Error) => void;
  readonly closed = new Promise<SessionExit>((resolve, reject) => {
    this.resolveClosed = resolve;
    this.rejectClosed = reject;
  });

  async prompt(message: string): Promise<void> {
    this.prompts.push(message);
    if (this.settleOnPrompt) this.emitUncloned({ type: "settled", result: this.settleOnPrompt });
  }

  async steer(message: string): Promise<void> {
    this.steers.push(message);
  }

  abort(): Promise<void> {
    this.abortCalls += 1;
    if (!this.rejectAbortOnExit) return Promise.resolve();
    return new Promise<void>((_resolve, reject) => {
      this.rejectAbort = reject;
    });
  }

  close(): Promise<void> {
    this.closeCalls += 1;
    if (this.closeThrows) throw this.closeThrows;
    if (this.closeRejects) return Promise.reject(this.closeRejects);
    this.exit({ exitCode: 0, expected: true, stderr: "" });
    return Promise.resolve();
  }

  subscribe(listener: (event: SessionEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(event: SessionEvent): void {
    this.emitUncloned(structuredClone(event));
  }

  // This test-only path checks that consumers retain event payloads independently.
  emitUncloned(event: SessionEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  exit(exit: SessionExit): void {
    this.rejectAbort?.(new Error("Child exited before abort response"));
    this.resolveClosed(structuredClone(exit));
  }

  failClosed(error: Error): void {
    this.rejectClosed(error);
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
  private readonly settleOnPrompt?: SessionResult;
  private readonly rejectAbortOnExit: boolean;
  private readonly closeThrows?: Error;
  private readonly closeRejects?: Error;

  constructor(options: {
    deferOpens?: boolean;
    settleOnPrompt?: SessionResult;
    rejectAbortOnExit?: boolean;
    closeThrows?: Error;
    closeRejects?: Error;
  } = {}) {
    this.deferOpens = options.deferOpens ?? false;
    this.settleOnPrompt = options.settleOnPrompt;
    this.rejectAbortOnExit = options.rejectAbortOnExit ?? false;
    this.closeThrows = options.closeThrows;
    this.closeRejects = options.closeRejects;
  }

  failNextOpen(error: Error): void {
    this.openFailures.push(error);
  }

  resolveOpen(index: number): ControlledSession {
    const deferred = this.takeDeferredOpen(index);
    const session = new ControlledSession(this.settleOnPrompt, this.rejectAbortOnExit, this.closeThrows, this.closeRejects);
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
      const session = new ControlledSession(this.settleOnPrompt, this.rejectAbortOnExit, this.closeThrows, this.closeRejects);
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
