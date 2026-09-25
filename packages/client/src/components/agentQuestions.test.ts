import { describe, expect, it } from "vitest";
import type { SessionEventMsg } from "@cadre/protocol";
import { agentQuestionState } from "./agentQuestions.js";

let seq = 0;
function event(kind: string, data: unknown): SessionEventMsg {
  seq += 1;
  return {
    type: "session.event",
    sessionId: "s1",
    event: { seq, ts: new Date(seq).toISOString(), kind, data },
  } as unknown as SessionEventMsg;
}

function ask(requestId: string, overrides: Record<string, unknown> = {}): SessionEventMsg {
  return event("agent_question", {
    requestId,
    vendorTool: "AskUserQuestion",
    allowNotes: true,
    questions: [
      {
        id: "q0",
        prompt: "Which auth method?",
        header: "Auth",
        kind: "select",
        allowOther: true,
        options: [
          { id: "q0o0", label: "OAuth", description: "Delegated." },
          { id: "q0o1", label: "JWT" },
        ],
      },
    ],
    ...overrides,
  });
}

describe("agentQuestionState", () => {
  it("reads the ask into the shape the card renders", () => {
    const state = agentQuestionState([ask("r1")]);
    expect(state.requestId).toBe("r1");
    expect(state.vendorTool).toBe("AskUserQuestion");
    expect(state.allowNotes).toBe(true);
    expect(state.blocking).toBe(true);
    expect(state.questions).toHaveLength(1);
    expect(state.questions[0]?.options.map((o) => o.label)).toEqual(["OAuth", "JWT"]);
    // Absent on the wire stays absent, rather than becoming an empty string a card would render as
    // a blank preview box.
    expect(state.questions[0]?.options[1]?.description).toBeUndefined();
  });

  it("marks an answer the daemon recorded as local (#893)", () => {
    const state = agentQuestionState([
      ask("r1"),
      event("question_answered", {
        requestId: "r1", userId: "u1", name: "Ada", outcome: "skipped", answers: [], origin: "local",
      }),
    ]);
    expect(state.resolution?.name).toBe("Ada");
    expect(state.resolution?.local).toBe(true);
  });

  it("stops blocking once answered, and names who answered with the labels they chose", () => {
    const state = agentQuestionState([
      ask("r1"),
      event("question_answered", {
        requestId: "r1",
        userId: "u1",
        name: "Ada",
        outcome: "answered",
        answers: [{ questionId: "q0", optionIds: ["q0o0"] }],
        notes: "prefer PKCE",
      }),
    ]);
    expect(state.blocking).toBe(false);
    expect(state.resolution?.name).toBe("Ada");
    expect(state.resolution?.outcome).toBe("answered");
    // Labels, not the synthetic ids on the wire: the record a person reads has to say "OAuth".
    expect(state.resolution?.chosen.get("q0")).toEqual(["OAuth"]);
    expect(state.resolution?.notes).toBe("prefer PKCE");
    // The card stays on screen as the record rather than vanishing.
    expect(state.pending).toBeDefined();
  });

  it("carries a custom answer through as its own text", () => {
    const state = agentQuestionState([
      ask("r1"),
      event("question_answered", {
        requestId: "r1",
        userId: "u1",
        name: "Ada",
        outcome: "answered",
        answers: [{ questionId: "q0", optionIds: [], other: "Entra ID" }],
      }),
    ]);
    expect(state.resolution?.chosen.get("q0")).toEqual(["Entra ID"]);
  });

  it("records a skip as a decision somebody made, not as an absence", () => {
    const state = agentQuestionState([
      ask("r1"),
      event("question_answered", {
        requestId: "r1",
        userId: "u1",
        name: "Ada",
        outcome: "skipped",
        answers: [],
      }),
    ]);
    expect(state.resolution?.outcome).toBe("skipped");
    expect(state.resolution?.name).toBe("Ada");
    expect(state.withdrawal).toBeUndefined();
    expect(state.blocking).toBe(false);
  });

  it("never renders a withdrawal as somebody's answer", () => {
    const state = agentQuestionState([
      ask("r1"),
      event("permission_withdrawn", {
        requestId: "r1",
        cause: "expired",
        reason: "no one answered within 600s",
      }),
    ]);
    // The distinction the separate event kind exists for: nobody answered, and no name may appear.
    expect(state.resolution).toBeUndefined();
    expect(state.withdrawal?.reason).toBe("no one answered within 600s");
    expect(state.blocking).toBe(false);
  });

  it("shows the newest unanswered question and falls back to the older one", () => {
    const events = [ask("r1"), ask("r2")];
    // A stack: the newest is offered first.
    expect(agentQuestionState(events).requestId).toBe("r2");

    const answered = [
      ...events,
      event("question_answered", {
        requestId: "r2",
        userId: "u1",
        name: "Ada",
        outcome: "answered",
        answers: [{ questionId: "q0", optionIds: ["q0o0"] }],
      }),
    ];
    const next = agentQuestionState(answered);
    // Nothing is unreachable: answering the newer surfaces the older rather than hiding it, and the
    // composer stays disabled until the stack is empty.
    expect(next.requestId).toBe("r1");
    expect(next.blocking).toBe(true);
  });

  it("keeps a question with an unreadable kind rather than dropping the event", () => {
    // The wire's `kind` is an open enum, so a newer agent can ask in a shape this build has never
    // seen. Dropping it would leave a session blocked with nothing on screen to explain why.
    const state = agentQuestionState([
      ask("r1", {
        questions: [{ id: "q0", prompt: "How much?", kind: "number", allowOther: false, options: [] }],
      }),
    ]);
    expect(state.blocking).toBe(true);
    expect(state.questions[0]?.kind).toBe("number");
  });

  it("has nothing to say about a transcript with no questions", () => {
    const state = agentQuestionState([event("assistant_text", { text: "hi" })]);
    expect(state.pending).toBeUndefined();
    expect(state.blocking).toBe(false);
  });
});
