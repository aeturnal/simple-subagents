import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { sanitizeTerminalText } from "./job-status.js";
import type { LaunchOptions } from "./launch-options.js";
import { CAPTURED_TEXT_MAX_BYTES, truncateUtf8 } from "./output.js";
import { getChildLaunchToolAllowlist } from "./profile-capabilities.js";
import {
  REPORT_DEDUPE_MAX_BYTES,
  REPORT_DEDUPE_MAX_ITEMS,
  REPORT_ID_MAX_BYTES,
  REPORT_MAX_BYTES,
  REPORT_RECORD_FIXED_BYTES,
  type AccessMode,
  type AgentProfile,
  type ReportKind,
  type SubagentReport,
  type TextTruncation,
  type UsageStats,
} from "./types.js";

const SESSION_READINESS_TIMEOUT_MS = 10_000;
const SESSION_CLOSE_GRACE_MS = 5_000;
const CHILD_SHUTDOWN_COMMAND = "simple-subagent-shutdown";
export const RESERVED_CHILD_SHUTDOWN_MESSAGE = "This message is reserved for internal use.";

/** Matches the command only where Pi would parse a leading slash command, with optional arguments. */
export const isReservedChildShutdownMessage = (message: string): boolean => {
  const trimmed = message.trimStart();
  const prefix = `/${CHILD_SHUTDOWN_COMMAND}`;
  if (!trimmed.startsWith(prefix)) return false;
  const next = trimmed[prefix.length];
  return next === undefined || /\s/u.test(next);
};

const SESSION_STDIN_FAILURE_MESSAGE = "Child Pi RPC stdin failed";
const SESSION_CHANNEL_FAILURE_MESSAGE = "Child Pi RPC channel failed";
/** Includes room for a 50 KiB assistant message, bounded diagnostic metadata, and its JSONL envelope. */
const RPC_WIRE_RECORD_MAX_BYTES = 128 * 1024;
const PENDING_STEER_MAX_ITEMS = 128;
const SAFE_TOOL_NAMES = new Set(["read", "grep", "find", "ls", "bash", "edit", "write", "subagent_report"]);
const CHILD_REPORTING_GUIDANCE = [
  "Child reporting protocol:",
  "- Use subagent_report with kind=progress only at meaningful milestones, not routine chatter.",
  "- When blocked, call subagent_report with kind=help_request alone, then stop/settle.",
  "- Do not combine a help_request with other tool calls.",
].join("\n");
let nextCommandId = 0;

const hashedReportId = (reportId: string): string =>
  `sha256:${createHash("sha256").update(reportId).digest("hex")}`;

const steerFingerprint = (text: string): string => createHash("sha256").update(text, "utf16le").digest("hex");

export const normalizeReportId = (reportId: string): string => {
  if (Buffer.byteLength(reportId, "utf8") > REPORT_ID_MAX_BYTES) return hashedReportId(reportId);
  const safe = sanitizeTerminalText(reportId).replace(/\s+/gu, " ").trim();
  return safe === reportId ? safe : hashedReportId(reportId);
};

export const reportRecordBytes = (report: SubagentReport): number =>
  Buffer.byteLength(report.sessionId, "utf8")
  + Buffer.byteLength(report.reportId, "utf8")
  + Buffer.byteLength(report.message, "utf8")
  + REPORT_RECORD_FIXED_BYTES;

/** Insertion-ordered recent IDs. Old IDs may be accepted again after either bound evicts them. */
export class BoundedReportIds {
  private readonly ids = new Map<string, number>();
  private bytes = 0;

  add(reportId: string): boolean {
    if (this.ids.has(reportId)) return false;
    const bytes = Buffer.byteLength(reportId, "utf8");
    while (
      this.ids.size >= REPORT_DEDUPE_MAX_ITEMS
      || this.bytes + bytes > REPORT_DEDUPE_MAX_BYTES
    ) {
      const oldest = this.ids.entries().next().value as [string, number] | undefined;
      if (!oldest) break;
      this.ids.delete(oldest[0]);
      this.bytes -= oldest[1];
    }
    this.ids.set(reportId, bytes);
    this.bytes += bytes;
    return true;
  }

  clear(): void {
    this.ids.clear();
    this.bytes = 0;
  }
}

type ChildCommand = "prompt" | "steer" | "abort";

interface PendingCommand {
  command: ChildCommand;
  startsNewGeneration?: boolean;
  timer: unknown;
  resolve: () => void;
  reject: (error: Error) => void;
}

interface StdoutParserState {
  decoder: StringDecoder;
  buffer: string;
  wireBytes: number;
  discardUntilLineFeed: boolean;
}

interface ParsedStdoutRecord {
  value?: unknown;
  malformed?: true;
}

interface AssistantOutputCapture {
  text: string;
  originalBytes: number;
  exhausted: boolean;
  previewPublished: boolean;
}

interface AssistantTelemetryCapture {
  usage: UsageStats;
  model?: string;
}

interface GenerationCapture {
  active: boolean;
  output: string;
  outputTruncation?: TextTruncation;
  stopReason?: string;
  errorMessage?: string;
  errorTruncation?: TextTruncation;
  malformedEventCount: number;
}

interface StderrCapture {
  text: string;
  originalBytes: number;
  truncation?: TextTruncation;
}

const emptyUsage = (): UsageStats => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 });

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

const asNumber = (value: unknown): number => typeof value === "number" ? value : 0;

