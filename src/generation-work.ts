import { BoundedReportIds, type SessionEvent, type SessionExit, type SessionResult } from "./session-runner.js";
import { CAPTURED_TEXT_MAX_BYTES, truncateUtf8 } from "./output.js";
import { STATUS_ACTIVITY_LIMIT, type SubagentActivity, type SubagentGeneration, type SubagentReport, type UsageStats, type WorkState } from "./types.js";

export interface PromptAttempt {
  readonly message: string;
  readonly resumingHelp: boolean;
  readonly answeredHelp?: SubagentReport;
  rejection?: string;
}

const selectedGeneration = Symbol("selected generation");

export interface ReadySelection {
  readonly [selectedGeneration]: Readonly<SubagentGeneration>;
  readonly result: Readonly<SessionResult>;
}

const emptyUsage = (): UsageStats => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 });
const emptyPartialResult = (): SessionResult => ({ output: "", stderr: "", usage: emptyUsage(), malformedEventCount: 0 });
const createGeneration = (number: number, createdAt: number): SubagentGeneration => ({
  number, state: "queued", resultState: "none", usage: emptyUsage(), activity: [], createdAt,
});
const isTerminal = (state: WorkState): boolean => state === "completed" || state === "failed" || state === "cancelled";
const boundedModel = (model: string | undefined): string | undefined =>
  model === undefined ? undefined : truncateUtf8(model, CAPTURED_TEXT_MAX_BYTES).text;

/** Private per-session owner of the current generation and its retained work. */
export class GenerationWork {
  private generation: SubagentGeneration;
  private generationPrompt?: string;
  private followUp?: { readonly message: string };
  private partialResult?: SessionResult;
  private helpReply?: string;
  private helpCandidate?: SubagentReport;
  private pendingHelpReport?: SubagentReport;
  // Preserve the snapshot's optional help keys once help has been published.
  private pendingHelpInitialized = false;
  private helpResumeUsage?: UsageStats;
  private readonly reportIds = new BoundedReportIds();
  private attempt?: PromptAttempt;

  constructor(createdAt: number) {
    this.generation = createGeneration(1, createdAt);
  }

  current(): Readonly<SubagentGeneration> { return this.generation; }
  get promptAttempt(): PromptAttempt | undefined { return this.attempt; }
  get hasQueuedFollowUp(): boolean { return this.followUp !== undefined; }
  get canPromoteFollowUp(): boolean {
    return this.hasQueuedFollowUp && this.generation.resultState !== "ready" && isTerminal(this.generation.state);
  }
  get hasQueuedHelpReply(): boolean { return this.helpReply !== undefined; }
  get pendingHelpFields(): { pendingHelpReportId?: string; pendingHelpQuestion?: string } {
    return this.pendingHelpInitialized
      ? { pendingHelpReportId: this.pendingHelpReport?.reportId, pendingHelpQuestion: this.pendingHelpReport?.message }
      : {};
  }

  queueHelpReply(message: string): void { this.helpReply = message; }
  cancelHelpReply(): void { this.helpReply = undefined; }
  queueFollowUp(message: string): void { this.followUp = { message }; }
  cancelFollowUp(): void { this.followUp = undefined; }

  promoteFollowUp(now: () => number): boolean {
    const followUp = this.followUp;
    if (!followUp || !this.canPromoteFollowUp) return false;
    const createdAt = now();
    // Reentry can replace a submission even with identical text.
    if (this.followUp !== followUp || !this.canPromoteFollowUp) return false;
    this.generation = createGeneration(this.generation.number + 1, createdAt);
    this.generationPrompt = followUp.message;
    this.followUp = undefined;
    this.partialResult = undefined;
    this.clearHelp();
    this.reportIds.clear();
    return true;
  }

