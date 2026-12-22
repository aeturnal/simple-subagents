import { boundedPreview } from "./job-status.js";
import type { SubagentSessionSnapshot } from "./subagent-manager.js";
import type { LaunchThinkingSource, ResultState, SessionState, SubagentSession, ThinkingLevel, WorkState } from "./types.js";

export interface JobDetailFacts {
  id: string;
  sessionState: SessionState;
  generationNumber: number;
  workState: WorkState;
  resultState: ResultState;
  taskPreview: string;
  launchModel?: string;
  launchThinkingLevel?: ThinkingLevel;
  launchThinkingSource?: LaunchThinkingSource;
}

export const prepareJobDetailFacts = (session: Readonly<SubagentSession | SubagentSessionSnapshot>, task = session.request.task): JobDetailFacts => ({
  id: boundedPreview(session.id),
  sessionState: session.state,
  generationNumber: session.generation.number,
  workState: session.generation.state,
  resultState: session.generation.resultState,
  taskPreview: boundedPreview(task),
  ...(session.launchModel ? { launchModel: boundedPreview(session.launchModel) } : {}),
  ...(session.launchThinkingLevel ? { launchThinkingLevel: session.launchThinkingLevel } : {}),
  ...(session.launchThinkingSource ? { launchThinkingSource: session.launchThinkingSource } : {}),
});
