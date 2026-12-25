/**
 * Phase 5 runner tests (the brief's "Test plan"):
 *  - cold start produces a generic opener and records the first answer;
 *  - a drifting answer triggers a redirect; a vague answer is probed within its budget
 *    (1 normally, 3 on a lifecycle-stage thread — P15b §8.5);
 *  - the interview is lifecycle-anchored: no opener or system-prompt line says "day";
 *  - an in-session contradiction is surfaced and reconciled;
 *  - the emitted Answer Log validates against contracts/answer-log.schema.json.
 *
 * Driven by the scripted FakeLLMProvider so the turn loop is deterministic and network-free.
 */

import { describe, expect, it } from "vitest";
import { Runner } from "./runner";
import { FakeLLMProvider } from "./llm/fake";
import {
  buildUserPrompt,
  COLD_START_OPENERS,
  IDENTITY_OPENER_INDEX,
  IDENTITY_QUESTION,
  SYSTEM_PROMPT,
} from "./prompts";
import { isStageThread, probeBudget } from "./session";
import { validateAnswerLog } from "./validate";
import type { LiveDecision, SessionBrief } from "./types";
import type { RunnerClock } from "./runner";

const clock: RunnerClock = { now: () => "2026-06-28T12:00:00.000Z" };

function coldBrief(): SessionBrief {
  return {
    session_id: "s_cold",
    persona_id: "persona.A",
    schema_version: "1.0.0",
    cold_start: true,
    persona_summary: "",
    open_threads: [],
    reserve_threads: [],
  };
}

function seededBrief(): SessionBrief {
  return {
    session_id: "s_seed",
    persona_id: "persona.A",
    schema_version: "1.0.0",
    cold_start: false,
    persona_summary: "As Sales Rep, you've described 1 activity with open questions.",
    open_threads: [
      {
        id: "t1",
        goal: "Find out what triggers 'Take order'.",
        why: "The ontology counts 'trigger' as part of a complete picture.",
        priority: 1,
        suggested_opener: "Walk me through what kicks off 'Take order'.",
        followups: [{ if: "they name one trigger", ask: "Is that the only thing that starts it?" }],
      },
      {
        id: "t2",
        goal: "Confirm the handoff to Warehouse.",
        priority: 2,
        suggested_opener: "Once 'Take order' is done, who picks it up next?",
      },
    ],
    reserve_threads: [],
  };
}

const decision = (d: Partial<LiveDecision>): LiveDecision => ({
  classification: "clear",
  action: "opener",
  utterance: "…",
  active_thread_id: null,
  thread_complete: false,
  ...d,
});

/**
 * P18: a BRIEFED session's opening question is written by the model, so `start()` costs one
 * scripted decision before any answer is given. Cold starts still cost none — their openers are
 * deterministic. Scripts below lead with this wherever the brief has threads.
 */
const OPENING = decision({ action: "opener", utterance: "Right — where does an order start for you?" });

describe("cold start", () => {
  it("opens with a generic opener and records the first answer", async () => {
    const llm = new FakeLLMProvider([
      decision({ classification: "clear", action: "opener", utterance: "Walk me through a normal day." }),
    ]);
    const runner = new Runner(coldBrief(), llm, clock);

    const opener = await runner.start();
    expect(COLD_START_OPENERS).toContain(opener);
    expect(opener).toBe(COLD_START_OPENERS[0]);

    await runner.respond("I'm a sales rep — I take customer orders all day.");
    const log = runner.log.build();
    expect(log.entries).toHaveLength(1);
    expect(log.entries[0].raw_answer).toContain("sales rep");
    expect(log.entries[0].agent_utterance).toBe(opener);
    expect(log.entries[0].kind).toBe("guided"); // agent guided it, even with no thread
    expect(log.entries[0].thread_id).toBeNull();
  });
});

