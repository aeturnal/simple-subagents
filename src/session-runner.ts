import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { JsonLineParser } from "./json-stream.js";
import type { LaunchOptions } from "./launch-options.js";
import { getChildLaunchToolAllowlist } from "./profile-capabilities.js";
import type { AccessMode, AgentProfile, ReportKind, TextTruncation, UsageStats } from "./types.js";

const SESSION_READINESS_TIMEOUT_MS = 10_000;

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

const unsupported = (operation: string): Promise<never> => Promise.reject(new Error(`${operation} is not implemented yet`));

export class PiRpcSessionRunner implements SessionRunner {
  private readonly spawnProcess: (command: string, args: readonly string[], options: SessionSpawnOptions) => SpawnedSessionProcess;
  private readonly setTimer: (callback: () => void, delay: number) => unknown;
  private readonly clearTimer: (timer: unknown) => void;
  private readonly fileExists: (path: string) => boolean;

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
      const parser = new JsonLineParser();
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
        else resolve(this.unsupportedSession());
      };
      const onStdout = (data: Buffer) => {
        for (const response of parser.push(data)) {
          if (!isSuccessfulStateResponse(response)) continue;
          settle();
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

  private unsupportedSession(): RunningSubagentSession {
    return {
      prompt: () => unsupported("prompt"),
      steer: () => unsupported("steer"),
      abort: () => unsupported("abort"),
      close: () => unsupported("close"),
      subscribe: () => () => {},
      closed: new Promise<SessionExit>(() => {}),
    };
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
