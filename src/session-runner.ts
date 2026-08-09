import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { LaunchOptions } from "./launch-options.js";
import { getChildLaunchToolAllowlist } from "./profile-capabilities.js";
import type { AccessMode, AgentProfile, ReportKind, TextTruncation, UsageStats } from "./types.js";

const SESSION_READINESS_TIMEOUT_MS = 10_000;
const SESSION_CLOSE_GRACE_MS = 5_000;
const CHILD_SHUTDOWN_COMMAND = "simple-subagent-shutdown";
let nextCommandId = 0;

type ChildCommand = "prompt" | "steer" | "abort";

interface PendingCommand {
  command: ChildCommand;
  timer: unknown;
  resolve: () => void;
  reject: (error: Error) => void;
}

interface StdoutParserState {
  decoder: StringDecoder;
  buffer: string;
}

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
  stderr: string;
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
  | { type: "telemetry"; usage: UsageStats; model?: string }
  | { type: "report"; reportId: string; kind: ReportKind; message: string; timestamp: number }
  | { type: "settled"; result: SessionResult };

export interface RunningSubagentSession {
  prompt(message: string): Promise<void>;
  steer(message: string): Promise<void>;
  abort(): Promise<void>;
  close(): Promise<void>;
  subscribe(listener: (event: SessionEvent) => void): () => void;
  readonly closed: Promise<SessionExit>;
}

export interface SessionRunner {
  open(options: SessionOpenOptions): Promise<RunningSubagentSession>;
}

export interface SessionSpawnOptions {
  cwd: string;
  shell: false;
  stdio: ["pipe", "pipe", "pipe"];
}

export interface SessionProcessStream {
  on(event: "data", listener: (data: Buffer) => void): unknown;
}

export interface SessionProcessInput {
  write(data: string): boolean;
}