const assistantModelIdentity = (assistant: Record<string, unknown>): string | undefined => {
  const provider = assistant.provider;
  const model = assistant.responseModel ?? assistant.model;
  if (typeof provider !== "string" || provider.length === 0 || typeof model !== "string" || model.length === 0) return undefined;

  // Incomplete records keep the last verified identity instead of coercing untrusted values.
  return `${provider}/${model}`;
};

const normalizeReport = (value: unknown): { kind: ReportKind; message: string } | undefined => {
  const payload = asRecord(value);
  if (!payload || Object.keys(payload).length !== 2) return undefined;
  if ((payload.kind !== "progress" && payload.kind !== "help_request") || typeof payload.message !== "string" || payload.message.length === 0) return undefined;

  return { kind: payload.kind, message: truncateUtf8(payload.message, REPORT_MAX_BYTES).text };
};

export interface SessionOpenOptions {
  cwd: string;
  profile: AgentProfile;
  accessMode: AccessMode;
  launchOptions: LaunchOptions;
}

export interface SessionExit {
  exitCode: number;
  signal?: NodeJS.Signals;
  expected: boolean;
  error?: string;
  errorTruncation?: TextTruncation;
  stderr: string;
  stderrTruncation?: TextTruncation;
}

export interface SessionResult {
  output: string;
  stderr: string;
  usage: UsageStats;
  model?: string;
  stopReason?: string;
  errorMessage?: string;
  errorTruncation?: TextTruncation;
  malformedEventCount: number;
  outputTruncation?: TextTruncation;
  stderrTruncation?: TextTruncation;
}

export type SessionEvent =
  | { type: "output"; text: string; truncation?: TextTruncation }
  | { type: "progress"; text: string; timestamp: number }
  | { type: "transcript_answer"; message: number; text: string; timestamp: number }
  | { type: "transcript_redirect"; text: string }
  | { type: "transcript_tool"; name: string; state: "started" | "finished" | "failed"; timestamp: number }
  | { type: "telemetry"; usage: UsageStats; model?: string }
  | { type: "report"; reportId: string; kind: ReportKind; message: string; timestamp: number }
  | { type: "settled"; result: SessionResult };

export interface RunningSubagentSession {
  prompt(message: string, startsNewGeneration?: boolean): Promise<void>;
  steer(message: string): Promise<void>;
  /** Invokes onAcknowledged synchronously when a successful abort response is handled. */
  abort(onAcknowledged?: () => void): Promise<void>;
  close(): Promise<void>;
  subscribe(listener: (event: SessionEvent) => void): () => void;
  readonly closed: Promise<SessionExit>;
}

export interface SessionRunner {
  open(options: SessionOpenOptions): Promise<RunningSubagentSession>;
}

/** Internal signal to lifecycle owners that a failed open still has a child awaiting close. */
export class TrackedSessionOpenError extends Error {
  override readonly name = "TrackedSessionOpenError";

  constructor(message: string, readonly processExit: Promise<void>) {
    super(message);
  }
}

/** Internal signal to lifecycle owners that command acceptance is unknown and the child is terminating. */
export class SessionChannelFailureError extends Error {
  override readonly name = "SessionChannelFailureError";

  constructor(kind: "command_timeout" | "stdin_failure") {
    super(kind === "stdin_failure" ? SESSION_STDIN_FAILURE_MESSAGE : SESSION_CHANNEL_FAILURE_MESSAGE);
  }
}

export interface SessionSpawnOptions {
  cwd: string;
  detached: boolean;
  shell: false;
  stdio: ["pipe", "pipe", "pipe"];
}

export interface SessionProcessStream {
  on(event: "data", listener: (data: Buffer) => void): unknown;
  removeListener(event: "data", listener: (data: Buffer) => void): unknown;
}

export interface SessionProcessInput {
  write(data: string, callback?: (error?: Error | null) => void): boolean;
  on(event: "error", listener: (error: Error) => void): unknown;
  removeListener(event: "error", listener: (error: Error) => void): unknown;
}

export interface SpawnedSessionProcess {
  readonly pid?: number;
  stdin: SessionProcessInput;
  stdout: SessionProcessStream;
  stderr: SessionProcessStream;
  on(event: "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  removeListener(event: "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  removeListener(event: "error", listener: (error: Error) => void): unknown;
  kill(signal: NodeJS.Signals): boolean;
}

export interface PiRpcSessionRunnerDependencies {
  spawnProcess?(command: string, args: readonly string[], options: SessionSpawnOptions): SpawnedSessionProcess;
  platform?: NodeJS.Platform;
  signalProcessTree?(target: number, signal: NodeJS.Signals): boolean | Promise<boolean>;
  setTimer?(callback: () => void, delay: number): unknown;
  clearTimer?(timer: unknown): void;
  fileExists?(path: string): boolean;
  now?(): number;
}

const defaultSpawnProcess = (command: string, args: readonly string[], options: SessionSpawnOptions): SpawnedSessionProcess =>
  spawn(command, args, options) as unknown as SpawnedSessionProcess;

const defaultSignalProcessTree = (
  platform: NodeJS.Platform,
  target: number,
  signal: NodeJS.Signals,
): boolean | Promise<boolean> => {
  if (platform !== "win32") {
    try {
      return process.kill(target, signal);
    } catch {
      return false;
    }
  }

  return new Promise<boolean>((resolve) => {
    let settled = false;
    const settle = (delivered: boolean) => {
      if (settled) return;
      settled = true;
      resolve(delivered);
    };
    try {
      const args = ["/PID", String(target), "/T"];
      if (signal === "SIGKILL") args.push("/F");
      const taskkill = spawn("taskkill", args, { shell: false, stdio: "ignore", windowsHide: true });
      taskkill.once("error", () => settle(false));
      taskkill.once("close", (code) => settle(code === 0));
    } catch {
      settle(false);
    }
  });
};

const getPiInvocation = (args: string[], fileExists: (path: string) => boolean): { command: string; args: string[] } => {
  const currentScript = process.argv[1];
  if (currentScript && !currentScript.startsWith("/$bunfs/root/") && fileExists(currentScript)) {
    return { command: process.execPath, args: [currentScript, ...args] };
  }

  const execName = basename(process.execPath).toLowerCase();
  if (!/^(node|bun)(\.exe)?$/.test(execName)) return { command: process.execPath, args };
  return { command: "pi", args };
};

const writePrompt = (profile: AgentProfile): { dir: string; path: string } => {
  let dir: string | undefined;
  try {
    dir = mkdtempSync(join(tmpdir(), "simple-subagents-"));
    const safeName = profile.name.replace(/[^\w.-]+/g, "_");
    const path = join(dir, `prompt-${safeName}.md`);
    writeFileSync(path, `${profile.systemPrompt}\n\n${CHILD_REPORTING_GUIDANCE}`, { encoding: "utf8", mode: 0o600 });
    return { dir, path };
  } catch (error) {
    if (dir) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Preserve the prompt creation error without exposing prompt data.
      }
    }
    throw error;
  }
};