describe("seeded brief — opener leads with the top thread", () => {
  it("pins the top thread, then lets the model write the words (P18)", async () => {
    const llm = new FakeLLMProvider([
      decision({
        action: "opener",
        utterance: "Welcome back — what's the thing that sets an order off for you?",
        active_thread_id: "t2", // the model names the WRONG thread; the runner must not follow it
      }),
    ]);
    const runner = new Runner(seededBrief(), llm, clock);
    const opener = await runner.start();

    expect(opener).toBe("Welcome back — what's the thing that sets an order off for you?");
    // The filing tag for the first answer is pinned BEFORE the call and survives the model
    // disagreeing with it. Turn one is the only turn whose attribution is not the model's call.
    expect(runner.session.currentThreadId).toBe("t1");

    const prompt = llm.calls[0].user;
    expect(prompt).toContain("THIS IS THE OPENING TURN");
    expect(prompt).toContain("Walk me through what kicks off 'Take order'."); // scaffolding, given
    expect(prompt).toContain("only this one: t1"); // pinned, not chosen
  });

  it("falls back to the brain's template if the opening call fails", async () => {
    // An empty FakeLLMProvider throws — the same shape as a network failure on the first turn.
    // Before P18 `start()` could not fail at all, so this path is the whole safety of the change.
    const runner = new Runner(seededBrief(), new FakeLLMProvider([]), clock);
    expect(await runner.start()).toBe("Walk me through what kicks off 'Take order'.");
    expect(runner.session.currentThreadId).toBe("t1");
  });

  it("costs no model call at all on a cold start", async () => {
    const llm = new FakeLLMProvider([]);
    await new Runner(coldBrief(), llm, clock).start();
    expect(llm.calls).toHaveLength(0);
  });
});

describe("redirect on drift", () => {
  it("a tangent answer yields a redirect and is logged as free narration", async () => {
    const llm = new FakeLLMProvider([
      OPENING,
      decision({
        classification: "tangent",
        action: "redirect",
        utterance: "Sure — but back to 'Take order': what actually kicks it off?",
        active_thread_id: "t1",
      }),
    ]);
    const runner = new Runner(seededBrief(), llm, clock);
    await runner.start();
    const { effectiveAction } = await runner.respond("Oh the canteen food here is terrible lately.");
    expect(effectiveAction).toBe("redirect");
    const entry = runner.log.build().entries[0];
    expect(entry.kind).toBe("free_narration");
    expect(entry.thread_id).toBeNull();
  });
});

describe("probe budget", () => {
  it("probes a vague non-stage thread exactly once, then advances to the next thread", async () => {
    const llm = new FakeLLMProvider([
      OPENING,
      // 1st vague answer → the model probes
      decision({ classification: "vague", action: "probe", utterance: "Can you give a concrete example?", active_thread_id: "t1" }),
      // 2nd vague answer → the model WANTS to probe again, but the guard must stop it
      decision({ classification: "vague", action: "probe", utterance: "Still vague — try again?", active_thread_id: "t1" }),
    ]);
    const runner = new Runner(seededBrief(), llm, clock);
    await runner.start();

    const first = await runner.respond("It depends, the usual stuff.");
    expect(first.effectiveAction).toBe("probe");
    expect(runner.session.probeBudgetExhausted("t1")).toBe(true);

    const second = await runner.respond("Like I said, it just depends.");
    expect(second.effectiveAction).toBe("opener"); // advanced, not a 2nd probe
    expect(second.utterance).toBe("Once 'Take order' is done, who picks it up next?");
    expect(runner.session.isCovered("t1")).toBe(true);
    expect(runner.session.currentThreadId).toBe("t2");
  });
});

describe("within-session reconciliation", () => {
  it("surfaces a contradiction as a reconcile action", async () => {
    const llm = new FakeLLMProvider([
      OPENING,
      decision({ classification: "clear", action: "opener", utterance: "Got it.", active_thread_id: "t1", thread_complete: true }),
      decision({
        classification: "clear",
        action: "reconcile",
        utterance: "Earlier you said orders come by email, now you said by phone — which is it usually?",
        active_thread_id: "t1",
      }),
    ]);
    const runner = new Runner(seededBrief(), llm, clock);
    await runner.start();
    await runner.respond("Orders come in by email.");
    const { effectiveAction } = await runner.respond("Actually customers mostly phone them in.");
    expect(effectiveAction).toBe("reconcile");
  });
});