export interface SpawnedSessionProcess {
  stdin: SessionProcessInput;
  stdout: SessionProcessStream;
  stderr: SessionProcessStream;
  on(event: "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  kill(signal: NodeJS.Signals): boolean;
}

export interface PiRpcSessionRunnerDependencies {
  spawnProcess?(command: string, args: readonly string[], options: SessionSpawnOptions): SpawnedSessionProcess;
  setTimer?(callback: () => void, delay: number): unknown;
  clearTimer?(timer: unknown): void;
  fileExists?(path: string): boolean;
}

const defaultSpawnProcess = (command: string, args: readonly string[], options: SessionSpawnOptions): SpawnedSessionProcess =>
  spawn(command, args, options) as unknown as SpawnedSessionProcess;

const getPiInvocation = (args: string[], fileExists: (path: string) => boolean): { command: string; args: string[] } => {
  const currentScript = process.argv[1];
  if (currentScript && !currentScript.startsWith("/$bunfs/root/") && fileExists(currentScript)) {
    return { command: process.execPath, args: [currentScript, ...args] };
  }

  const execName = basename(process.execPath).toLowerCase();
  if (!/^(node|bun)(\.exe)?$/.test(execName)) return { command: process.execPath, args };
  return { command: "pi", args };
};

const writePrompt = (profile: AgentProfile): { dir: string; path: string } | undefined => {
  if (!profile.systemPrompt.trim()) return undefined;

  let dir: string | undefined;
  try {
    dir = mkdtempSync(join(tmpdir(), "simple-subagents-"));
    const safeName = profile.name.replace(/[^\w.-]+/g, "_");
    const path = join(dir, `prompt-${safeName}.md`);
    writeFileSync(path, profile.systemPrompt, { encoding: "utf8", mode: 0o600 });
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
  private readonly spawnProcess: (command: string, args: readonly string[], options: SessionSpawnOptions) => SpawnedSessionProcess;
  private readonly setTimer: (callback: () => void, delay: number) => unknown;
  private readonly clearTimer: (timer: unknown) => void;
  private readonly fileExists: (path: string) => boolean;
  private readonly pendingCommands = new Map<string, PendingCommand>();

  constructor(dependencies: PiRpcSessionRunnerDependencies = {}) {
    this.spawnProcess = dependencies.spawnProcess ?? defaultSpawnProcess;
    this.setTimer = dependencies.setTimer ?? ((callback, delay) => setTimeout(callback, delay));
    this.clearTimer = dependencies.clearTimer ?? ((timer) => clearTimeout(timer as NodeJS.Timeout));
    this.fileExists = dependencies.fileExists ?? existsSync;
  }

  open(options: SessionOpenOptions): Promise<RunningSubagentSession> {
    const { modelArgument, thinkingArgument } = options.launchOptions;
    const args = ["--mode", "rpc", "--no-session", "--no-extensions", "--extension", fileURLToPath(new URL("./child-extension.ts", import.meta.url))];
    if (modelArgument) args.push("--model", modelArgument);
    if (thinkingArgument) args.push("--thinking", thinkingArgument);

    const tools = getChildLaunchToolAllowlist(options.profile, options.accessMode);
    args.push("--tools", tools.join(","));

    return new Promise<RunningSubagentSession>((resolve, reject) => {
      let child: SpawnedSessionProcess | undefined;
      let prompt: { dir: string; path: string } | undefined;
      let timer: unknown;
      let settled = false;
      const stdoutParser: StdoutParserState = { decoder: new StringDecoder("utf8"), buffer: "" };
      const cleanupPrompt = () => {
        if (!prompt) return;
        try {
          rmSync(prompt.dir, { recursive: true, force: true });
        } catch {
          // Cleanup must not prevent readiness from settling.
        }
      };
      const settle = (error?: Error) => {
        if (settled) return;
        settled = true;
        this.clearTimer(timer);
        if (error && child) {
          try {
            child.kill("SIGTERM");
          } catch {
            // A failed cleanup signal must not prevent rejection.
          }
        }
        cleanupPrompt();
        if (error) reject(error);
        else if (child) resolve(this.session(child));
        else reject(new Error("Child Pi RPC process was not started"));
      };
      const onStdout = (data: Buffer) => {
        for (const response of this.parseStdout(stdoutParser, data)) {
          if (!settled && isSuccessfulStateResponse(response)) {
            settle();
            continue;
          }
          this.handleCommandResponse(response);
        }
      };

      try {
        prompt = writePrompt(options.profile);
        if (prompt) args.push("--append-system-prompt", prompt.path);

        const invocation = getPiInvocation(args, this.fileExists);
        child = this.spawnProcess(invocation.command, invocation.args, {
          cwd: options.cwd,
          shell: false,
          stdio: ["pipe", "pipe", "pipe"],
        });
        child.stdout.on("data", onStdout);
        timer = this.setTimer(() => settle(new Error("Timed out waiting for child Pi RPC readiness")), SESSION_READINESS_TIMEOUT_MS);
        child.stdin.write(`${JSON.stringify({ id: "readiness", type: "get_state" })}\n`);
      } catch (error) {
        settle(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private session(child: SpawnedSessionProcess): RunningSubagentSession {
    let exited = false;
    let closeTimer: unknown;
    let closePromise: Promise<void> | undefined;
    let resolveClosed: (exit: SessionExit) => void = () => {};
    let rejectClosed: (error: Error) => void = () => {};
    const closed = new Promise<SessionExit>((resolve, reject) => {
      resolveClosed = resolve;
      rejectClosed = reject;
    });
    const clearCloseTimer = () => {
      if (closeTimer === undefined) return;
      this.clearTimer(closeTimer);
      closeTimer = undefined;
    };
    const failClose = (error: Error) => {
      if (exited) return;
      exited = true;
      clearCloseTimer();
      rejectClosed(error);
    };
    const sendSignal = (signal: NodeJS.Signals): boolean => {
      try {
        if (child.kill(signal)) return true;
      } catch {
        // The failure below tells the close caller that exit can no longer be confirmed.
      }
      failClose(new Error(`Failed to send ${signal} to child Pi RPC process`));
      return false;
    };
    const schedule = (callback: () => void) => {
      if (exited) return;
      clearCloseTimer();
      closeTimer = this.setTimer(callback, SESSION_CLOSE_GRACE_MS);
    };
    const onClose = (code: number | null, signal: NodeJS.Signals | null) => {
      if (exited) return;
      exited = true;
      clearCloseTimer();
      resolveClosed({
        exitCode: code ?? 1,
        ...(signal ? { signal } : {}),
        expected: closePromise !== undefined,
        stderr: "",
      });
    };
    const sendKill = () => {
      if (exited || !sendSignal("SIGKILL")) return;
      schedule(() => failClose(new Error("Child Pi RPC process did not exit after SIGKILL")));
    };
    const sendTerm = () => {
      if (exited || !sendSignal("SIGTERM")) return;
      schedule(sendKill);
    };
    const close = (): Promise<void> => {
      if (closePromise) return closePromise;
      closePromise = closed.then(() => {});
      schedule(sendTerm);
      try {
        child.stdin.write(`${JSON.stringify({
          id: `prompt-${++nextCommandId}`,
          type: "prompt",
          message: `/${CHILD_SHUTDOWN_COMMAND}`,
        })}\n`);
      } catch {
        // Escalation remains active when the best-effort shutdown prompt cannot be delivered.
      }
      return closePromise;
    };

    child.on("close", onClose);
    return {
      prompt: (message) => this.sendCommand(child, "prompt", message),
      steer: (message) => this.sendCommand(child, "steer", message),
      abort: () => this.sendCommand(child, "abort"),
      close,
      subscribe: () => () => {},
      closed,
    };
  }

  private sendCommand(child: SpawnedSessionProcess, command: ChildCommand, message?: string): Promise<void> {
    const id = `${command}-${++nextCommandId}`;
    return new Promise<void>((resolve, reject) => {
      const timer = this.setTimer(() => {
        if (!this.pendingCommands.delete(id)) return;
        reject(new Error(`Timed out waiting for child Pi RPC ${command} response`));
      }, SESSION_READINESS_TIMEOUT_MS);
      this.pendingCommands.set(id, { command, timer, resolve, reject });
      child.stdin.write(`${JSON.stringify({ id, type: command, ...(message === undefined ? {} : { message }) })}\n`);
    });
  }

  private parseStdout(parser: StdoutParserState, data: Buffer): unknown[] {
    parser.buffer += parser.decoder.write(data);
    const lines = parser.buffer.split("\n");
    parser.buffer = lines.pop() ?? "";
    const responses: unknown[] = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        responses.push(JSON.parse(line) as unknown);
      } catch {
        // Malformed output is discarded because event reduction is not implemented yet.
      }
    }
    return responses;
  }

  private handleCommandResponse(value: unknown): void {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return;
    const response = value as Record<string, unknown>;
    if (response.type !== "response" || typeof response.id !== "string" || typeof response.command !== "string" || typeof response.success !== "boolean") return;

    const pending = this.pendingCommands.get(response.id);
    if (!pending || pending.command !== response.command) return;
    this.pendingCommands.delete(response.id);
    this.clearTimer(pending.timer);
    if (response.success) pending.resolve();
    else pending.reject(new Error(typeof response.error === "string" ? response.error : `Child Pi RPC ${pending.command} was rejected`));
  }
}

const isSuccessfulStateResponse = (value: unknown): boolean => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const response = value as Record<string, unknown>;
  return response.id === "readiness"
    && response.type === "response"
    && response.command === "get_state"
    && response.success === true;
};
