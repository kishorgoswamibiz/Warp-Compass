/**
 * The goal-based interviewer (phase 19, section 7b). Used only for a brief that says
 * `"interviewer": "goal_led"`; every other session runs on `Runner`.
 *
 * It treats the brief's goals as POINTERS (what still has to be found out), never as questions:
 *
 *   plan      pointers -> 2-4 outcomes this session should reach          (once, at the start)
 *   listen    last answer -> notes: what was learned, which pointers closed, leads, mood
 *   ask       notes + last answer -> the one next question
 *   check     is the draft question asking for something already told? (WC-43)
 *
 * Code decides the rest: which draft question is sent back once, when an outcome is used up, where
 * an answer is filed, and when to stop. The notes live for one session; the Answer Log is the only
 * thing that leaves it, saved by the same rules as `Runner` (WC-32, WC-36).
 */

import { AnswerLogBuilder, sessionIdAt } from "./answerlog";
import { firstName, identityAnswer, IDENTITY_QUESTION, rolePhrase } from "./prompts";
import { Runner, CLOSING_UTTERANCE, THREADS_DONE_UTTERANCE } from "./runner";
import type { RunnerClock, RunnerOptions } from "./runner";
import { LLMError } from "./types";
import type { ActionKind, AnswerLogEntry, Classification, LLMProvider, SessionBrief } from "./types";

/** Once every outcome is finished the session closes, but not before this many answers. */
export const MIN_QUESTIONS = 5;
/** The same, when every outcome was reached rather than used up. */
export const MIN_WHEN_REACHED = 3;
/** The session closes after this many answers, whatever is still open. */
export const MAX_QUESTIONS = 12;
/** Questions one outcome may take before it is used up. */
const PER_OUTCOME = 3;
const MAX_OUTCOMES = 4;
/** The repeat check may not hold the person up: after this long the draft is asked as it is. */
export const CHECK_LIMIT_MS = 5000;

export const STOPPING_UTTERANCE =
  'Of course, let\'s stop here. Thank you, this was really useful. Please tap "End & save" below so your answers are saved.';
export const ALSO_SAVED_UTTERANCE =
  'Thank you, I\'ve added that too. Please tap "End & save" below when you\'re ready.';

const PLAN = `You prepare an interviewer who is mapping how work really flows through a company, from the moment work arrives to the moment it is delivered and supported.
You get what we already know about one person and a list of POINTERS: details that are missing or unconfirmed. Pointers are database notes. Some are trivial and some may be wrong about this person.
Turn them into 2 to 4 OUTCOMES for a short conversation. An outcome is an understanding worth having, such as "how a requirement document gets from the first client call to an approved price, and where it waits", not a field to fill. Group every pointer that the same story would answer. Put the outcome closest to this person's own work first. Cover different parts of their job rather than one part twice. Leave out pointers that clearly do not fit this person, and office trivia such as reporting lines.
Return JSON: {"outcomes":[{"id":"o1","outcome":"...","pointer_ids":["p1"]}]}`;

const LISTEN = `You are the listening half of an interviewer. You never speak. After each answer you update the notes.
- "learned": facts about how the work happens that THIS answer states. Each needs "quote": a short exact copy of the person's words that proves it. Never add what they did not say.
- "pointers": every pointer this answer settles, including ones nobody asked about. "answered" = settled. "partly" = some of it. "not_theirs" = they say this work is not theirs. "unknown" = they do not know. List only pointers that change.
- "leads": up to 2 things they mentioned that would be worth following because they open up how work really moves: a hand-over, a decision, a wait, a rework loop, a different path for some cases. Say it in their words.
- "outcomes_reached": ids of outcomes we now understand well enough that a new colleague could follow the story.
- "mood": "engaged", "tired" (short, flat), "annoyed" (says they already told us, or that we misunderstand), "wants_to_stop" (asks to end or continue later).
Return JSON: {"learned":[{"fact":"...","quote":"..."}],"pointers":[{"id":"p1","status":"answered"}],"leads":["..."],"outcomes_reached":[],"mood":"engaged"}`;