describe("answer log contract", () => {
  it("emits a log that validates against contracts/answer-log.schema.json", async () => {
    const llm = new FakeLLMProvider([
      OPENING,
      decision({ classification: "clear", action: "opener", utterance: "Who picks it up next?", active_thread_id: "t2", thread_complete: true }),
      decision({ classification: "clear", action: "close", utterance: "Thanks!", active_thread_id: null, thread_complete: true }),
    ]);
    const runner = new Runner(seededBrief(), llm, clock);
    await runner.start();
    await runner.respond("It's triggered when the order email lands in my inbox.");
    await runner.respond("Warehouse picks it up to pack and ship.");
    runner.close();

    const log = runner.log.build();
    expect(log.entries).toHaveLength(2);
    expect(log.session_id).toMatch(/^s_\d{8}_\d{6}$/); // its own start time, not the brief's name
    expect(log.participant_id).toBe("persona.A");
    const res = validateAnswerLog(log);
    expect(res.errors).toEqual([]);
    expect(res.valid).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// WC-R11 — a briefed session running dry must force a close even when the model
// never says "close" itself and no thread happened to get probed.
// ─────────────────────────────────────────────────────────────────────────────

describe("all threads run dry without ever probing (WC-R11)", () => {
  it("forces a close once the last thread completes via a non-probe action", async () => {
    const llm = new FakeLLMProvider([
      OPENING,
      decision({
        classification: "clear",
        action: "opener", // the model itself decided to move on — no probing involved
        utterance: "Once 'Take order' is done, who picks it up next?",
        active_thread_id: "t2",
        thread_complete: true, // completes t1
      }),
      decision({
        classification: "clear",
        action: "acknowledge", // the model never says "close" — it's never told the session is ending
        utterance: "Got it, thanks!",
        active_thread_id: null,
        thread_complete: true, // completes t2 — nothing left in the brief
      }),
    ]);
    const runner = new Runner(seededBrief(), llm, clock);
    await runner.start();

    const first = await runner.respond("Whenever a customer calls in.");
    expect(first.effectiveAction).toBe("opener");
    expect(runner.session.isCovered("t1")).toBe(true);

    const second = await runner.respond("Warehouse picks it up.");
    expect(second.effectiveAction).toBe("close");
    expect(second.utterance).toContain("End & save");
    expect(runner.session.isCovered("t2")).toBe(true);
  });

  it("forces the close only once, so it doesn't repeat if the person keeps talking", async () => {
    const llm = new FakeLLMProvider([
      OPENING,
      decision({ action: "opener", utterance: "…", active_thread_id: "t2", thread_complete: true }),
      decision({ action: "acknowledge", utterance: "Got it!", active_thread_id: null, thread_complete: true }),
      decision({ action: "acknowledge", utterance: "Noted, thanks for adding that." }),
    ]);
    const runner = new Runner(seededBrief(), llm, clock);
    await runner.start();
    await runner.respond("Whenever a customer calls in.");
    const closed = await runner.respond("Warehouse picks it up.");
    expect(closed.effectiveAction).toBe("close");

    const after = await runner.respond("Oh, one more thing I forgot to mention.");
    expect(after.effectiveAction).toBe("acknowledge");
    expect(after.utterance).toBe("Noted, thanks for adding that.");
  });

  it("a cold-start session (no brief threads) is never force-closed this way", async () => {
    const llm = new FakeLLMProvider([
      decision({ classification: "clear", action: "acknowledge", utterance: "Tell me more." }),
    ]);
    const runner = new Runner(coldBrief(), llm, clock);
    await runner.start();
    const { effectiveAction } = await runner.respond("I do all sorts of things.");
    expect(effectiveAction).toBe("acknowledge"); // NOT force-closed — cold start has no threads to run dry
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Phase 13 — a DECLARED identity means the role is never asked for again.
// ─────────────────────────────────────────────────────────────────────────────

const identity = { display_name: "Rahul Mehta", role_title: "Business Analyst" };

describe("declared identity (P13)", () => {
  it("greets by first name and SKIPS the 'tell me about your role' opener", async () => {
    const runner = new Runner(coldBrief(), new FakeLLMProvider([]), clock, { identity });
    const opener = await runner.start();

    expect(opener).toContain("Hi Rahul");
    expect(opener).toContain("Business Analyst");
    // The whole point of P13: opener 0 asks for the role, so it must not be used.
    expect(opener).not.toContain(COLD_START_OPENERS[IDENTITY_OPENER_INDEX]);
    expect(opener).toContain(COLD_START_OPENERS[1]); // straight to mapping the lifecycle
  });

  it("never reaches the role opener on later cold-start turns either", async () => {
    const runner = new Runner(coldBrief(), new FakeLLMProvider([]), clock, { identity });
    const seen = [await runner.start()];
    for (let i = 0; i < COLD_START_OPENERS.length + 2; i += 1) {
      seen.push(runner.session.nextColdStartOpener());
    }
    expect(seen.join(" | ")).not.toContain(COLD_START_OPENERS[IDENTITY_OPENER_INDEX]);
  });

  it("hands the model the name and the memory, and lets IT write the welcome (P18)", async () => {
    const llm = new FakeLLMProvider([
      decision({ action: "opener", utterance: "Good to see you again, Rahul — what starts an order off?" }),
    ]);
    const runner = new Runner(
      { ...seededBrief(), known_facts: ["You do 'Take order' (in Pre-sales) — produces the order."] },
      llm,
      clock,
      { identity },
    );
    expect(await runner.start()).toBe("Good to see you again, Rahul — what starts an order off?");

    // The whole point of routing turn one through the model: the blocks it could never see before.
    const prompt = llm.calls[0].user;
    expect(prompt).toContain("WHO YOU'RE TALKING TO");
    expect(prompt).toContain("WHAT WE ALREADY KNOW");
    expect(prompt).toContain("Greet Rahul by first name once");
  });

  it("still welcomes them by name from the template when the call fails", async () => {
    const runner = new Runner(seededBrief(), new FakeLLMProvider([]), clock, { identity });
    expect(await runner.start()).toBe(
      "Welcome back, Rahul. Walk me through what kicks off 'Take order'.",
    );
    expect(runner.session.currentThreadId).toBe("t1");
  });

  it("tells the model who it is talking to, every turn", async () => {
    const llm = new FakeLLMProvider([
      decision({ classification: "clear", action: "opener", utterance: "And then?" }),
    ]);
    const runner = new Runner(coldBrief(), llm, clock, { identity });
    await runner.start();
    await runner.respond("I take the order.");

    const prompt = llm.calls[0].user;
    expect(prompt).toContain("WHO YOU'RE TALKING TO");
    expect(prompt).toContain("Rahul Mehta");
    expect(prompt).toContain("Business Analyst");
    expect(prompt).toContain("Do NOT ask for their name or role");
  });

  it("without an identity, behaviour is byte-identical to pre-P13", async () => {
    const runner = new Runner(coldBrief(), new FakeLLMProvider([]), clock);
    expect(await runner.start()).toBe(COLD_START_OPENERS[IDENTITY_OPENER_INDEX]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// P15a — one person, several roles.
// ─────────────────────────────────────────────────────────────────────────────

const dualHatted = {
  display_name: "Rahul Mehta",
  role_title: "Delivery Specialist / Account Management Specialist",
  role_titles: ["Delivery Specialist", "Account Management Specialist"],
};

describe("multi-role identity (P15a)", () => {
  it("greets someone wearing two hats as a person would, not with a slash", async () => {
    const runner = new Runner(coldBrief(), new FakeLLMProvider([]), clock, {
      identity: dualHatted,
    });
    const opener = await runner.start();
    expect(opener).toContain(
      "you're the Delivery Specialist and Account Management Specialist",
    );
    expect(opener).not.toContain("/");
  });

  it("names every role in the per-turn WHO block, so neither hat is forgotten", async () => {
    const llm = new FakeLLMProvider([
      decision({ classification: "clear", action: "opener", utterance: "And then?" }),
    ]);
    const runner = new Runner(coldBrief(), llm, clock, { identity: dualHatted });
    await runner.start();
    await runner.respond("I run delivery, and I also handle two accounts.");

    const prompt = llm.calls[0].user;
    expect(prompt).toContain("Delivery Specialist and Account Management Specialist");
    expect(prompt).toContain("Do NOT ask for their name or role");
  });

  it("seeds BOTH roles into the log, which is what mints two Role nodes", async () => {
    const llm = new FakeLLMProvider([
      decision({ classification: "clear", action: "opener", utterance: "What comes first?" }),
    ]);
    const runner = new Runner(coldBrief(), llm, clock, {
      identity: dualHatted,
      seedIdentity: true,
    });
    await runner.start();
    await runner.respond("A lead lands from marketing.");

    const seed = runner.log.build().entries[0];
    expect(seed.raw_answer).toBe(
      "I'm Rahul Mehta, I'm the Delivery Specialist and Account Management Specialist.",
    );
  });

  it("reads a P13-era identity (joined string, no array) forward", async () => {
    const runner = new Runner(coldBrief(), new FakeLLMProvider([]), clock, {
      identity: { display_name: "Ajay", role_title: "Delivery Specialist / Project Manager" },
    });
    expect(await runner.start()).toContain("you're the Delivery Specialist and Project Manager");
  });
});

describe("identity seed entry (P13 §4.1)", () => {
  it("becomes the log's FIRST entry and still validates against the contract", async () => {
    const llm = new FakeLLMProvider([
      decision({ classification: "clear", action: "opener", utterance: "What starts your day?" }),
    ]);
    const runner = new Runner(coldBrief(), llm, clock, { identity, seedIdentity: true });
    await runner.start();
    await runner.respond("Orders land in my inbox each morning.");

    const log = runner.log.build();
    expect(log.entries).toHaveLength(2);

    const seed = log.entries[0];
    expect(seed.raw_answer).toBe("I'm Rahul Mehta, I'm the Business Analyst.");
    expect(seed.agent_utterance).toBe(IDENTITY_QUESTION);
    expect(seed.kind).toBe("free_narration");
    expect(seed.thread_id).toBeNull();

    // The brain must not need to special-case it.
    const res = validateAnswerLog(log);
    expect(res.errors).toEqual([]);
    expect(res.valid).toBe(true);
  });

  it("is not counted as an answer the person gave", async () => {
    const llm = new FakeLLMProvider([
      decision({ classification: "clear", action: "opener", utterance: "And then?" }),
    ]);
    const runner = new Runner(coldBrief(), llm, clock, { identity, seedIdentity: true });
    await runner.start();
    await runner.respond("Orders land in my inbox.");

    expect(runner.log.count()).toBe(2); // what goes to the brain
    expect(runner.log.answerCount()).toBe(1); // what the UI reports
  });

  it("is omitted when the device has already seeded it", async () => {
    const runner = new Runner(coldBrief(), new FakeLLMProvider([]), clock, { identity });
    await runner.start();
    expect(runner.log.build().entries).toHaveLength(0);
  });
});

describe("probe budget on a lifecycle-stage thread (P15b §8.5)", () => {
  it("treats a stage thread as a stage thread, and nothing else as one", () => {
    expect(isStageThread("thread.missing_field.stg.discovery.activities")).toBe(true);
    expect(probeBudget("thread.missing_field.stg.discovery.activities")).toBe(3);
    expect(isStageThread("thread.missing_field.act.write-brd.trigger")).toBe(false);
    expect(probeBudget("thread.missing_field.act.write-brd.trigger")).toBe(1);
    expect(isStageThread("thread.missing_field.role.ba.reports_to")).toBe(false);
  });

  it("allows three probes on a stage, then covers it and advances", async () => {
    const stageThread = "thread.missing_field.stg.discovery.activities";
    const brief: SessionBrief = {
      ...seededBrief(),
      open_threads: [
        {
          id: stageThread,
          goal: "Walk the Discovery stage",
          why: "the stage spine is the process map",
          priority: 1,
          suggested_opener: "What actually happens during 'Discovery'? Walk me through it in order.",
          followups: [],
        },
        {
          id: "t-next",
          goal: "Something else",
          why: "next in line",
          priority: 2,
          suggested_opener: "And what happens after Discovery?",
          followups: [],
        },
      ],
    };
    // Four vague answers: the model wants to probe every time. Three must land, the fourth must not.
    const llm = new FakeLLMProvider([
      OPENING, // the briefed session's opening turn (P18)
      ...Array.from({ length: 4 }, (_, i) =>
        decision({
          classification: "vague",
          action: "probe",
          utterance: `Probe ${i + 1}?`,
          active_thread_id: stageThread,
        }),
      ),
    ]);
    const runner = new Runner(brief, llm, clock);
    await runner.start();

    for (let i = 1; i <= 3; i += 1) {
      const turn = await runner.respond("It depends.");
      expect(turn.effectiveAction, `probe ${i} should be allowed`).toBe("probe");
      expect(runner.session.probeCount(stageThread)).toBe(i);
    }
    expect(runner.session.probeBudgetExhausted(stageThread)).toBe(true);

    // The 4th attempt hits the budget: the guard covers the stage and moves on.
    const fourth = await runner.respond("Still depends.");
    expect(fourth.effectiveAction).toBe("opener");
    expect(runner.session.isCovered(stageThread)).toBe(true);
    expect(runner.session.currentThreadId).toBe("t-next");
  });

  it("only lists a thread as probed once it has HIT its budget, so the model still has room", async () => {
    const stageThread = "thread.missing_field.stg.build.activities";
    const brief: SessionBrief = {
      ...seededBrief(),
      open_threads: [
        {
          id: stageThread,
          goal: "Walk the Build stage",
          why: "spine",
          priority: 1,
          suggested_opener: "What happens during 'Build'?",
          followups: [],
        },
      ],
    };
    const llm = new FakeLLMProvider([
      OPENING, // the briefed session's opening turn (P18)
      decision({
        classification: "vague",
        action: "probe",
        utterance: "Say more?",
        active_thread_id: stageThread,
      }),
    ]);
    const runner = new Runner(brief, llm, clock);
    await runner.start();
    await runner.respond("It varies.");

    // Probed once of three — the prompt must NOT yet tell the model to stop probing it.
    expect(runner.session.probeCount(stageThread)).toBe(1);
    expect(runner.session.probedIds()).toEqual([]);
  });
});

describe("the interview is lifecycle-anchored, not day-anchored (P15b)", () => {
  it("has no cold-start opener mentioning a day", () => {
    for (const opener of COLD_START_OPENERS) {
      expect(opener.toLowerCase(), opener).not.toMatch(/\bday\b/);
      expect(opener.toLowerCase(), opener).not.toMatch(/\bdaily\b/);
      expect(opener.toLowerCase(), opener).not.toMatch(/\bmorning\b/);
    }
  });

  it("asks about the journey of one piece of work, and about cadence", () => {
    const all = COLD_START_OPENERS.join(" ").toLowerCase();
    expect(all).toContain("one piece of work");
    expect(all).toContain("on every project");
  });

  it("tells the model the unit of structure is the stage, and forbids the calendar day", () => {
    expect(SYSTEM_PROMPT).toContain("STAGE");
    expect(SYSTEM_PROMPT).toContain("DO NOT organise anything around a calendar day");
    expect(SYSTEM_PROMPT).toContain("NEVER assume these; discover theirs");
    // Two passes: map first, then one stage at a time.
    expect(SYSTEM_PROMPT).toContain("PASS A");
    expect(SYSTEM_PROMPT).toContain("PASS B");
    // Expectations are recorded as stated, never reconciled away — the P15c signal.
    expect(SYSTEM_PROMPT).toContain("record it as stated");
  });

  it("still forbids leading with pain-point questions, and keeps the spoken-length cap", () => {
    expect(SYSTEM_PROMPT).toContain("most difficult/frustrating part");
    expect(SYSTEM_PROMPT).toContain("under 30 words");
  });
});

describe("a denial is final, and roles are never assumed (P17a)", () => {
  // Both rules come from the same two field sessions. A Business Analyst was asked about a role he
  // had already denied twice — "I told you I do not act as a delivery specialist. Why you're not
  // trying to understand?" — and both testers ended their session early. The brain-side fixes stop
  // the bad thread being *written*; these rules are the second line of defence for when a brief is
  // wrong anyway, which it always eventually will be.
  it("tells the model to drop a whole topic the moment the person disowns it", () => {
    expect(SYSTEM_PROMPT).toContain("accept it the first time");
    expect(SYSTEM_PROMPT).toContain("never raise it, or the role it implies, again this session");
  });

  it("makes the identity block the only authority on which roles someone holds", () => {
    expect(SYSTEM_PROMPT).toContain("ONLY authority on which roles they hold");
    expect(SYSTEM_PROMPT).toContain("Never tell someone they hold a role it does not list");
  });

  it("explains the thread grouping so the model walks a topic instead of a list", () => {
    const brief: SessionBrief = {
      session_id: "s1",
      persona_id: "p1",
      schema_version: "1.0.0",
      cold_start: false,
      persona_summary: "As Solution Architect, you've described 3 activities.",
      open_threads: [
        {
          id: "thread.missing_field.act.review.trigger",
          goal: "Find out what triggers 'Code Review'.",
          why: "w",
          priority: 1,
          suggested_opener: "What kicks off 'Code Review'?",
          followups: [],
        },
      ],
      reserve_threads: [],
    };

    const prompt = buildUserPrompt({
      brief,
      transcript: [],
      covered: [],
      currentThreadId: null,
      probedThreadIds: [],
      closing: false,
    });

    expect(prompt).toContain("SAME piece of work are grouped on purpose");
    expect(prompt).toContain("skip the whole group");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// P18 / WC-29 — the opening question is written, not printed.
//
// The owner was opened with *"It sounds like Solution Architect hands 'Provide Technical Solutions
// and Effort Estimates' over to you"* — the brain's template, verbatim, with a graph index label
// read aloud mid-sentence. `Runner.start()` never called the model, so the one turn that sets the
// tone was the one turn no prompt rule could reach.
// ─────────────────────────────────────────────────────────────────────────────

describe("the opener is scaffolding, and the model is told so (P18)", () => {
  const renderThreads = () =>
    buildUserPrompt({
      brief: seededBrief(),
      transcript: [],
      covered: [],
      currentThreadId: "t1",
      probedThreadIds: [],
      closing: false,
    });

  it("tells the model the quoted name is a label, not something to say aloud", () => {
    const prompt = renderThreads();
    expect(prompt).toContain("machine-written scaffolding");
    expect(prompt).toContain("never read one aloud");
  });

  it("forbids a yes/no opener, because the graph is built from the ANSWER alone", () => {
    // Not a style rule. `ingest_answer` receives `raw_answer` and never sees the question, so a
    // tidier opener that invites "yes" is a strictly worse opener: better sentence, emptier graph.
    expect(renderThreads()).toContain("never a yes/no question");
    expect(SYSTEM_PROMPT).toContain('never a question answerable with "yes" or "no"');
  });

  it("marks the opening turn and names the pinned thread", () => {
    const prompt = buildUserPrompt({
      brief: seededBrief(),
      transcript: [],
      covered: [],
      currentThreadId: "t1",
      probedThreadIds: [],
      closing: false,
      opening: true,
    });
    expect(prompt).toContain("THIS IS THE OPENING TURN");
    expect(prompt).toContain("only this one: t1");
    expect(prompt).toContain("under 40 words");
  });

  it("says nothing about an opening turn on any later turn", () => {
    expect(renderThreads()).not.toContain("THIS IS THE OPENING TURN");
  });

  it("records the model's opener as the question the first answer replies to", async () => {
    const llm = new FakeLLMProvider([
      decision({ action: "opener", utterance: "What sets an order off for you?" }),
      decision({ action: "probe", utterance: "Anything else?", active_thread_id: "t1" }),
    ]);
    const runner = new Runner(seededBrief(), llm, clock);
    await runner.start();
    await runner.respond("An email from the customer.");

    const [entry] = runner.log.build().entries;
    // The Answer Log pairs each answer with what was actually said to elicit it — so the model's
    // words, not the template's, and the filing tag is still the pinned thread.
    expect(entry.agent_utterance).toBe("What sets an order off for you?");
    expect(entry.thread_id).toBe("t1");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Phase 19: a trial conversation cannot be repeated, so nothing said may be lost.
// ─────────────────────────────────────────────────────────────────────────────

/** Fails on the calls named in `failing` (first is 1), otherwise plays the script in order. */
function flaky(script: LiveDecision[], failing: number[]) {
  let call = 0;
  const left = [...script];
  return {
    completeJSON: async () => {
      call += 1;
      if (failing.includes(call)) throw new Error("network down");
      return left.shift();
    },
  };
}

describe("an answer is saved before the live model is called (WC-32)", () => {
  it("keeps the answer when the call fails", async () => {
    const runner = new Runner(seededBrief(), flaky([OPENING], [2]), clock);
    const question = await runner.start();
    await expect(runner.respond("A customer phones in.")).rejects.toThrow("network down");

    const log = runner.log.build();
    expect(log.entries).toEqual([
      {
        thread_id: "t1",
        kind: "guided",
        agent_utterance: question,
        raw_answer: "A customer phones in.",
        audio_ptr: null,
        ts: clock.now(),
      },
    ]);
    expect(validateAnswerLog(log).errors).toEqual([]);
  });

  it("does not log or remember it twice when the person sends it again", async () => {
    const refusal = decision({ classification: "not_mine", utterance: "Understood." });
    const runner = new Runner(seededBrief(), flaky([OPENING, refusal], [2]), clock);
    await runner.start();
    await expect(runner.respond("That's not my work.")).rejects.toThrow();
    await runner.respond("That's not my work.");

    const { entries } = runner.log.build();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ classification: "not_mine", thread_id: "t1" });
    expect(runner.session.transcript).toHaveLength(1);
  });

  it("keeps both when they say something else instead", async () => {
    const runner = new Runner(seededBrief(), flaky([OPENING, decision({})], [2]), clock);
    await runner.start();
    await expect(runner.respond("First.")).rejects.toThrow();
    await runner.respond("Second.");
    expect(runner.log.build().entries.map((e) => e.raw_answer)).toEqual(["First.", "Second."]);
  });

  it("still logs the same short answer to two different questions", async () => {
    const script = [OPENING, decision({}), decision({})];
    const runner = new Runner(seededBrief(), new FakeLLMProvider(script), clock);
    await runner.start();
    await runner.respond("Yes.");
    await runner.respond("Yes.");
    expect(runner.log.build().entries).toHaveLength(2);
  });

  it("is already in the log while the assistant is still thinking", async () => {
    const runner = new Runner(seededBrief(), { completeJSON: () => new Promise(() => {}) }, clock);
    void runner.respond("Said just before End and save.");
    expect(runner.log.build().entries).toHaveLength(1);
  });
});

describe("a session is named by its own start time (WC-36)", () => {
  it("gives two conversations on one brief two names", () => {
    const at = (ts: string) =>
      new Runner(seededBrief(), new FakeLLMProvider([]), { now: () => ts }).log.build().session_id;
    const names = [at("2026-06-28T12:00:01.000Z"), at("2026-06-28T12:00:02.000Z")];
    expect(new Set(names).size).toBe(2);
    expect(names).not.toContain("s_seed");
  });
});
