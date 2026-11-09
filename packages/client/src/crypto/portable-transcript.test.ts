// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PORTABLE_UNKNOWN_PHASE, PortableTranscriptError, readPortableTranscript } from "./portable-transcript.js";

/**
 * The version-2 projection — an ATIF trajectory — read by the production reader.
 *
 * The fixture is the **Rust producer's own golden output** (`crates/cadre-adapter/src/atif.rs`
 * writes `trajectory.json` from `events.json`, and fails when it would write anything else), so
 * this holds the two languages to one document: the events the daemon mapped are the events the
 * page recovers, member for member.
 */

const FIXTURE = new URL("../../../../crates/cadre-adapter/tests/fixtures/atif/", import.meta.url);
const golden = readFileSync(new URL("trajectory.json", FIXTURE), "utf8");
const input = JSON.parse(readFileSync(new URL("events.json", FIXTURE), "utf8")) as Array<{
  ts: string;
  event: { kind: string; data?: unknown };
}>;

function mutate(edit: (doc: Record<string, any>) => void, source: string = golden): string {
  const doc = JSON.parse(source) as Record<string, any>;
  edit(doc);
  return JSON.stringify(doc);
}

describe("an ATIF projection's media", () => {
  // The Rust builder's projection of a Claude session holding a pasted image ("PASTED"), a tool's
  // screenshot ("SCREENSHOT") and an image sent alone ("ALONE"), under a budget that fits the two
  // newest — and the `session.history` events it must come back to.
  const mediaGolden = readFileSync(new URL("media-trajectory.json", FIXTURE), "utf8");
  const history = JSON.parse(readFileSync(new URL("media-history.json", FIXTURE), "utf8")) as Array<{
    ts: string;
    event: { kind: string; data?: unknown };
  }>;
  const b64 = (text: string) => Buffer.from(text).toString("base64");
  const read = readPortableTranscript(mediaGolden);
  const strip = (data: unknown) => {
    const { attachments: _, ...rest } = data as Record<string, unknown>;
    return rest;
  };

  it("restores the history exactly, the screenshot's base64 swapped back into its output", () => {
    const real = read.events.filter((e) => (e.data as { text?: string }).text !== "");
    expect(real.map((e) => ({ kind: e.kind, data: strip(e.data), occurredAt: e.occurredAt }))).toEqual(
      history.map(({ ts, event }) => ({ kind: event.kind, data: event.data, occurredAt: ts })),
    );
    const result = read.events.find((e) => e.kind === "tool_result");
    expect((result?.data as { output: string }).output).toContain(b64("SCREENSHOT"));
  });

  it("puts a pasted image on its turn — or says it was not archived", () => {
    const prompt = read.events.find((e) => (e.data as { text?: string }).text === "what is this?");
    expect((prompt?.data as { attachments: unknown }).attachments).toEqual([
      { id: expect.stringMatching(/^[0-9a-f]{64}$/), mediaType: "image/png", size: 6, missing: "over-budget" },
    ]);
    const alone = read.events.find((e) => e.kind === "user_message" && (e.data as { text?: string }).text === "");
    expect((alone?.data as { attachments: unknown }).attachments).toEqual([
      { id: expect.stringMatching(/^[0-9a-f]{64}$/), mediaType: "image/png", size: 5, base64: b64("ALONE") },
    ]);
    expect(read.info.missingMedia).toBe(1);
  });

  it("blanks an in-band image whose bytes are not in the bundle, rather than leaving a token", () => {
    const text = mutate((doc) => {
      doc.extra.cadre.assets = {};
    }, mediaGolden);
    const result = readPortableTranscript(text).events.find((e) => e.kind === "tool_result");
    const output = (result?.data as { output: string }).output;
    expect(output).not.toContain("cadre-asset:");
    expect(output).toContain('"data":""');
    expect(readPortableTranscript(text).info.missingMedia).toBe(3);
  });

  it("lists a missing screenshot on its result, so its row can say what was there", () => {
    const text = mutate((doc) => {
      doc.extra.cadre.assets = {};
    }, mediaGolden);
    const result = readPortableTranscript(text).events.find((e) => e.kind === "tool_result");
    expect((result?.data as { attachments: unknown }).attachments).toEqual([
      expect.objectContaining({ mediaType: "image/png", missing: "unreadable" }),
    ]);
  });

  it("will not let a crafted document swap one asset back into gigabytes", () => {
    // One 1M-character asset named a hundred times: 100M characters restored, past the limit.
    const text = mutate((doc) => {
      const [sha] = Object.keys(doc.extra.cadre.assets).filter((key) =>
        JSON.stringify(doc.steps).includes(`cadre-asset:sha256:${key}`),
      );
      doc.extra.cadre.assets[sha as string].data = "A".repeat(1024 * 1024);
      const walk = (value: any): void => {
        if (Array.isArray(value)) value.forEach(walk);
        else if (value && typeof value === "object") {
          if (value.type === "text" && typeof value.text === "string" && value.text.includes("cadre-asset:")) {
            value.text = Array.from({ length: 100 }, () => `"cadre-asset:sha256:${sha as string}"`).join(",");
          }
          Object.values(value).forEach(walk);
        }
      };
      walk(doc.steps);
    }, mediaGolden);
    const read = readPortableTranscript(text);
    const output = (read.events.find((e) => e.kind === "tool_result")?.data as { output: string }).output;
    expect(output.length).toBeLessThan(10_000);
    expect(read.info.missingMedia).toBeGreaterThan(0);
  });
});