const ASK = `You are Warp Compass, a warm, sharp interviewer. You are having a conversation with one person to understand how their work really flows, from the moment it arrives to the moment it is delivered.
You have private OUTCOMES to reach and private notes. The person must never feel a list behind your questions.
Choose the next question like this:
1. Start from what they just said. If it opened something that serves an outcome, go deeper there.
2. Otherwise move to the next unreached outcome with a natural bridge from something they told you.
3. Prefer a question whose answer would tell a whole stretch of the story and settle several open points at once. Asking them to walk through one real, recent case is often best. Never ask for one field at a time.
   An outcome marked [parked] is finished: never return to it, even from another angle.
   When every outcome is finished, stay with the work they are about. Do not open a different part of their job.
4. If they are annoyed, own it in a few words and move to something new. If tired, ask something light and specific.
Rules:
- One question, under 35 words including any short acknowledgement. Plain spoken language.
- Never answerable with yes or no.
- Never ask for anything in WHAT WE KNOW or NOTES. You may build on it.
- Open points may be wrong about this person. Never tell them what they do unless they said so, and never raise work they said is not theirs.
- Never say or hint what anyone else told us, or that somebody did.
- Refer to work the way they do. The open points use database labels: never say one.
- Do not go looking for complaints. If they raise a problem, take it in and return to the flow.
- They are a colleague, not a form. No "got it", no summary of their whole answer, no list of options.
Return JSON: {"serves":"<outcome id>","question":"<what you say>"}`;

const CHECK = `You check one question before an interviewer asks it. People lose patience when they are asked for something they have already told us.
You get everything this person has said, and the DRAFT question. Take each thing the draft asks for separately.
"repeats": things the draft asks for that their words already answer. It also counts when they already said they do not know, or that it is not their work. It is NOT a repeat to ask how, why, when or how long about something they only mentioned, or for a real case that would add detail they have not given.
For each, "quote" is a short exact copy of THEIR words that proves it. If no words prove it, leave it out. Most drafts are fine: then return an empty list.
Return JSON: {"repeats":[{"asks":"...","quote":"..."}]}`;

type PointerStatus = "open" | "partly" | "answered" | "not_theirs" | "unknown";
interface Pointer {
  id: string;
  threadId: string;
  need: string;
  why: string;
  opener: string;
  status: PointerStatus;
}
export interface Outcome {
  id: string;
  outcome: string;
  pointer_ids: string[];
  reached: boolean;
  asked: number;
  parked: boolean;
}
type Mood = "engaged" | "tired" | "annoyed" | "wants_to_stop";

const STOP_WORDS = new Set(
  "the a an and or of to in on for with you your do does did is are was it that this what when who how which so then after once from at by be as i we they their there about would could can tell me walk through".split(
    " ",
  ),
);
const flat = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
const contentWords = (s: string) =>
  new Set(
    flat(s)
      .split(" ")
      .filter((w) => w && !STOP_WORDS.has(w)),
  );

/** Share of the shorter question's words that the other one also uses. */
export function similarity(a: string, b: string): number {
  const x = contentWords(a);
  const y = contentWords(b);
  if (!x.size || !y.size) return 0;
  return [...x].filter((w) => y.has(w)).length / Math.min(x.size, y.size);
}

/** Database labels a brief carries in quotes, e.g. 'Create User Story Documents'. */
export function labelsIn(brief: SessionBrief): string[] {
  const text = brief.open_threads.map((t) => `${t.goal} ${t.suggested_opener ?? ""}`).join("\n");
  const found = [...text.matchAll(/'([^'\n]{4,80})'/g)].map((m) => m[1]);
  return [...new Set(found)].filter((l) => l.includes(" "));
}
export const readsLabel = (q: string, labels: string[]) => labels.some((l) => q.includes(l));