export class PiRpcSessionRunner implements SessionRunner {
  private readonly dependencies: RpcChildDependencies;

  constructor(dependencies: PiRpcSessionRunnerDependencies = {}) {
    const platform = dependencies.platform ?? process.platform;
    this.dependencies = {
      platform,
      spawnProcess: dependencies.spawnProcess ?? defaultSpawnProcess,
      signalProcessTree: dependencies.signalProcessTree ?? ((target, signal) => defaultSignalProcessTree(platform, target, signal)),
      setTimer: dependencies.setTimer ?? ((callback, delay) => setTimeout(callback, delay)),
      clearTimer: dependencies.clearTimer ?? ((timer) => clearTimeout(timer as NodeJS.Timeout)),
      fileExists: dependencies.fileExists ?? existsSync,
      now: dependencies.now ?? Date.now,
    };
  }

  open(options: SessionOpenOptions): Promise<RunningSubagentSession> {
    const { modelArgument, thinkingArgument } = options.launchOptions;
    const args = ["--mode", "rpc", "--no-session", "--no-extensions", "--extension", fileURLToPath(new URL("./child-extension.ts", import.meta.url))];
    if (modelArgument) args.push("--model", modelArgument);
    if (thinkingArgument) args.push("--thinking", thinkingArgument);

    const tools = getChildLaunchToolAllowlist(options.profile, options.accessMode);
    args.push("--tools", tools.join(","));

    return new RpcChildLifetime(this.dependencies).open(options, args);
  }
}

type RpcChildDependencies = Required<PiRpcSessionRunnerDependencies>;

class RpcChildLifetime {
  private child?: SpawnedSessionProcess;
  private prompt?: ReturnType<typeof writePrompt>;
  private readinessTimer: unknown;
  private opening?: { resolve: (session: RunningSubagentSession) => void; reject: (error: Error) => void };
  private stdoutParser?: StdoutParserState = { decoder: new StringDecoder("utf8"), buffer: "", wireBytes: 0, discardUntilLineFeed: false };
  private readonly stdoutQueue: Buffer[] = [];
  private drainingStdout = false;
  private stderrDecoder?: StringDecoder = new StringDecoder("utf8");
  private stderrCapture: StderrCapture = { text: "", originalBytes: 0 };
  private readonly pendingCommands = new Map<string, PendingCommand>();
  private readonly pendingSteers = new Map<string, string>();
  private promptUser?: { id: string; started: boolean };
  private readonly subscribers = new Set<(event: SessionEvent) => void>();
  private outputCapture?: AssistantOutputCapture;
  private assistantMessage = 0;
  private assistantMessageOpen = false;
  private transcriptText = "";
  private transcriptExhausted = false;
  private telemetryCapture?: AssistantTelemetryCapture;
  private generationCapture?: GenerationCapture;
  private activeReasoning = false;
  private readonly reportedToolCallIds = new BoundedReportIds();
  private released = false;
  private exited = false;
  private processError?: ReturnType<typeof truncateUtf8>;
  private channelFailure?: SessionChannelFailureError;
  private closeTimer: unknown;
  private signalStep = 0;
  private expectedExit = false;
  private closePromise?: Promise<void>;
  private closeAttempt?: { resolve: () => void; reject: (error: Error) => void };
  private resolveClosed!: (exit: SessionExit) => void;
  private readonly closed = new Promise<SessionExit>((resolve) => { this.resolveClosed = resolve; });

  constructor(private readonly dependencies: RpcChildDependencies) {}

