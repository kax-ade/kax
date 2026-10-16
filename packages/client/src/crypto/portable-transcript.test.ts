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

function mutate(edit: (doc: Record<string, any>) => void): string {
  const doc = JSON.parse(golden) as Record<string, any>;
  edit(doc);
  return JSON.stringify(doc);
}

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
    expect(read.info).toEqual({ provider: "claude", revision: 1, complete: true, omittedEvents: 0 });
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
