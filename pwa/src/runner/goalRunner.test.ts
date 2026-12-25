/**
 * The goal-based interviewer (phase 19, section 7b): one test or more for each rule in the plan.
 * An invented bakery, and a fake model that answers each of the three steps separately.
 */
import { describe, expect, it, vi } from "vitest";
import {
  ALSO_SAVED_UTTERANCE,
  CHECK_LIMIT_MS,
  createInterviewer,
  GoalRunner,
  MAX_QUESTIONS,
  MIN_QUESTIONS,
  MIN_WHEN_REACHED,
  STOPPING_UTTERANCE,
} from "./goalRunner";
import { Runner, THREADS_DONE_UTTERANCE } from "./runner";
import { LLMError } from "./types";
import type { Identity, LLMProvider, SessionBrief } from "./types";
import { validateAnswerLog } from "./validate";

const clock = { now: () => new Date(2026, 5, 28, 12, 0, 5).toISOString() };
const ann: Identity = { display_name: "Ann Baker", role_title: "Baker", role_titles: ["Baker"] };

const brief = (extra: Partial<SessionBrief> = {}): SessionBrief => ({
  session_id: "s_goals_1",
  persona_id: "ann",
  cold_start: false,
  interviewer: "goal_led",
  known_facts: ['They told us: "I bake the bread"'],
  open_threads: [
    {
      id: "thread.goal.stg.van",
      goal: "Find out who loads the van",
      priority: 2,
      suggested_opener: "Who takes the trays out in the morning rush?",
    },
    {
      id: "thread.goal.stg.order",
      goal: "Find out how an order reaches the oven",
      priority: 1,
      suggested_opener: "Think of the last big order. How did it reach you?",
    },
  ],
  ...extra,
});

type Reply = unknown | Error;
/** Each step has its own queue; the last reply repeats. A function gets the prompt. */
class Model implements LLMProvider {
  readonly seen: { step: string; user: string }[] = [];
  constructor(private readonly replies: { plan?: Reply[]; listen?: Reply[]; ask?: Reply[]; check?: Reply[] },
  ) {}
  async completeJSON(system: string, user: string): Promise<unknown> {
    const step = system.startsWith("You prepare")
      ? "plan"
      : system.startsWith("You are the listening")
        ? "listen"
        : system.startsWith("You check")
          ? "check"
          : "ask";
    this.seen.push({ step, user });
    const queue = this.replies[step] ?? [];
    const next = queue.length > 1 ? queue.shift() : queue[0];
    if (next instanceof Error) throw next;
    return typeof next === "function" ? next(user) : next;
  }
  count = (step: string) => this.seen.filter((s) => s.step === step).length;
}

const PLAN = {
  outcomes: [
    { id: "x", outcome: "how an order becomes bread", pointer_ids: ["p1"] },
    { id: "y", outcome: "how bread leaves", pointer_ids: ["p2", "p9"] },
  ],
};
let n = 0;
const fresh = (serves: string) => () => ({ serves, question: `Topic${++n} number${n}?` });
const heard = (extra: object = {}) => (user: string) => {
  const answer = user.split("ANSWER\n")[1];
  return { learned: [{ fact: `fact: ${answer}`, quote: answer }], mood: "engaged", ...extra };
};
const make = (m: Model, b = brief(), opts = {}) =>
  new GoalRunner(b, m, clock, { identity: ann, participantId: "ann", ...opts });
const entries = (r: GoalRunner) => r.log.build().entries;

describe("which interviewer runs", () => {
  const pick = (b: SessionBrief, done = false) =>
    createInterviewer(b, new Model({}), clock, { identity: ann, goalLedDone: done });

  it("is goal-based only when the brief says so, and only once", () => {
    expect(pick(brief())).toBeInstanceOf(GoalRunner);
    expect(pick(brief(), true)).toBeInstanceOf(Runner);
  });
  it("is today's interviewer for every other brief", () => {
    expect(pick(brief({ interviewer: undefined }))).toBeInstanceOf(Runner);
    expect(pick(brief({ interviewer: "something" }))).toBeInstanceOf(Runner);
    expect(pick(brief({ open_threads: [] }))).toBeInstanceOf(Runner);
    expect(pick(brief({ cold_start: true }))).toBeInstanceOf(Runner);
  });
});