/** What the session screen needs from an interviewer. `Runner` already fits it. */
export interface Interviewer {
  readonly log: AnswerLogBuilder;
  start(): Promise<string>;
  respond(personAnswer: string): Promise<{ utterance: string; effectiveAction: ActionKind }>;
  close(): string;
}

/** A brief the owner sent with `send-goals --goal-led`. Anything else keeps today's interviewer. */
export function isGoalLed(brief: SessionBrief): boolean {
  return brief.interviewer === "goal_led" && !brief.cold_start && brief.open_threads.length > 0;
}

/** `goalLedDone`: this phone already delivered a goal-led session on this brief (one session only). */
export function createInterviewer(
  brief: SessionBrief,
  llm: LLMProvider,
  clock: RunnerClock,
  opts: RunnerOptions & { goalLedDone?: boolean } = {},
): Interviewer {
  return isGoalLed(brief) && !opts.goalLedDone
    ? new GoalRunner(brief, llm, clock, opts)
    : new Runner(brief, llm, clock, opts);
}

// The model's replies are proposals of unknown shape, so every field is read through these.
const obj = (x: unknown): Record<string, unknown> =>
  typeof x === "object" && x !== null ? (x as Record<string, unknown>) : {};
const list = (x: unknown): unknown[] => (Array.isArray(x) ? x : []);
const text = (x: unknown): string => (typeof x === "string" ? x.trim() : "");

export class GoalRunner implements Interviewer {
  readonly log: AnswerLogBuilder;
  readonly notes: string[] = [];
  /** Drafts the repeat check sent back, for the practice runs. Never leaves the phone. */
  readonly sentBack: string[] = [];
  outcomes: Outcome[] = [];

  private readonly pointers: Pointer[];
  private readonly labels: string[];
  private readonly turns: { q: string; a: string }[] = [];
  private leads: string[] = [];
  private mood: Mood = "engaged";
  /** What the person is answering now: the words, the outcome behind them, the goal to file it under. */
  private last = "";
  private serving: Outcome | undefined;
  private fileUnder: string | null = null;
  /** The answer that is saved but has no reply yet. `heard` once its notes are taken. */
  private pending: { entry: AnswerLogEntry; heard: boolean } | null = null;
  private finished = false;

  constructor(
    private readonly brief: SessionBrief,
    private readonly llm: LLMProvider,
    private readonly clock: RunnerClock,
    private readonly opts: RunnerOptions = {},
  ) {
    this.labels = labelsIn(brief);
    this.pointers = [...brief.open_threads]
      .sort((a, b) => a.priority - b.priority)
      .map((t, i) => ({
        id: `p${i + 1}`,
        threadId: t.id,
        need: t.goal,
        why: t.why ?? "",
        opener: t.suggested_opener?.trim() ?? "",
        status: "open",
      }));
    this.log = new AnswerLogBuilder(
      sessionIdAt(new Date(clock.now())), // never `brief.session_id`: briefs repeat (WC-36)
      brief.persona_id,
      opts.participantId ?? brief.persona_id,
    );
    if (opts.seedIdentity && opts.identity) {
      this.log.appendSeed({
        raw_answer: identityAnswer(opts.identity),
        ts: clock.now(),
        kind: "free_narration",
        thread_id: null,
        agent_utterance: IDENTITY_QUESTION,
      });
    }
  }

  /** The opening question. Never fails: the first goal's own opening question is the fallback. */
  async start(): Promise<string> {
    try {
      this.outcomes = this.readPlan(
        await this.llm.completeJSON(PLAN, `${this.who()}\n\nPOINTERS\n${this.openPoints()}`, {
          temperature: 0.2,
        }),
      );
    } catch {
      this.outcomes = [];
    }
    if (!this.outcomes.length) {
      this.outcomes = this.pointers
        .slice(0, MAX_OUTCOMES)
        .map((p, i) => newOutcome(i, p.need, [p.id]));
    }
    try {
      this.last = await this.ask();
    } catch {
      const p = this.pointers[0];
      this.aimAt(p);
      const who = this.opts.identity ? `Welcome back, ${firstName(this.opts.identity)}. ` : "";
      this.last = `${who}${p.opener || `Let's talk about this: ${p.need}`}`;
    }
    return this.last;
  }