  beginPrompt(fallbackPrompt: string, startedAt: number): PromptAttempt {
    const generation = this.generation;
    const resumingHelp = generation.state === "waiting_for_parent" && this.helpReply !== undefined;
    const attempt: PromptAttempt = {
      message: this.helpReply ?? this.generationPrompt ?? fallbackPrompt,
      resumingHelp,
      answeredHelp: resumingHelp ? this.pendingHelpReport : undefined,
    };
    this.generationPrompt = undefined;
    this.attempt = attempt;
    if (resumingHelp) {
      this.helpReply = undefined;
      this.helpCandidate = undefined;
      this.helpResumeUsage ??= structuredClone(generation.usage);
      // A reply starts a new run, not a new generation. Keep capture until the child replaces it.
      this.partialResult ??= emptyPartialResult();
      this.partialResult.usage = structuredClone(this.helpResumeUsage);
    } else {
      this.partialResult = emptyPartialResult();
    }
    generation.state = "running";
    generation.startedAt ??= startedAt;
    return attempt;
  }

  acceptPrompt(attempt: PromptAttempt): boolean {
    if (this.attempt !== attempt || !attempt.resumingHelp) return false;
    if (this.pendingHelpReport === attempt.answeredHelp) this.pendingHelpReport = undefined;
    return true;
  }

  rejectPrompt(attempt: PromptAttempt): "ignored" | "fresh_failed" | "help_restored" {
    if (this.attempt !== attempt) return "ignored";
    this.attempt = undefined;
    if (!attempt.answeredHelp) {
      this.generation.state = "failed";
      return "fresh_failed";
    }
    this.generation.state = "waiting_for_parent";
    this.helpCandidate = undefined;
    this.pendingHelpInitialized = true;
    this.pendingHelpReport = attempt.answeredHelp;
    return "help_restored";
  }

  settledAnsweredHelp(): boolean {
    const answered = this.attempt?.answeredHelp;
    return answered !== undefined && this.pendingHelpReport === answered;
  }

  recordActivity(activity: SubagentActivity): void {
    const items = this.generation.activity;
    items.push(activity);
    items.splice(0, Math.max(0, items.length - STATUS_ACTIVITY_LIMIT));
  }

  captureOutput(event: Extract<SessionEvent, { type: "output" }>): void {
    const output = truncateUtf8(event.text, CAPTURED_TEXT_MAX_BYTES);
    const partial = this.partialResult ??= emptyPartialResult();
    partial.output = output.text;
    partial.outputTruncation = output.truncation ?? event.truncation;
  }

  captureTelemetry(event: Extract<SessionEvent, { type: "telemetry" }>): void {
    const partial = this.partialResult ??= emptyPartialResult();
    partial.usage = this.totalUsage(event.usage);
    partial.model = boundedModel(event.model);
    this.generation.usage = structuredClone(partial.usage);
    this.generation.reportedModel = partial.model;
  }

  settle(result: SessionResult, now: () => number): SubagentReport | undefined {
    const settled = structuredClone({ ...result, usage: this.totalUsage(result.usage) });
    const generation = this.generation;
    if (generation.state !== "cancelling" && this.helpCandidate) {
      this.attempt = undefined;
      this.helpResumeUsage = undefined;
      this.pendingHelpInitialized = true;
      this.pendingHelpReport = this.helpCandidate;
      this.updateTelemetry(settled);
      generation.state = "waiting_for_parent";
      generation.result = undefined;
      generation.resultState = "none";
      this.partialResult = settled;
      return this.pendingHelpReport;
    }

    this.clearHelp();
    generation.result = settled;
    this.updateTelemetry(settled);
    generation.state = generation.state === "cancelling" ? "cancelled" : "completed";
    generation.resultState = "ready";
    generation.finishedAt = now();
  }

  private updateTelemetry(result: SessionResult): void {
    this.generation.usage = structuredClone(result.usage);
    this.generation.reportedModel = boundedModel(result.model);
  }

  private totalUsage(promptUsage: UsageStats): UsageStats {
    const baseline = this.helpResumeUsage;
    if (!baseline) return structuredClone(promptUsage);
    return {
      input: baseline.input + promptUsage.input,
      output: baseline.output + promptUsage.output,
      cacheRead: baseline.cacheRead + promptUsage.cacheRead,
      cacheWrite: baseline.cacheWrite + promptUsage.cacheWrite,
      cost: baseline.cost + promptUsage.cost,
      turns: baseline.turns + promptUsage.turns,
    };
  }