describe("saving", () => {
  it("names the session by its start time and writes a valid log", async () => {
    const r = make(new Model({ plan: [PLAN], listen: [heard()], ask: [fresh("o1")] }), brief(), {
      seedIdentity: true,
    });
    const opening = await r.start();
    await r.respond("The phone rings and I write it down");
    const log = r.log.build();
    expect(validateAnswerLog(log)).toEqual({ valid: true, errors: [] });
    expect(log.session_id).toBe("s_20260628_120005");
    expect(r.log.answerCount()).toBe(1);
    expect(log.entries[1]).toMatchObject({
      raw_answer: "The phone rings and I write it down",
      agent_utterance: opening,
      thread_id: "thread.goal.stg.order",
      classification: "clear",
      kind: "guided",
    });
  });

  it("keeps the answer when taking notes fails, and does not save it twice", async () => {
    const m = new Model({
      plan: [PLAN],
      listen: [new LLMError("down"), heard()],
      ask: [fresh("o1")],
    });
    const r = make(m);
    await r.start();
    await expect(r.respond("I write it down")).rejects.toThrow("down");
    expect(entries(r)).toHaveLength(1);
    expect(entries(r)[0].raw_answer).toBe("I write it down");
    await r.respond("I write it down");
    expect(entries(r)).toHaveLength(1);
    expect(entries(r)[0].classification).toBe("clear");
  });

  it("does not take the same notes twice when only the next question failed", async () => {
    const m = new Model({
      plan: [PLAN],
      listen: [heard()],
      ask: [fresh("o1"), new LLMError("down"), fresh("o1")],
    });
    const r = make(m);
    await r.start();
    await expect(r.respond("I write it down")).rejects.toThrow("down");
    expect(entries(r)[0].classification).toBe("clear"); // already complete, even if they leave now
    await r.respond("I write it down");
    expect(m.count("listen")).toBe(1);
    expect(r.notes).toEqual(["fact: I write it down"]);
    expect(entries(r)).toHaveLength(1);
  });

  it("saves reworded words as a second answer", async () => {
    const m = new Model({ plan: [PLAN], listen: [new LLMError("down"), heard()], ask: [fresh("o1")] });
    const r = make(m);
    await r.start();
    await expect(r.respond("I write")).rejects.toThrow();
    await r.respond("I write it down");
    expect(entries(r).map((e) => e.raw_answer)).toEqual(["I write", "I write it down"]);
  });
});

describe("filing", () => {
  const after = async (listen: object, serves = "o1", plan: unknown = PLAN) => {
    const r = make(new Model({ plan: [plan], listen: [heard(listen)], ask: [fresh(serves)] }));
    await r.start();
    await r.respond("some words");
    return entries(r)[0];
  };

  it("carries a refusal with the goal it was about", async () => {
    expect(await after({ pointers: [{ id: "p2", status: "not_theirs" }] })).toMatchObject({
      thread_id: "thread.goal.stg.van",
      classification: "not_mine",
    });
    expect(await after({ pointers: [{ id: "p1", status: "unknown" }] })).toMatchObject({
      thread_id: "thread.goal.stg.order",
      classification: "dont_know",
    });
  });

  it("does not mark an answer as don't-know because of a goal nobody asked about", async () => {
    expect(await after({ pointers: [{ id: "p2", status: "unknown" }] })).toMatchObject({
      thread_id: "thread.goal.stg.order",
      classification: "clear",
    });
  });

  it("uses the served goal even when closed, and no goal when none was served", async () => {
    const r = make(
      new Model({
        plan: [PLAN],
        listen: [heard({ pointers: [{ id: "p1", status: "answered" }] })],
        ask: [fresh("o1"), fresh("o1"), fresh("nothing")],
      }),
    );
    await r.start();
    await r.respond("first words");
    await r.respond("second words");
    await r.respond("third words");
    expect(entries(r).map((e) => e.thread_id)).toEqual([
      "thread.goal.stg.order",
      "thread.goal.stg.order",
      null,
    ]);
  });
});