describe("an ATIF projection's facts", () => {
  // The Rust builder's projection of `tests/fixtures/atif/subagents/s1.jsonl`: a session whose
  // transcript names a subagent, with the CLI version, two calls' usage and the embedded
  // trajectory. The reader renders the parent's history and must not choke on any of it.
  const facts = JSON.parse(readFileSync(new URL("facts-trajectory.json", FIXTURE), "utf8")) as {
    agent: { version: string };
    extra: { cadre: { subagents?: { embedded: number; omitted: number } } };
    subagent_trajectories: unknown[];
  };

  it("renders the delegated history like any other, ignoring the facts beside it", () => {
    const read = readPortableTranscript(JSON.stringify(facts));
    const texts = read.events
      .filter((e) => e.kind === "assistant_text")
      .map((e) => (e.data as { text: string }).text);
    expect(texts).toEqual(["working", "finished"]);
    expect(read.events.some((e) => e.kind === "user_message")).toBe(true);
    // The subagent's own turns are not the parent's history; they belong to its trajectory.
    expect(texts).not.toContain("the work is done");
  });

  it("reads a document whose agent version and metrics it does not surface", () => {
    expect(facts.agent.version).toBe("2.1.280");
    expect(facts.extra.cadre.subagents).toEqual({ embedded: 1, omitted: 0 });
    expect(facts.subagent_trajectories).toHaveLength(1);
    // Nothing in the reader's output depends on them: the same events, whatever they say.
    const withFacts = readPortableTranscript(JSON.stringify(facts)).events;
    const stripped = JSON.parse(JSON.stringify(facts)) as Record<string, any>;
    delete stripped.subagent_trajectories;
    delete stripped.extra.cadre.subagents;
    expect(readPortableTranscript(JSON.stringify(stripped)).events).toEqual(withFacts);
  });
});

describe("an ATIF projection", () => {
  it("recovers exactly the events the daemon mapped, in order", () => {
    const read = readPortableTranscript(golden);
    const expected = input.map(({ ts, event }) =>
      // `acme.deploy` is the one kind this build does not know; it is the generic row, checked below.
      event.kind === "acme.deploy"
        ? expect.objectContaining({ kind: "status", occurredAt: ts })
        : { kind: event.kind, data: event.data, occurredAt: ts },
    );
    expect(read.events).toEqual(expected);
    expect(read.info).toEqual({ provider: "claude", revision: 1, complete: true, omittedEvents: 0, missingMedia: 0 });
  });

  it("draws an unknown kind as a generic row naming the provider", () => {
    const unknown = readPortableTranscript(golden).events.find(
      (e) => (e.data as { phase?: string }).phase === PORTABLE_UNKNOWN_PHASE,
    );
    expect(unknown?.data).toEqual({
      phase: PORTABLE_UNKNOWN_PHASE,
      detail: { provider: "claude", kind: "acme.deploy", preview: JSON.stringify({ target: "prod" }) },
    });
  });

  it("costs a malformed step its own events, never the archive's", () => {
    const text = mutate((doc) => {
      doc.steps[1].source = "nobody";
    });
    const read = readPortableTranscript(text);
    expect(read.events.some((e) => e.kind === "user_message" && (e.data as { text?: string }).text === "fix the build")).toBe(false);
    expect(read.events).toHaveLength(input.length - 1);
  });

  it("restores a tool input that has an own __proto__ member", () => {
    // `z.record` rebuilds the object it validates and drops this key, so the arguments must come
    // back from the document as parsed, not from the validated copy.
    const text = golden.replace('"command": "cargo build"', '"__proto__": { "key": 1 },\n                "command": "cargo build"');
    expect(text).not.toBe(golden);
    const call = readPortableTranscript(text).events.find(
      (e) => e.kind === "tool_call" && (e.data as { toolCallId?: string }).toolCallId === "t1",
    );
    const input = (call?.data as { input: Record<string, unknown> }).input;
    expect(Object.keys(input)).toEqual(["__proto__", "command"]);
    expect(Object.getOwnPropertyDescriptor(input, "__proto__")?.value).toEqual({ key: 1 });
  });

  it("reads a step holding more records than a call's argument list can", () => {
    const records = Array.from({ length: 150_000 }, (_, i) => ({ seq: i, ts: "2026-10-01T00:00:00.000Z", kind: "assistant_text" }));
    const text = mutate((doc) => {
      doc.steps = [{ step_id: 1, source: "agent", message: "", extra: { cadre: { events: records } } }];
    });
    expect(readPortableTranscript(text).events).toHaveLength(150_000);
  });

  it("refuses a newer major version rather than guessing", () => {
    const newer = mutate((doc) => {
      doc.extra.cadre.version = 3;
    });
    expect(() => readPortableTranscript(newer)).toThrow(PortableTranscriptError);
    expect(() => readPortableTranscript(mutate((doc) => (doc.schema_version = "ATIF-v2.0")))).toThrow(
      expect.objectContaining({ reason: "newer-version" }),
    );
  });

  it("refuses an ATIF trajectory CADRE did not write", () => {
    const foreign = mutate((doc) => {
      delete doc.extra;
    });
    expect(() => readPortableTranscript(foreign)).toThrow(expect.objectContaining({ reason: "not-a-projection" }));
  });
});
