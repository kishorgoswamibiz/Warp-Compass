/**
 * Public API of the live runner (Phase 5). The P6 UI shell imports the runner from here.
 *
 * Browser-safe surface only: the Node-only `validate.ts` (ajv + node:fs) and `harness.ts`
 * (readline/fs) are intentionally NOT re-exported, so the browser bundle never pulls them in.
 * In the PWA, construct `new Runner(brief, new WorkerLLMProvider(), clock)` — keys live only in
 * the Worker (AGENTS.md).
 */

export { Runner, CLOSING_UTTERANCE, THREADS_DONE_UTTERANCE } from "./runner";
export type { TurnResult, RunnerClock, RunnerOptions } from "./runner";
export { GoalRunner, createInterviewer, isGoalLed } from "./goalRunner";
export type { Interviewer } from "./goalRunner";
export { Session } from "./session";
export { AnswerLogBuilder, ANSWER_LOG_SCHEMA_VERSION, sessionIdAt } from "./answerlog";
export {
  COLD_START_OPENERS,
  IDENTITY_OPENER_INDEX,
  IDENTITY_QUESTION,
  SYSTEM_PROMPT,
  buildUserPrompt,
  firstName,
  identityAnswer,
  isLiveDecision,
} from "./prompts";
export { WorkerLLMProvider } from "./llm/worker";
export { DirectDeepSeekProvider } from "./llm/deepseek";
export { FakeLLMProvider } from "./llm/fake";
export * from "./types";
