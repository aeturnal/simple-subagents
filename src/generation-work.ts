import { BoundedReportIds, type SessionResult } from "./session-runner.js";
import { CAPTURED_TEXT_MAX_BYTES, truncateUtf8 } from "./output.js";
import type { SubagentGeneration, SubagentReport, UsageStats } from "./types.js";

export interface PromptAttempt {
  readonly message: string;
  readonly resumingHelp: boolean;
  readonly answeredHelp?: SubagentReport;
  rejection?: string;
}

/** Private per-session owner of prompt and help transitions. */
export class GenerationWork {
  generationPrompt?: string;
  helpReply?: string;
  private helpReport?: SubagentReport;
  private pendingHelpReport?: SubagentReport;
  private pendingHelpInitialized = false;
  private helpResumeUsage?: UsageStats;
  private readonly reportIds = new BoundedReportIds();
  private generation?: SubagentGeneration;
  promptAttempt?: PromptAttempt;

  get pendingHelpFields(): { pendingHelpReportId?: string; pendingHelpQuestion?: string } {
    return this.pendingHelpInitialized
      ? { pendingHelpReportId: this.pendingHelpReport?.reportId, pendingHelpQuestion: this.pendingHelpReport?.message }
      : {};
  }
  get resumeUsage(): UsageStats | undefined { return this.helpResumeUsage; }

  beginPrompt(generation: SubagentGeneration, fallbackPrompt: string, startedAt: number): PromptAttempt {
    const resumingHelp = generation.state === "waiting_for_parent" && this.helpReply !== undefined;
    const attempt: PromptAttempt = {
      message: this.helpReply ?? this.generationPrompt ?? fallbackPrompt,
      resumingHelp,
      answeredHelp: resumingHelp ? this.pendingHelpReport : undefined,
    };
    this.generationPrompt = undefined;
    this.generation = generation;
    this.promptAttempt = attempt;
    if (resumingHelp) {
      this.helpReply = undefined;
      this.helpReport = undefined;
      this.helpResumeUsage ??= structuredClone(generation.usage);
    }
    generation.state = "running";
    generation.startedAt ??= startedAt;
    return attempt;
  }

  acceptPrompt(attempt: PromptAttempt): boolean {
    if (this.promptAttempt !== attempt || !attempt.resumingHelp) return false;
    if (this.pendingHelpReport === attempt.answeredHelp) this.pendingHelpReport = undefined;
    return true;
  }

  rejectPrompt(attempt: PromptAttempt): "ignored" | "fresh_failed" | "help_restored" {
    if (this.promptAttempt !== attempt) return "ignored";
    this.promptAttempt = undefined;
    if (!attempt.answeredHelp) {
      if (this.generation) this.generation.state = "failed";
      return "fresh_failed";
    }
    if (this.generation) this.generation.state = "waiting_for_parent";
    this.helpReport = undefined;
    this.pendingHelpInitialized = true;
    this.pendingHelpReport = attempt.answeredHelp;
    return "help_restored";
  }

  settledAnsweredHelp(): boolean {
    const answered = this.promptAttempt?.answeredHelp;
    return answered !== undefined && this.pendingHelpReport === answered;
  }

  settleHelp(result: SessionResult): SubagentReport | undefined {
    this.promptAttempt = undefined;
    const report = this.helpReport;
    if (report && this.generation) {
      this.helpResumeUsage = undefined;
      this.pendingHelpInitialized = true;
      this.pendingHelpReport = report;
      this.generation.usage = structuredClone(result.usage);
      this.generation.reportedModel = result.model === undefined ? undefined : truncateUtf8(result.model, CAPTURED_TEXT_MAX_BYTES).text;
      this.generation.state = "waiting_for_parent";
      this.generation.result = undefined;
      this.generation.resultState = "none";
    }
    return report;
  }

  totalUsage(promptUsage: UsageStats): UsageStats {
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

  acceptReportId(id: string): boolean { return this.reportIds.add(id); }
  selectHelp(report: SubagentReport): void {
    if (report.kind === "help_request" && this.helpReport === undefined) this.helpReport = report;
  }
  protectsHelp(report: SubagentReport): boolean {
    return report === this.helpReport || report === this.pendingHelpReport;
  }
  clearHelp(): void {
    this.generation = undefined;
    this.promptAttempt = undefined;
    this.helpReply = undefined;
    this.helpResumeUsage = undefined;
    this.helpReport = undefined;
    this.pendingHelpReport = undefined;
  }
  resetReports(): void { this.reportIds.clear(); }
}