  open(options: SessionOpenOptions, args: readonly string[]): Promise<RunningSubagentSession> {
    return new Promise((resolve, reject) => {
      this.opening = { resolve, reject };
      try {
        this.prompt = writePrompt(options.profile);
        const invocation = getPiInvocation([...args, "--append-system-prompt", this.prompt.path], this.dependencies.fileExists);
        const child = this.child = this.dependencies.spawnProcess(invocation.command, invocation.args, {
          cwd: options.cwd,
          detached: this.dependencies.platform !== "win32",
          shell: false,
          stdio: ["pipe", "pipe", "pipe"],
        });
        child.on("close", this.onClose);
        child.on("error", this.onError);
        child.stdin.on("error", this.onStdinFailure);
        child.stdout.on("data", this.onStdout);
        child.stderr.on("data", this.onStderr);
        const timer = this.dependencies.setTimer(() => this.failOpen(new Error("Timed out waiting for child Pi RPC readiness")), SESSION_READINESS_TIMEOUT_MS);
        if (!this.opening) {
          this.dependencies.clearTimer(timer);
          return;
        }
        this.readinessTimer = timer;
        this.writeSessionInput(child, '{"id":"readiness","type":"get_state"}\n', () => this.failOpen(new Error(SESSION_STDIN_FAILURE_MESSAGE)));
      } catch (error) {
        this.failOpen(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private clearReadiness(): void {
    if (this.readinessTimer !== undefined) this.dependencies.clearTimer(this.readinessTimer);
    this.readinessTimer = undefined;
    const prompt = this.prompt;
    this.prompt = undefined;
    if (!prompt) return;
    try {
      rmSync(prompt.dir, { recursive: true, force: true });
    } catch {
      // Cleanup must not prevent readiness from settling.
    }
  }

  private failOpen(error: Error, spawnFailed = false): void {
    const opening = this.opening;
    if (!opening) return;
    this.opening = undefined;
    this.releaseResources(error);
    if (!this.child || this.exited || spawnFailed) {
      this.removeExitListeners();
      opening.reject(error);
    } else {
      opening.reject(new TrackedSessionOpenError(error.message, this.closed.then(() => {})));
      this.terminateTrackedProcess();
    }
  }

  private readonly onStdout = (data: Buffer): void => {
    if (!this.stdoutParser) return;
    this.stdoutQueue.push(data);
    if (this.drainingStdout) return;
    this.drainingStdout = true;
    try {
      let chunk: Buffer | undefined;
      while (this.stdoutParser && (chunk = this.stdoutQueue.shift())) {
        this.reduceStdout(this.parseStdout(this.stdoutParser, chunk));
      }
    } finally {
      this.drainingStdout = false;
    }
  };

  private reduceStdout(records: ParsedStdoutRecord[]): void {
    for (const record of records) {
      if (this.released) break;
      if (record.malformed) {
        this.incrementMalformedEventCount();
        continue;
      }
      const value = record.value;
      if (this.opening && isReadinessResponse(value)) {
        if (!isSuccessfulStateResponse(value)) {
          this.failOpen(new Error("Child Pi RPC readiness protocol failed"));
        } else {
          const opening = this.opening;
          this.opening = undefined;
          this.clearReadiness();
          this.resetCapture(false);
          opening.resolve(this.session());
        }
        continue;
      }
      if (this.opening) continue;
      this.handleCommandResponse(value);
      if (!this.released) this.reduceEvent(value);
    }
  }

  private readonly onStderr = (data: Buffer): void => {
    if (this.stderrDecoder) this.appendStderr(this.stderrDecoder.write(data), data.byteLength);
  };

  private appendStderr(text: string, sourceBytes: number): void {
    const capture = this.stderrCapture;
    capture.originalBytes += sourceBytes;
    const safeChunk = truncateUtf8(text, CAPTURED_TEXT_MAX_BYTES).text;
    capture.text = truncateUtf8(capture.text + safeChunk, CAPTURED_TEXT_MAX_BYTES).text;
    if (capture.originalBytes > CAPTURED_TEXT_MAX_BYTES) {
      capture.truncation = { originalBytes: capture.originalBytes, keptBytes: Buffer.byteLength(capture.text, "utf8") };
    }
  }

  private releaseResources(error: Error): void {
    if (this.released) return;
    this.released = true;
    this.stdoutParser = undefined;
    this.stdoutQueue.length = 0;
    this.stderrDecoder = undefined;
    this.stderrCapture = { text: "", originalBytes: 0 };
    this.processError = undefined;
    this.outputCapture = undefined;
    this.transcriptText = "";
    this.telemetryCapture = undefined;
    this.generationCapture = undefined;
    this.activeReasoning = false;
    this.reportedToolCallIds.clear();
    this.pendingSteers.clear();
    this.promptUser = undefined;
    this.subscribers.clear();
    this.clearReadiness();
    this.rejectPendingCommands(error);
    this.child?.stdout.removeListener("data", this.onStdout);
    this.child?.stderr.removeListener("data", this.onStderr);
  }

  private rejectPendingCommands(error: Error): void {
    const pending = [...this.pendingCommands.values()];
    this.pendingCommands.clear();
    for (const command of pending) {
      if (command.timer !== undefined) this.dependencies.clearTimer(command.timer);
      command.reject(error);
    }
  }

  private removeExitListeners(): void {
    this.child?.stdin.removeListener("error", this.onStdinFailure);
    this.child?.removeListener("close", this.onClose);
    this.child?.removeListener("error", this.onError);
  }

  private readonly onClose = (code: number | null, signal: NodeJS.Signals | null): void => {
    if (this.exited) return;
    this.exited = true;
    this.clearCloseTimer();
    this.removeExitListeners();
    const exitReason = signal ? `signal ${signal}` : `code ${code ?? 1}`;
    const unexpected = `Child Pi RPC process exited unexpectedly (${exitReason})`;
    if (this.opening) this.failOpen(new Error(unexpected));
    if (this.stderrDecoder) this.appendStderr(this.stderrDecoder.end(), 0);
    const stderr = this.stderrCapture;
    const error = this.expectedExit ? undefined : this.processError ?? truncateUtf8(this.channelFailure?.message ?? unexpected, CAPTURED_TEXT_MAX_BYTES);
    this.releaseResources(new Error(error?.text ?? "Child Pi RPC process exited during close"));
    this.child = undefined;
    this.resolveClosed({
      exitCode: code ?? 1,
      ...(signal ? { signal } : {}),
      expected: this.expectedExit,
      ...(error ? { error: error.text } : {}),
      ...(error?.truncation ? { errorTruncation: error.truncation } : {}),
      stderr: stderr.text,
      ...(stderr.truncation ? { stderrTruncation: stderr.truncation } : {}),
    });
    const attempt = this.closeAttempt;
    this.closeAttempt = undefined;
    attempt?.resolve();
  };

  private readonly onError = (error: Error): void => {
    if (this.opening) this.failOpen(new Error(`Child Pi RPC process failed: ${truncateUtf8(error.message, CAPTURED_TEXT_MAX_BYTES).text}`), true);
    else if (!this.released) this.processError ??= truncateUtf8(error.message, CAPTURED_TEXT_MAX_BYTES);
  };

  private readonly onStdinFailure = (): void => {
    if (this.opening) this.failOpen(new Error(SESSION_STDIN_FAILURE_MESSAGE));
    else if (!this.closePromise && !this.released) this.failChannel(new SessionChannelFailureError("stdin_failure"));
  };

  private readonly failChannel = (error: SessionChannelFailureError): void => {
    if (this.released || this.channelFailure) return;
    this.channelFailure = error;
    if (this.closePromise) this.rejectPendingCommands(error);
    else {
      this.releaseResources(error);
      this.terminateTrackedProcess();
    }
  };

  private clearCloseTimer(): void {
    if (this.closeTimer !== undefined) this.dependencies.clearTimer(this.closeTimer);
    this.closeTimer = undefined;
  }

  private schedule(callback: () => void): void {
    if (this.exited) return;
    this.clearCloseTimer();
    const step = this.signalStep;
    const timer = this.dependencies.setTimer(() => {
      if (!this.exited && step === this.signalStep) callback();
    }, SESSION_CLOSE_GRACE_MS);
    if (this.exited || step !== this.signalStep) this.dependencies.clearTimer(timer);
    else this.closeTimer = timer;
  }

  private terminateTrackedProcess(): void {
    this.sendSignal("SIGTERM", false);
    this.schedule(() => this.sendSignal("SIGKILL", false));
  }

  private failCloseAttempt(error: Error): void {
    const attempt = this.closeAttempt;
    if (!attempt || this.exited) return;
    this.closeAttempt = undefined;
    ++this.signalStep;
    this.clearCloseTimer();
    this.releaseResources(error);
    attempt.reject(error);
  }

  private sendSignal(signal: NodeJS.Signals, explicit: boolean): void {
    const child = this.child;
    if (!child || this.exited) return;
    const step = ++this.signalStep;
    const isCurrent = () => !this.exited && step === this.signalStep;
    const complete = (delivered: boolean) => {
      if (explicit && isCurrent() && !delivered) this.failCloseAttempt(new Error(`Failed to send ${signal} to child Pi RPC process`));
    };
    const delivered = this.signalSessionProcess(child, signal, isCurrent);
    if (typeof delivered === "boolean") complete(delivered);
    else void delivered.then(complete, () => complete(false));
  }

  private readonly close = (): Promise<void> => {
    if (this.closePromise) return this.closePromise;
    if (this.exited) return this.closePromise = Promise.resolve();
    this.closePromise = new Promise<void>((resolve, reject) => {
      this.closeAttempt = { resolve, reject };
    });
    if (!this.channelFailure && this.child) {
      this.expectedExit = true;
      this.sendInternalShutdown(this.child, this.onStdinFailure);
      this.schedule(() => {
        this.sendSignal("SIGTERM", true);
        if (this.closeAttempt) this.schedule(() => {
          this.sendSignal("SIGKILL", true);
          if (this.closeAttempt) this.schedule(() => this.failCloseAttempt(new Error("Child Pi RPC process did not exit after SIGKILL")));
        });
      });
    }
    return this.closePromise;
  };

  private session(): RunningSubagentSession {
    const send = (command: ChildCommand, message?: string, startsNewGeneration?: boolean, onAcknowledged?: () => void) => {
      if (this.channelFailure) return Promise.reject(this.channelFailure);
      if (!this.child || this.released) return Promise.reject(new Error("Child Pi RPC process has exited"));
      return this.sendCommand(this.child, command, this.onStdinFailure, this.failChannel, message, startsNewGeneration, onAcknowledged);
    };
    const rejectReservedMessage = () => Promise.reject(new Error(RESERVED_CHILD_SHUTDOWN_MESSAGE));
    return {
      prompt: (message, startsNewGeneration = true) =>
        isReservedChildShutdownMessage(message) ? rejectReservedMessage() : send("prompt", message, startsNewGeneration),
      steer: (message) => isReservedChildShutdownMessage(message) ? rejectReservedMessage() : send("steer", message),
      abort: (onAcknowledged) => send("abort", undefined, undefined, onAcknowledged),
      close: this.close,
      subscribe: (listener) => {
        if (this.released) return () => {};
        this.subscribers.add(listener);
        return () => this.subscribers.delete(listener);
      },
      closed: this.closed,
    };
  }

  private resetCapture(active: boolean): void {
    this.generationCapture = { active, output: "", malformedEventCount: 0 };
    this.outputCapture = { text: "", originalBytes: 0, exhausted: false, previewPublished: false };
    this.telemetryCapture = { usage: emptyUsage() };
    this.activeReasoning = false;
  }

  private beginPrompt(startsNewGeneration: boolean): void {
    if (!this.generationCapture || this.generationCapture.active) return;
    this.resetCapture(true);
    if (startsNewGeneration) this.reportedToolCallIds.clear();
    this.stderrCapture = { text: "", originalBytes: 0 };
  }

  private signalSessionProcess(child: SpawnedSessionProcess, signal: NodeJS.Signals, isCurrent: () => boolean): boolean | Promise<boolean> {
    const signalChild = (): boolean => {
      if (!isCurrent()) return false;
      try {
        return child.kill(signal);
      } catch {
        return false;
      }
    };
    const pid = child.pid;
    if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 0) return signalChild();

    const target = this.dependencies.platform === "win32" ? pid : -pid;
    try {
      const treeDelivery = this.dependencies.signalProcessTree(target, signal);
      if (typeof treeDelivery === "boolean") return treeDelivery || signalChild();
      return treeDelivery.then(
        (delivered) => delivered || signalChild(),
        () => signalChild(),
      );
    } catch {
      return signalChild();
    }
  }

  private writeSessionInput(child: SpawnedSessionProcess, data: string, onFailure: () => void): void {
    let failed = false;
    const fail = () => {
      if (failed) return;
      failed = true;
      onFailure();
    };
    try {
      child.stdin.write(data, (error) => {
        if (error) fail();
      });
    } catch {
      fail();
    }
  }

  private incrementMalformedEventCount(): void {
    const generation = this.generationCapture;
    if (generation?.active) generation.malformedEventCount += 1;
  }

  private settleGeneration(): void {
    const generation = this.generationCapture;
    const telemetry = this.telemetryCapture;
    if (!generation?.active || !telemetry) return;

    const stderr = this.stderrCapture;
    const result: SessionResult = {
      output: generation.output,
      stderr: stderr.text,
      usage: { ...telemetry.usage },
      model: telemetry.model,
      stopReason: generation.stopReason,
      errorMessage: generation.errorMessage,
      errorTruncation: generation.errorTruncation,
      malformedEventCount: generation.malformedEventCount,
      outputTruncation: generation.outputTruncation,
      stderrTruncation: stderr.truncation,
    };
    generation.active = false;
    this.emit({ type: "settled", result });
  }

  private observeUserMessage(message: Record<string, unknown>): void {
    const prompt = this.promptUser;
    if (!prompt) return;
    // Pi emits the explicit prompt before draining its steer queue, even if the texts are identical.
    if (!prompt.started) {
      prompt.started = true;
      return;
    }
    if (!this.pendingSteers.size || !Array.isArray(message.content) || message.content.length !== 1) return;
    const content = asRecord(message.content[0]);
    if (content?.type !== "text" || typeof content.text !== "string") return;
    // Pi's user message has no command id; only project an exact match to a submitted steer.
    const fingerprint = steerFingerprint(content.text);
    for (const [id, expected] of this.pendingSteers) {
      if (expected !== fingerprint) continue;
      this.pendingSteers.delete(id);
      this.emit({ type: "transcript_redirect", text: content.text });
      return;
    }
  }

  private reduceEvent(value: unknown): void {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return;
    const event = value as Record<string, unknown>;
    const capture = this.outputCapture;
    if (!capture) return;

    if (event.type === "agent_settled") {
      this.promptUser = undefined;
      // RPC abort does not clear Pi's steer queue; a later prompt may receive it.
      this.settleGeneration();
      return;
    }

    const message = asRecord(event.message);
    // An assistant message proves Pi is past the explicit prompt, even if its expanded records exceeded the wire cap.
    if (this.promptUser && message?.role === "assistant"
      && (event.type === "message_start" || event.type === "message_update" || event.type === "message_end")) {
      this.promptUser.started = true;
    }

    if (event.type === "message_start") {
      if (message?.role === "user") this.observeUserMessage(message);
      if (message?.role === "assistant") {
        if (this.assistantMessageOpen) {
          this.assistantMessage += 1;
          this.transcriptText = "";
          this.transcriptExhausted = false;
          Object.assign(capture, { text: "", originalBytes: 0, exhausted: false, previewPublished: false });
        }
        this.assistantMessageOpen = true;
      }
      return;
    }

    if (event.type === "message_update") {
      const assistantEvent = event.assistantMessageEvent;
      if (assistantEvent === null || typeof assistantEvent !== "object" || Array.isArray(assistantEvent)) return;
      const deltaEvent = assistantEvent as Record<string, unknown>;
      this.assistantMessageOpen = true;
      if (deltaEvent.type === "thinking_start") {
        this.activeReasoning = true;
        this.emitProgress("Model reasoning");
        return;
      }
      if (deltaEvent.type === "thinking_delta") {
        if (!this.activeReasoning) {
          this.activeReasoning = true;
          this.emitProgress("Model reasoning");
        }
        return;
      }
      if (deltaEvent.type === "thinking_end") {
        this.activeReasoning = false;
        return;
      }
      if (deltaEvent.type !== "text_delta" || typeof deltaEvent.delta !== "string") return;

      capture.originalBytes += Buffer.byteLength(deltaEvent.delta, "utf8");
      if (!capture.exhausted) {
        const captured = truncateUtf8(capture.text + deltaEvent.delta, CAPTURED_TEXT_MAX_BYTES);
        capture.text = captured.text;
        capture.exhausted = captured.truncation !== undefined;
      }
      capture.previewPublished = true;
      if (!this.transcriptExhausted) {
        const transcript = truncateUtf8(this.transcriptText + deltaEvent.delta, CAPTURED_TEXT_MAX_BYTES);
        this.transcriptText = transcript.text;
        this.transcriptExhausted = transcript.truncation !== undefined;
      }
      this.emitOutput(capture.text, capture.originalBytes);
      if (this.transcriptText) this.emit({ type: "transcript_answer", message: this.assistantMessage, text: this.transcriptText, timestamp: this.dependencies.now() });
      return;
    }

    if (event.type === "tool_execution_start" || event.type === "tool_execution_update" || event.type === "tool_execution_end") {
      if (event.type === "tool_execution_start" && event.toolName === "subagent_report" && typeof event.toolCallId === "string" && event.toolCallId.length > 0) {
        const report = normalizeReport(event.args);
        const reportedToolCallIds = this.reportedToolCallIds;
        if (report) {
          const reportId = normalizeReportId(event.toolCallId);
          if (reportedToolCallIds.add(reportId)) {
            this.emit({ type: "report", reportId, ...report, timestamp: this.dependencies.now() });
          }
        }
      }
      if (this.released) return;
      const toolName = typeof event.toolName === "string" && SAFE_TOOL_NAMES.has(event.toolName) ? event.toolName : "tool";
      let action: "Started" | "Updated" | "Completed";
      if (event.type === "tool_execution_start") {
        action = "Started";
      } else if (event.type === "tool_execution_update") {
        action = "Updated";
      } else {
        action = "Completed";
      }
      this.emitProgress(`${action} ${toolName}`);
      if (event.type !== "tool_execution_update") {
        const state = event.type === "tool_execution_start" ? "started" : event.isError === true ? "failed" : "finished";
        this.emit({ type: "transcript_tool", name: toolName, state, timestamp: this.dependencies.now() });
      }
      return;
    }

    if (event.type !== "message_end" || message?.role !== "assistant") return;
    const assistant = message;
    this.activeReasoning = false;
    this.emitTelemetry(assistant);
    if (this.released) return;
    const generation = this.generationCapture;
    if (generation?.active) {
      generation.stopReason = typeof assistant.stopReason === "string" ? assistant.stopReason : generation.stopReason;
      generation.errorMessage = undefined;
      generation.errorTruncation = undefined;
      if (typeof assistant.errorMessage === "string") {
        const error = truncateUtf8(assistant.errorMessage, CAPTURED_TEXT_MAX_BYTES);
        generation.errorMessage = error.text;
        generation.errorTruncation = error.truncation;
      }
    }
    if (!Array.isArray(assistant.content)) {
      this.assistantMessage += 1;
      this.assistantMessageOpen = false;
      this.transcriptText = "";
      this.transcriptExhausted = false;
      Object.assign(capture, { text: "", originalBytes: 0, exhausted: false, previewPublished: false });
      return;
    }

    const textParts: string[] = [];
    for (const part of assistant.content) {
      if (part === null || typeof part !== "object" || Array.isArray(part)) continue;
      const content = part as Record<string, unknown>;
      if (content.type === "text" && typeof content.text === "string") textParts.push(content.text);
    }
    if (textParts.length > 0 || capture.previewPublished) {
      const text = textParts.join("");
      const captured = truncateUtf8(text, CAPTURED_TEXT_MAX_BYTES);
      if (generation?.active && textParts.length > 0) {
        generation.output = captured.text;
        generation.outputTruncation = captured.truncation;
      }
      this.emitOutput(captured.text, Buffer.byteLength(text, "utf8"));
      if (captured.text) this.emit({ type: "transcript_answer", message: this.assistantMessage, text: captured.text, timestamp: this.dependencies.now() });
    }
    this.assistantMessage += 1;
    this.assistantMessageOpen = false;
    this.transcriptText = "";
    this.transcriptExhausted = false;
    capture.text = "";
    capture.originalBytes = 0;
    capture.exhausted = false;
    capture.previewPublished = false;
  }

  private emitTelemetry(assistant: Record<string, unknown>): void {
    const capture = this.telemetryCapture;
    if (!capture) return;

    capture.usage.turns += 1;
    const usage = asRecord(assistant.usage);
    if (usage) {
      capture.usage.input += asNumber(usage.input);
      capture.usage.output += asNumber(usage.output);
      capture.usage.cacheRead += asNumber(usage.cacheRead);
      capture.usage.cacheWrite += asNumber(usage.cacheWrite);
      const cost = asRecord(usage.cost);
      capture.usage.cost += cost ? asNumber(cost.total) : asNumber(usage.cost);
    }
    const modelIdentity = assistantModelIdentity(assistant);
    if (modelIdentity !== undefined) capture.model = modelIdentity;

    this.emit({
      type: "telemetry",
      usage: { ...capture.usage },
      ...(capture.model === undefined ? {} : { model: capture.model }),
    });
  }

  private emitOutput(text: string, originalBytes: number): void {
    const keptBytes = Buffer.byteLength(text, "utf8");
    this.emit({
      type: "output",
      text,
      ...(originalBytes > keptBytes ? { truncation: { originalBytes, keptBytes } } : {}),
    });
  }

  private emitProgress(text: string): void {
    this.emit({ type: "progress", text, timestamp: this.dependencies.now() });
  }

  private emit(event: SessionEvent): void {
    for (const listener of this.subscribers) {
      try {
        listener(event);
      } catch {
        // Subscriber failures must not disrupt RPC parsing or other subscribers.
      }
    }
  }

  /** Bypasses public prompt validation because this command is owned by the session lifecycle. */
  private sendInternalShutdown(child: SpawnedSessionProcess, onStdinFailure: () => void): void {
    this.writeSessionInput(child, `${JSON.stringify({
      id: `prompt-${++nextCommandId}`,
      type: "prompt",
      message: `/${CHILD_SHUTDOWN_COMMAND}`,
    })}\n`, onStdinFailure);
  }

  private sendCommand(
    child: SpawnedSessionProcess,
    command: ChildCommand,
    onStdinFailure: () => void,
    onChannelFailure: (error: SessionChannelFailureError) => void,
    message?: string,
    startsNewGeneration?: boolean,
    onAcknowledged?: () => void,
  ): Promise<void> {
    const id = `${command}-${++nextCommandId}`;
    const pendingCommands = this.pendingCommands;
    const commands = pendingCommands;
    return new Promise<void>((resolve, reject) => {
      const accept = () => {
        try {
          resolve(onAcknowledged?.());
        } catch (error) {
          reject(error);
        }
      };
      const pending: PendingCommand = { command, startsNewGeneration, timer: undefined, resolve: accept, reject };
      commands.set(id, pending);
      const timer = this.dependencies.setTimer(() => {
        if (!commands.has(id)) return;
        onChannelFailure(new SessionChannelFailureError("command_timeout"));
      }, SESSION_READINESS_TIMEOUT_MS);
      if (!commands.has(id)) {
        this.dependencies.clearTimer(timer);
        return;
      }
      pending.timer = timer;
      if (command === "prompt") this.promptUser = { id, started: false };
      if (command === "steer" && message !== undefined) {
        // ponytail: keep only recent fingerprints; exact attribution beyond this bound needs Pi delivery IDs.
        this.pendingSteers.set(id, steerFingerprint(message));
        if (this.pendingSteers.size > PENDING_STEER_MAX_ITEMS) this.pendingSteers.delete(this.pendingSteers.keys().next().value!);
      }
      this.writeSessionInput(
        child,
        `${JSON.stringify({ id, type: command, ...(message === undefined ? {} : { message }) })}\n`,
        onStdinFailure,
      );
    });
  }

  private parseStdout(parser: StdoutParserState, data: Buffer): ParsedStdoutRecord[] {
    const records: ParsedStdoutRecord[] = [];
    let offset = 0;
    for (;;) {
      if (offset >= data.length) return records;
      if (parser.discardUntilLineFeed) {
        const lineFeed = data.indexOf(0x0a, offset);
        if (lineFeed < 0) return records;
        parser.discardUntilLineFeed = false;
        parser.decoder = new StringDecoder("utf8");
        offset = lineFeed + 1;
        continue;
      }

      const lineFeed = data.indexOf(0x0a, offset);
      const end = lineFeed < 0 ? data.length : lineFeed;
      const chunk = data.subarray(offset, end);
      if (parser.wireBytes + chunk.byteLength > RPC_WIRE_RECORD_MAX_BYTES) {
        // Never decode or parse oversized raw records, including complete records in one chunk.
        parser.buffer = "";
        parser.wireBytes = 0;
        parser.decoder = new StringDecoder("utf8");
        records.push({ malformed: true });
        if (lineFeed < 0) {
          parser.discardUntilLineFeed = true;
          return records;
        }
        offset = lineFeed + 1;
        continue;
      }

      parser.buffer += parser.decoder.write(chunk);
      parser.wireBytes += chunk.byteLength;
      if (lineFeed < 0) return records;

      const rawLine = parser.buffer + parser.decoder.end();
      parser.buffer = "";
      parser.wireBytes = 0;
      parser.decoder = new StringDecoder("utf8");
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      if (line.trim()) {
        try {
          records.push({ value: JSON.parse(line) as unknown });
        } catch {
          // Malformed output is discarded and never retained.
          records.push({ malformed: true });
        }
      }
      offset = lineFeed + 1;
    }
  }

  private handleCommandResponse(value: unknown): void {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return;
    const response = value as Record<string, unknown>;
    if (response.type !== "response" || typeof response.id !== "string" || typeof response.command !== "string" || typeof response.success !== "boolean") return;

    const pendingCommands = this.pendingCommands;
    const pending = pendingCommands.get(response.id);
    if (!pending || pending.command !== response.command) return;
    pendingCommands.delete(response.id);
    if (pending.timer !== undefined) this.dependencies.clearTimer(pending.timer);
    if (pending.command === "steer" && (!response.success || asRecord(response.data)?.disposition === "handled")) {
      this.pendingSteers.delete(response.id);
    }
    if (response.success) {
      if (pending.command === "prompt") {
        this.beginPrompt(pending.startsNewGeneration !== false);
      }
      pending.resolve();
    } else {
      if (this.promptUser?.id === response.id) this.promptUser = undefined;
      pending.reject(new Error(`Child rejected ${pending.command} command`));
    }
  }
}

const isReadinessResponse = (value: unknown): boolean => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  return (value as Record<string, unknown>).id === "readiness";
};

const isSuccessfulStateResponse = (value: unknown): boolean => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const response = value as Record<string, unknown>;
  return response.id === "readiness"
    && response.type === "response"
    && response.command === "get_state"
    && response.success === true;
};