  selectReadyResult(): ReadySelection | undefined {
    const generation = this.generation;
    if (generation.resultState !== "ready" || !generation.result) return undefined;
    return { [selectedGeneration]: generation, result: generation.result };
  }

  releaseResult(selection: ReadySelection, disposition: "collected" | "discarded", preview?: string): boolean {
    const generation = this.generation;
    if (selection[selectedGeneration] !== generation || generation.resultState !== "ready" || generation.result !== selection.result) return false;
    generation.resultState = disposition;
    if (disposition === "collected" && preview) generation.resultPreview = preview;
    else delete generation.resultPreview;
    generation.result = undefined;
    this.partialResult = undefined;
    return true;
  }

  startCancellation(): boolean {
    if (this.generation.state !== "running") return false;
    this.generation.state = "cancelling";
    return true;
  }

  rejectCancellation(number: number): boolean {
    if (this.generation.number !== number || this.generation.state !== "cancelling") return false;
    this.generation.state = "running";
    return true;
  }

  cancelQueued(now: () => number): void {
    this.generationPrompt = undefined;
    this.generation.state = "cancelled";
    this.generation.finishedAt = now();
  }

  failOpening(): void { this.generation.state = "failed"; }

  beginClose(): void {
    this.clearQueuedWork();
    this.discardCapture();
  }

  finishClose(now: () => number): void {
    if (!isTerminal(this.generation.state)) {
      this.generation.state = "cancelled";
      this.generation.finishedAt = now();
    }
    this.discardCapture();
  }

  failUnexpectedExit(failure: ReturnType<typeof truncateUtf8>, exit: SessionExit | undefined, now: () => number): void {
    this.clearQueuedWork();
    const generation = this.generation;
    if (generation.resultState !== "none") return;
    generation.state = "failed";
    generation.finishedAt = now();
    const partial = this.partialResult ?? emptyPartialResult();
    const { stderr: _stderr, errorMessage: _errorMessage, errorTruncation: _errorTruncation, stderrTruncation: _stderrTruncation, ...fallback } = partial;
    let stderr: ReturnType<typeof truncateUtf8> = { text: partial.stderr, truncation: partial.stderrTruncation };
    if (exit && (exit.stderr.length > 0 || exit.stderrTruncation)) {
      stderr = exit.stderrTruncation
        ? { text: exit.stderr, truncation: exit.stderrTruncation }
        : truncateUtf8(exit.stderr, CAPTURED_TEXT_MAX_BYTES);
    }
    const error = exit?.error === undefined && partial.errorMessage !== undefined
      ? { text: partial.errorMessage, truncation: partial.errorTruncation }
      : failure;
    generation.result = {
      ...fallback,
      stderr: stderr.text,
      errorMessage: error.text,
      ...(error.truncation ? { errorTruncation: error.truncation } : {}),
      ...(stderr.truncation ? { stderrTruncation: stderr.truncation } : {}),
    };
    generation.resultState = "ready";
    this.updateTelemetry(generation.result);
  }

  private discardCapture(): void {
    if (this.generation.resultState === "ready") {
      this.generation.resultState = "discarded";
      delete this.generation.resultPreview;
    }
    this.generation.result = undefined;
    this.partialResult = undefined;
  }

  acceptReportId(id: string): boolean { return this.reportIds.add(id); }
  selectHelp(report: SubagentReport): void {
    if (report.kind === "help_request" && this.helpCandidate === undefined) this.helpCandidate = report;
  }
  protectsHelp(report: SubagentReport): boolean {
    return report === this.helpCandidate || report === this.pendingHelpReport;
  }
  private clearQueuedWork(): void {
    this.followUp = undefined;
    this.generationPrompt = undefined;
    this.clearHelp();
  }
  private clearHelp(): void {
    this.attempt = undefined;
    this.helpReply = undefined;
    this.helpResumeUsage = undefined;
    this.helpCandidate = undefined;
    this.pendingHelpReport = undefined;
  }
}
