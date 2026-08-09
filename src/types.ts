import { inspectJobState } from "./job-lifecycle.js";
import type { SessionResult } from "./session-runner.js";

export interface SimpleSubagentsConfig {
  confirmWrites: boolean;
  allowThinkingOverrides: boolean;
}

export type JobState = "queued" | "running" | "completed" | "failed" | "cancelled" | "collected" | "discarded";
export type SessionState = "opening" | "open" | "closing" | "closed" | "failed";
export type WorkState = "queued" | "running" | "cancelling" | "completed" | "waiting_for_parent" | "cancelled" | "failed";
export type ResultState = "none" | "ready" | "collected" | "discarded";
export type AccessMode = "read-only" | "write";
export type ReportKind = "progress" | "help_request";
export const REPORT_MAX_BYTES = 4 * 1024;
export const REPORT_INBOX_MAX_BYTES = 50 * 1024;
export const STATUS_ACTIVITY_LIMIT = 3;
export const STATUS_ACTIVITY_MAX_BYTES = 256;

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];
export type LaunchThinkingSource =
  | "job"
  | "profile"
  | "parent"
  | "model_or_pi_default";

export interface AgentProfile {
  name: string;
  description: string;
  systemPrompt: string;
  tools?: string[];
  model?: string;
  thinking?: ThinkingLevel;
  source: "builtin" | "user";
  filePath?: string;
}

export interface JobRequest {
  task: string;
  agent: string;
  writeAccess: boolean;
  cwd?: string;
  model?: string;
  thinkingLevel?: ThinkingLevel;
}

export interface SubagentActivity {
  type: "model" | "tool" | "diagnostic";
  text: string;
  timestamp: number;
}

export interface SubagentGeneration {
  number: number;
  state: WorkState;
  resultState: ResultState;
  /** Safe telemetry retained after the full result is collected or discarded. */
  usage: UsageStats;
  /** Manager-owned, terminal-safe activity labels for only this generation. */
  activity: SubagentActivity[];
  /** Model identity reported by child telemetry, not the requested launch model. */
  reportedModel?: string;
  result?: SessionResult;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
}

export interface SubagentReport {
  sessionId: string;
  generation: number;
  reportId: string;
  kind: ReportKind;
  message: string;
  timestamp: number;
}

export interface SubagentSession {
  id: string;
  request: JobRequest;
  profile: AgentProfile;
  state: SessionState;
  createdAt: number;
  openedAt?: number;
  failedAt?: number;
  errorMessage?: string;
  pendingHelpReportId?: string;
  pendingHelpQuestion?: string;
  reports: SubagentReport[];
  reportBytes: number;
  omittedReports: number;
  generation: SubagentGeneration;
  launchModel?: string;
  launchThinkingLevel?: ThinkingLevel;
  launchThinkingSource?: LaunchThinkingSource;
}

export interface UsageStats {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  turns: number;
}

export interface TextTruncation {
  originalBytes: number;
  keptBytes: number;
}

export interface ProgressItem {
  type: "text" | "tool" | "diagnostic" | "model";
  text: string;
  timestamp: number;
  truncation?: TextTruncation;
}

export interface Job {
  id: string;
  request: JobRequest;
  profile: AgentProfile;
  state: JobState;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  progress: ProgressItem[];
  output: string;
  stderr: string;
  usage: UsageStats;
  launchModel?: string;
  launchThinkingLevel?: ThinkingLevel;
  launchThinkingSource?: LaunchThinkingSource;
  model?: string;
  stopReason?: string;
  errorMessage?: string;
  errorTruncation?: TextTruncation;
  malformedEventCount: number;
  outputTruncation?: TextTruncation;
  stderrTruncation?: TextTruncation;
  /** @deprecated Use outputTruncation for producer capture metadata. */
  truncation?: TextTruncation;
}

export const isSettled = (state: JobState): boolean => inspectJobState(state).settled;