describe("when the model lets it down", () => {
  it("opens with the first goal's own question, filed under that goal", async () => {
    const r = make(new Model({ plan: [new Error("x")], ask: [new Error("x")], listen: [heard()] }));
    expect(await r.start()).toBe(
      "Welcome back, Ann. Think of the last big order. How did it reach you?",
    );
    await r.respond("hello there").catch(() => undefined);
    expect(entries(r)[0].thread_id).toBe("thread.goal.stg.order");
  });

  it.each([[{}], [{ outcomes: "no" }], [null], [{ outcomes: [{ id: 1 }] }]])(
    "turns each goal into an aim when planning returns %j",
    async (plan) => {
      const r = make(new Model({ plan: [plan], ask: [fresh("o1")] }));
      await r.start();
      expect(r.outcomes.map((o) => o.pointer_ids)).toEqual([["p1"], ["p2"]]);
    },
  );

  it.each([[{}], [null], [{ learned: "no" }], [[]]])(
    "never uses up a goal on malformed notes %j",
    async (notes) => {
      const r = make(new Model({ plan: [PLAN], listen: [notes], ask: [fresh("o1")] }));
      await r.start();
      await r.respond("some words");
      expect(r.outcomes.some((o) => o.parked || o.reached)).toBe(false);
      expect(entries(r)[0].raw_answer).toBe("some words");
      expect(validateAnswerLog(r.log.build()).valid).toBe(true);
    },
  );

  it("never shows a blank question", async () => {
    const m = new Model({ plan: [PLAN], listen: [heard()], ask: [fresh("o1"), { question: " " }] });
    const r = make(m);
    await r.start();
    const { utterance } = await r.respond("some words");
    expect(utterance).toBe("Think of the last big order. How did it reach you?");
  });

  it("ignores a note the person's words do not prove", async () => {
    const lie = { learned: [{ fact: "They drive the van", quote: "I drive the van" }] };
    const r = make(new Model({ plan: [PLAN], listen: [lie], ask: [fresh("o1")] }));
    await r.start();
    await r.respond("I bake");
    expect(r.notes).toEqual([]);
  });
});

describe("the question check", () => {
  it.each([
    ["two questions", "Who loads it? And when?"],
    ["a database label", "Tell me about Load Bread Van then"],
  ])("sends back %s once", async (_, bad) => {
    const b = brief();
    b.open_threads[0].goal = "Find out who does 'Load Bread Van'";
    const m = new Model({
      plan: [PLAN],
      ask: [{ serves: "o1", question: bad }, { serves: "o1", question: "Who loads it?" }],
    });
    expect(await make(m, b).start()).toBe("Who loads it?");
    expect(m.seen.at(-1)!.user).toContain("YOUR DRAFT WAS REJECTED");
  });

  it("tells the model never to hint at what others said", async () => {
    let system = "";
    const llm: LLMProvider = {
      completeJSON: async (s) => ((system += s), { serves: "o1", question: "Who loads it?" }),
    };
    await new GoalRunner(brief(), llm, clock).start();
    expect(system).toContain("Never say or hint what anyone else told us");
  });
});