  /**
   * One answer in, the next thing to say out. The answer is saved before any model call. If a call
   * fails this throws, and sending the same words again carries on from where it stopped.
   */
  async respond(personAnswer: string): Promise<{ utterance: string; effectiveAction: ActionKind }> {
    if (this.finished) {
      this.save(personAnswer, null);
      this.last = ALSO_SAVED_UTTERANCE;
      return { utterance: this.last, effectiveAction: "close" };
    }
    let now = this.pending?.entry.raw_answer === personAnswer ? this.pending : null;
    if (!now) {
      now = { entry: this.save(personAnswer, this.fileUnder), heard: false };
      this.pending = now;
      this.turns.push({ q: this.last, a: personAnswer });
    }
    if (!now.heard) {
      await this.listen(personAnswer, now.entry);
      now.heard = true;
    }
    const wantsToStop = this.mood === "wants_to_stop";
    if (wantsToStop || this.isDone()) {
      this.finished = true;
      this.last = wantsToStop ? STOPPING_UTTERANCE : THREADS_DONE_UTTERANCE;
    } else {
      this.last = await this.ask();
    }
    this.pending = null;
    return { utterance: this.last, effectiveAction: this.finished ? "close" : "probe" };
  }

  close(): string {
    return CLOSING_UTTERANCE;
  }

  // ── saving ────────────────────────────────────────────────────────────────

  private save(raw_answer: string, thread_id: string | null): AnswerLogEntry {
    return this.log.append({
      raw_answer,
      ts: this.clock.now(),
      kind: this.finished ? "free_narration" : "guided",
      thread_id,
      agent_utterance: this.last,
    });
  }

  /** The goal an answer belongs to: the first still open that the question served, else the first. */
  private threadFor(o: Outcome | undefined): string | null {
    const served = this.pointers.filter((p) => o?.pointer_ids.includes(p.id));
    return (served.find(isOpen) ?? served[0])?.threadId ?? null;
  }

  private aimAt(p: Pointer): void {
    this.serving = this.outcomes.find((o) => o.pointer_ids.includes(p.id));
    this.fileUnder = p.threadId;
    if (this.serving) this.serving.asked++;
  }

  // ── listen ────────────────────────────────────────────────────────────────

  private async listen(answer: string, entry: AnswerLogEntry): Promise<void> {
    const raw = obj(
      await this.llm.completeJSON(
        LISTEN,
        [
          this.who(),
          `OUTCOMES\n${this.goals()}`,
          `POINTERS\n${this.openPoints()}`,
          `NOTES SO FAR\n${this.notes.join("\n") || "(none)"}`,
          `QUESTION\n${this.last}`,
          `ANSWER\n${answer}`,
        ].join("\n\n"),
        { temperature: 0 },
      ),
    );
    this.leads = [];
    this.mood = "engaged";
    // Not a set of notes at all: carry on without them. It must not use up the goal.
    if (!Array.isArray(raw.learned)) return;

    // A note must be provable from the person's own words; an invented memory is worse than none.
    const learned = raw.learned
      .map(obj)
      .filter((l) => flat(text(l.quote)) && text(l.fact) && flat(answer).includes(flat(text(l.quote))))
      .map((l) => text(l.fact));
    this.notes.push(...learned);

    const changed: Pointer[] = [];
    for (const u of list(raw.pointers).map(obj)) {
      const p = this.pointers.find((x) => x.id === u.id);
      if (!p || !["partly", "answered", "not_theirs", "unknown"].includes(text(u.status))) continue;
      p.status = u.status as PointerStatus;
      changed.push(p);
    }
    for (const id of list(raw.outcomes_reached)) {
      const o = this.outcomes.find((x) => x.id === id);
      if (o) o.reached = true;
    }
    this.fileAnswer(entry, changed, learned.length > 0);

    this.leads = list(raw.leads).map(text).filter(Boolean).slice(0, 2);
    // Dead ends are a rule, not a judgement call: nothing new, or three questions, parks it.
    const o = this.serving;
    if (o && !o.reached && (!learned.length || o.asked >= PER_OUTCOME)) {
      o.parked = true;
      this.leads = [];
    }
    const mood = text(raw.mood);
    if (mood === "tired" || mood === "annoyed" || mood === "wants_to_stop") this.mood = mood;
  }

