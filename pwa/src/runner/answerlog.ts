/**
 * Answer Log writer (Phase 5, `runner/answerlog.ts`).
 *
 * Accumulates the immutable, append-only entries that the runner emits — the SOURCE OF TRUTH the
 * brain re-derives the graph from (docs/02 §5, AGENTS.md "Two planes, one contract"). The runner
 * only ever WRITES this; it never reads the graph. Entries are valid-by-construction here; the
 * Node-only `validate.ts` checks a built log against `contracts/answer-log.schema.json`.
 */

import type { AnswerKind, AnswerLog, AnswerLogEntry, Classification } from "./types";

export const ANSWER_LOG_SCHEMA_VERSION = "1.0.0";

/**
 * A session's name: its own start time, to the second (WC-36). Never the brief's name. Drive keeps
 * the first file under a name and drops the rest, so two conversations on one brief used to lose
 * the second one while the app said it was sent.
 */
export function sessionIdAt(start: Date): string {
  const two = (n: number) => String(n).padStart(2, "0");
  const day = `${start.getFullYear()}${two(start.getMonth() + 1)}${two(start.getDate())}`;
  return `s_${day}_${two(start.getHours())}${two(start.getMinutes())}${two(start.getSeconds())}`;
}

export class AnswerLogBuilder {
  private readonly entries: AnswerLogEntry[] = [];
  /** Entries the app contributed on the person's behalf (the P13 identity seed), not spoken turns. */
  private seeded = 0;

  constructor(
    private readonly session_id: string,
    private readonly persona_id: string,
    private readonly participant_id: string,
  ) {}

  /**
   * Append one entry. `kind` follows the contract: an answer addressing a thread is `guided`
   * (with `thread_id` set); volunteered narration is `free_narration` (with `thread_id` null).
   *
   * Returns the saved entry, so the runner can `complete` it once the live model has read it.
   */
  append(e: {
    raw_answer: string;
    ts: string;
    kind: AnswerKind;
    thread_id: string | null;
    agent_utterance: string | null;
    audio_ptr?: string | null;
    classification?: Classification;
  }): AnswerLogEntry {
    const entry: AnswerLogEntry = {
      thread_id: e.thread_id,
      kind: e.kind,
      agent_utterance: e.agent_utterance,
      raw_answer: e.raw_answer,
      audio_ptr: e.audio_ptr ?? null,
      ts: e.ts,
    };
    // Omitted rather than written as null when absent (P17c). The schema types this as a bare
    // string enum, so a literal null would fail validation — and an absent key is the honest
    // encoding of "this entry predates the field", which is what the seeded identity entry is.
    if (e.classification) entry.classification = e.classification;
    this.entries.push(entry);
    return entry;
  }

  /**
   * Add what the live model made of an answer that is already saved (WC-32). The person's words,
   * the question and the time are never touched.
   */
  complete(
    entry: AnswerLogEntry,
    e: { kind: AnswerKind; thread_id: string | null; classification: Classification },
  ): void {
    entry.kind = e.kind;
    entry.thread_id = e.thread_id;
    entry.classification = e.classification;
  }

  /**
   * Append the onboarding identity as the log's first entry (P13 §4.1). Contract-identical to a
   * normal entry — the brain must not need to special-case it — but counted separately so the UI
   * reports the number of answers the person actually gave.
   */
  appendSeed(e: Parameters<AnswerLogBuilder["append"]>[0]): void {
    this.append(e);
    this.seeded += 1;
  }

  /** Every entry in the log, including a seeded identity entry. */
  count(): number {
    return this.entries.length;
  }

  /** Entries the person actually spoke or typed this session — what the UI should report. */
  answerCount(): number {
    return this.entries.length - this.seeded;
  }

  /** The finished, contract-shaped Answer Log. */
  build(): AnswerLog {
    return {
      session_id: this.session_id,
      persona_id: this.persona_id,
      participant_id: this.participant_id,
      schema_version: ANSWER_LOG_SCHEMA_VERSION,
      entries: [...this.entries],
    };
  }

  toJSON(indent = 2): string {
    return JSON.stringify(this.build(), null, indent);
  }
}