describe("the repeat check", () => {
  const repeat = (quote: string) => ({ repeats: [{ asks: "who bakes", quote }] });
  const two = () => [
    { serves: "o1", question: "Who bakes the bread?" },
    { serves: "o2", question: "Who loads it?" },
  ];

  it("sends back a question answered in an earlier session, saying what was told", async () => {
    const m = new Model({ plan: [PLAN], ask: two(), check: [repeat("I bake the bread")] });
    const r = make(m);
    expect(await r.start()).toBe("Who loads it?");
    expect(m.seen.at(-1)!.user).toContain('they already told us "who bakes": "I bake the bread"');
    expect(r.sentBack).toEqual(["Who bakes the bread?"]);
    expect(m.count("check")).toBe(1); // the second draft is asked as it is
  });

  it("sends back a question answered earlier in this session", async () => {
    const m = new Model({
      plan: [PLAN],
      listen: [heard()],
      ask: [fresh("o1"), ...two()],
      check: [{ repeats: [] }, repeat("My sister bakes it")],
    });
    const r = make(m);
    await r.start();
    expect((await r.respond("My sister bakes it, not me")).utterance).toBe("Who loads it?");
  });

  it.each([
    ["words they never said", repeat("I drive the van daily")],
    ["a quote too short to prove anything", repeat("the bread")],
    ["the interviewer's own words", repeat("Who bakes the bread")],
    ["the wrong shape", { repeats: "yes" }],
    ["nothing", null],
    ["an error", new LLMError("down")],
  ])("asks the draft when the check returns %s", async (_, check) => {
    expect(await make(new Model({ plan: [PLAN], ask: two(), check: [check] })).start()).toBe(
      "Who bakes the bread?",
    );
  });

  it("asks the draft when the check is too slow", async () => {
    vi.useFakeTimers();
    try {
      const never = () => new Promise(() => undefined);
      const opening = make(new Model({ plan: [PLAN], ask: two(), check: [never] })).start();
      await vi.advanceTimersByTimeAsync(CHECK_LIMIT_MS);
      expect(await opening).toBe("Who bakes the bread?");
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([[new LLMError("down")], [{ question: "" }]])(
    "asks the first draft when the second one is %j",
    async (second) => {
      const ask = [two()[0], second];
      const m = new Model({ plan: [PLAN], ask, check: [repeat("I bake the bread")] });
      const r = make(m);
      expect(await r.start()).toBe("Who bakes the bread?");
      expect(r.outcomes.map((o) => o.asked)).toEqual([1, 0]);
    },
  );

  it("is skipped when nothing is known yet", async () => {
    const m = new Model({ plan: [PLAN], ask: two() });
    await make(m, brief({ known_facts: [] })).start();
    expect(m.count("check")).toBe(0);
  });
});

describe("stopping", () => {
  const talk = async (r: GoalRunner, max = 20) => {
    await r.start();
    for (let i = 1; i <= max; i++) {
      const t = await r.respond(`answer ${i}`);
      if (t.effectiveAction === "close") return { asked: i, said: t.utterance };
    }
    return { asked: max, said: "" };
  };

  it("closes sooner when every goal was reached", async () => {
    const listen = [heard({ outcomes_reached: ["o1", "o2"] })];
    const r = make(new Model({ plan: [PLAN], listen, ask: [fresh("o1")] }));
    expect(await talk(r)).toEqual({ asked: MIN_WHEN_REACHED, said: THREADS_DONE_UTTERANCE });
  });

  it("keeps the longer minimum when a goal was only used up", async () => {
    const nothing = { learned: [], outcomes_reached: ["o2"] };
    const r = make(new Model({ plan: [PLAN], listen: [nothing], ask: [fresh("o1")] }));
    expect((await talk(r)).asked).toBe(MIN_QUESTIONS);
  });

  it("uses a goal up after three questions", async () => {
    const ask = [..."111222"].map((o) => fresh(`o${o}`));
    const r = make(new Model({ plan: [PLAN], listen: [heard()], ask }));
    expect((await talk(r)).asked).toBe(6);
    expect(r.outcomes.every((o) => o.parked)).toBe(true);
  });

  it("never passes the maximum", async () => {
    const r = make(new Model({ plan: [PLAN], listen: [heard()], ask: [fresh("nothing")] }));
    expect((await talk(r)).asked).toBe(MAX_QUESTIONS);
  });

  it("stops at once when asked, then saves anything more without a model call", async () => {
    const m = new Model({ plan: [PLAN], listen: [heard({ mood: "wants_to_stop" })], ask: [fresh("o1")] });
    const r = make(m);
    expect(await talk(r)).toEqual({ asked: 1, said: STOPPING_UTTERANCE });
    const calls = m.seen.length;
    const more = await r.respond("One more thing: the van leaves at six");
    expect(more).toEqual({ utterance: ALSO_SAVED_UTTERANCE, effectiveAction: "close" });
    expect(m.seen.length).toBe(calls);
    expect(entries(r)[1]).toMatchObject({
      raw_answer: "One more thing: the van leaves at six",
      kind: "free_narration",
      thread_id: null,
    });
    expect(validateAnswerLog(r.log.build()).valid).toBe(true);
  });
});