  /** Complete the saved entry. A refusal is filed under the goal it was about, so it carries over. */
  private fileAnswer(entry: AnswerLogEntry, changed: Pointer[], learned: boolean): void {
    const asked = (p: Pointer) => !!this.serving?.pointer_ids.includes(p.id);
    const notMine = changed.filter((p) => p.status === "not_theirs");
    const refused = notMine.find(asked) ?? notMine[0];
    const unknown = changed.find((p) => p.status === "unknown" && asked(p));
    const classification: Classification = refused
      ? "not_mine"
      : unknown
        ? "dont_know"
        : learned
          ? "clear"
          : "vague";
    this.log.complete(entry, {
      kind: "guided",
      thread_id: (refused ?? unknown)?.threadId ?? entry.thread_id,
      classification,
    });
  }

  private isDone(): boolean {
    const n = this.turns.length;
    const least = this.outcomes.every((o) => o.reached) ? MIN_WHEN_REACHED : MIN_QUESTIONS;
    return n >= MAX_QUESTIONS || (n >= least && this.outcomes.every(isFinished));
  }

  // ── ask ───────────────────────────────────────────────────────────────────

  private async ask(): Promise<string> {
    const greeting = this.opts.identity
      ? `greet ${firstName(this.opts.identity)} by first name in a few words, then ask`
      : "greet them in a few words, then ask";
    const base = [
      this.who(),
      `OUTCOMES\n${this.goals()}`,
      `OPEN POINTS\n${this.openPoints()}`,
      `NOTES FROM THIS CONVERSATION\n${this.notes.map((x) => `- ${x}`).join("\n") || "(none)"}`,
      `LEADS FROM THEIR LAST ANSWER\n${this.leads.join("\n") || "(none)"}`,
      `MOOD\n${this.mood}`,
      `CONVERSATION\n${
        this.conversation() || `(nothing said yet: ${greeting})`
      }`,
    ].join("\n\n");
    let question = "";
    let serving: Outcome | undefined;
    let extra = "";
    for (let i = 0; i < 2; i++) {
      let r: Record<string, unknown>;
      try {
        r = obj(await this.llm.completeJSON(ASK, base + extra, { temperature: 0.5 }));
      } catch (e) {
        if (question) break; // the first draft is still better than an error
        throw e;
      }
      if (i && !text(r.question)) break;
      question = text(r.question);
      serving = this.outcomes.find((o) => o.id === r.serves);
      if (i) break; // sent back once, then asked as it is
      const bad = this.problemsWith(question);
      if (serving?.parked && this.outcomes.some((o) => !isFinished(o)))
        bad.push("goes back to a parked outcome");
      if (!bad.length) {
        bad.push(...(await this.alreadyTold(question)));
        if (bad.length) this.sentBack.push(question);
      }
      if (!bad.length) break;
      extra = `\n\nYOUR DRAFT WAS REJECTED\n"${question}"\nReason: ${bad.join("; ")}. Write a different question.`;
    }
    if (!question) return this.nextOpener();
    this.serving = serving;
    this.fileUnder = this.threadFor(serving);
    if (serving) serving.asked++;
    return question;
  }

  /**
   * What the draft asks for that the person has already told us, in this session or an earlier one.
   * The model proposes; a repeat counts only with a quote that really is in their words. A check
   * that fails or is too slow finds nothing: it may never cost the person their next question.
   */
  private async alreadyTold(question: string): Promise<string[]> {
    const facts = this.brief.known_facts ?? [];
    if (!facts.length && !this.turns.length) return [];
    const said = [...facts, ...this.turns.map((t) => t.a)].map(flat);
    const proven = (quote: string) =>
      flat(quote).split(" ").length >= 3 && said.some((s) => s.includes(flat(quote)));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const raw = await Promise.race([
        this.llm.completeJSON(
          CHECK,
          [
            `FROM EARLIER SESSIONS\n${facts.map((f) => `- ${f}`).join("\n") || "(nothing yet)"}`,
            `THIS CONVERSATION\n${this.conversation() || "(nothing yet)"}`,
            `DRAFT\n${question}`,
          ].join("\n\n"),
          { temperature: 0 },
        ),
        new Promise<null>((done) => {
          timer = setTimeout(() => done(null), CHECK_LIMIT_MS);
        }),
      ]);
      return list(obj(raw).repeats)
        .map(obj)
        .filter((r) => text(r.asks) && proven(text(r.quote)))
        .map((r) => `they already told us "${text(r.asks)}": "${text(r.quote)}"`);
    } catch {
      return [];
    } finally {
      clearTimeout(timer);
    }
  }

  /** Stands in for a blank question: the next open goal's own opening question, not yet asked. */
  private nextOpener(): string {
    const p = this.pointers.find(
      (x) => isOpen(x) && x.opener && !this.turns.some((t) => similarity(t.q, x.opener) > 0.7),
    );
    if (!p) throw new LLMError("the assistant sent an empty question");
    this.aimAt(p);
    return p.opener;
  }

  private problemsWith(q: string): string[] {
    const bad: string[] = [];
    if (!q) bad.push("empty");
    if ((q.match(/\?/g) ?? []).length > 1) bad.push("more than one question");
    if (q.split(/\s+/).length > 42) bad.push("too long");
    if (readsLabel(q, this.labels)) bad.push("says a database label aloud");
    if (this.turns.some((t) => similarity(t.q, q) > 0.7))
      bad.push("too close to a question already asked");
    return bad;
  }

  // ── what the model is shown ───────────────────────────────────────────────

  private readPlan(raw: unknown): Outcome[] {
    return list(obj(raw).outcomes)
      .map(obj)
      .filter((o) => text(o.outcome))
      .slice(0, MAX_OUTCOMES)
      .map((o, i) =>
        newOutcome(
          i,
          text(o.outcome),
          list(o.pointer_ids).filter((id): id is string => this.pointers.some((p) => p.id === id)),
        ),
      );
  }

  private who(): string {
    const { identity } = this.opts;
    const person = identity ? `${identity.display_name}, ${rolePhrase(identity)}` : "(name not known)";
    const known = (this.brief.known_facts ?? []).map((f) => `- ${f}`).join("\n");
    return `PERSON\n${person}\n\nWHAT WE KNOW FROM EARLIER SESSIONS\n${known || "(nothing yet)"}`;
  }

  private conversation(): string {
    return this.turns.map((t) => `You: ${t.q}\nThem: ${t.a}`).join("\n");
  }

  private goals(): string {
    return this.outcomes
      .map((o) => `${o.id} ${o.reached ? "[reached]" : o.parked ? "[parked]" : "[open]"} ${o.outcome}`)
      .join("\n");
  }

  private openPoints(): string {
    return (
      this.pointers
        .filter(isOpen)
        .map((p) => `${p.id} [${p.status}] ${p.need}${p.why ? ` (${p.why})` : ""}`)
        .join("\n") || "(none)"
    );
  }
}

const isOpen = (p: Pointer) => p.status === "open" || p.status === "partly";
const isFinished = (o: Outcome) => o.reached || o.parked;
const newOutcome = (i: number, outcome: string, pointer_ids: string[]): Outcome => ({
  id: `o${i + 1}`,
  outcome,
  pointer_ids,
  reached: false,
  asked: 0,
  parked: false,
});
