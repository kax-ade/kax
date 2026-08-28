import { describe, it, expect } from "vitest";
import type { SessionSearchHitMsg } from "@cadre/protocol";
import type { MachineCoverage } from "./searchClient.js";
import { computeFacets, groupBySession, sortHits, summarizeCoverage } from "./results.js";

function hit(over: Partial<SessionSearchHitMsg> = {}): SessionSearchHitMsg {
  return {
    sessionId: "s-1",
    machineId: "m-1",
    vendor: "claude",
    ts: "2026-08-20T10:00:00.000Z",
    author: "user",
    kind: "user_message",
    has: [],
    excerpt: "deploy",
    ranges: [],
    score: 1,
    ...over,
  } as SessionSearchHitMsg;
}

const at = (iso: string, over: Partial<SessionSearchHitMsg> = {}) => hit({ ts: iso, ...over });

describe("sortHits", () => {
  const hits = [
    at("2026-08-01T00:00:00.000Z", { excerpt: "old" }),
    at("2026-08-20T00:00:00.000Z", { excerpt: "new" }),
    at("2026-08-10T00:00:00.000Z", { excerpt: "mid" }),
  ];

  it("orders by timestamp both ways", () => {
    expect(sortHits(hits, "newest").map((entry) => entry.excerpt)).toEqual(["new", "mid", "old"]);
    expect(sortHits(hits, "oldest").map((entry) => entry.excerpt)).toEqual(["old", "mid", "new"]);
  });

  it("does not mutate the input", () => {
    const input = [...hits];
    sortHits(input, "newest");
    expect(input.map((entry) => entry.excerpt)).toEqual(["old", "new", "mid"]);
  });

  it("normalizes relevance per machine, so a high-scoring corpus cannot crowd the other out", () => {
    // m-loud scores everything in the hundreds; m-quiet's best hit is a 2. Raw scores would put
    // every m-loud hit above every m-quiet one, including m-loud's own worst.
    const mixed = [
      hit({ machineId: "m-loud", score: 900, excerpt: "loud-best" }),
      hit({ machineId: "m-loud", score: 100, excerpt: "loud-worst" }),
      hit({ machineId: "m-quiet", score: 2, excerpt: "quiet-best" }),
      hit({ machineId: "m-quiet", score: 1, excerpt: "quiet-worst" }),
    ];
    expect(sortHits(mixed, "relevant").map((entry) => entry.excerpt)).toEqual([
      "loud-best",
      "quiet-best",
      "quiet-worst",
      "loud-worst",
    ]);
  });

  it("survives a machine whose scores are all zero", () => {
    const zeros = [
      hit({ machineId: "m-0", score: 0, excerpt: "a", ts: "2026-08-01T00:00:00.000Z" }),
      hit({ machineId: "m-0", score: 0, excerpt: "b", ts: "2026-08-02T00:00:00.000Z" }),
    ];
    expect(sortHits(zeros, "relevant").map((entry) => entry.excerpt)).toEqual(["b", "a"]);
  });

  it("breaks a tie the same way every time", () => {
    const tied = [
      hit({ sessionId: "s-2", excerpt: "b" }),
      hit({ sessionId: "s-1", excerpt: "a" }),
    ];
    expect(sortHits(tied, "newest").map((entry) => entry.excerpt)).toEqual(["a", "b"]);
    expect(sortHits([...tied].reverse(), "newest").map((entry) => entry.excerpt)).toEqual(["a", "b"]);
  });
});

describe("groupBySession", () => {
  it("keeps sorted order and gathers a session's hits together", () => {
    const groups = groupBySession([
      hit({ sessionId: "s-2", excerpt: "one" }),
      hit({ sessionId: "s-1", excerpt: "two" }),
      hit({ sessionId: "s-2", excerpt: "three" }),
    ]);
    expect(groups.map((group) => group.sessionId)).toEqual(["s-2", "s-1"]);
    expect(groups[0]!.hits.map((entry) => entry.excerpt)).toEqual(["one", "three"]);
  });

  it("does not merge the same session id across two machines", () => {
    const groups = groupBySession([
      hit({ sessionId: "s-1", machineId: "m-1" }),
      hit({ sessionId: "s-1", machineId: "m-2" }),
    ]);
    expect(groups).toHaveLength(2);
    expect(groups.map((group) => group.machineId)).toEqual(["m-1", "m-2"]);
  });

  it("carries the denormalized session name and cwd onto the card", () => {
    const [group] = groupBySession([hit({ sessionName: "deploy the relay", cwd: "/srv/cadre" })]);
    expect(group).toMatchObject({ sessionName: "deploy the relay", cwd: "/srv/cadre" });
  });
});

describe("computeFacets", () => {
  const hits = [
    hit({ machineId: "m-1", sessionId: "s-1", author: "user", sessionName: "one" }),
    hit({ machineId: "m-1", sessionId: "s-1", author: "agent", sessionName: "one" }),
    hit({ machineId: "m-2", sessionId: "s-9", author: "user", sessionName: "nine" }),
  ];

  it("counts by machine, session and author, most first", () => {
    const facets = computeFacets(hits);
    expect(facets.machines).toEqual([
      { value: "m-1", label: "m-1", count: 2 },
      { value: "m-2", label: "m-2", count: 1 },
    ]);
    expect(facets.sessions[0]).toMatchObject({ value: "s-1", label: "one", count: 2 });
    expect(facets.authors).toEqual([
      { value: "user", label: "user", count: 2 },
      { value: "agent", label: "agent", count: 1 },
    ]);
  });

  it("labels a machine with its name when the caller knows one", () => {
    const facets = computeFacets(hits, { machineName: (id) => (id === "m-1" ? "studio" : undefined) });
    expect(facets.machines.map((facet) => facet.label)).toEqual(["studio", "m-2"]);
  });
});

describe("summarizeCoverage", () => {
  const row = (over: Partial<MachineCoverage>): MachineCoverage => ({
    machineId: "m-1",
    state: "ok",
    hits: 0,
    scannedSessions: 0,
    scannedBytes: 0,
    truncated: false,
    ...over,
  });

  it("calls a complete answer complete", () => {
    const summary = summarizeCoverage([row({ scannedSessions: 4 }), row({ machineId: "m-2", scannedSessions: 2 })]);
    expect(summary).toMatchObject({ answered: 2, total: 2, partial: false, scannedSessions: 6 });
  });

  it("names the machines that failed and the ones that ran out of budget", () => {
    const summary = summarizeCoverage([
      row({ machineId: "m-1" }),
      row({ machineId: "m-2", state: "failed", error: "timed out" }),
      row({ machineId: "m-3", truncated: true }),
    ]);
    expect(summary.failed).toEqual(["m-2"]);
    expect(summary.truncated).toEqual(["m-3"]);
    expect(summary.partial).toBe(true);
  });

  it("calls the answer partial while a machine has not answered yet", () => {
    // Coverage is summarized on every incremental snapshot, so this is the state between the first
    // machine's reply and the last one's - hits already on screen, one machine still reading its
    // disk. Counting only failures would frame that moment exactly like a finished search.
    const summary = summarizeCoverage([
      row({ machineId: "m-1", scannedSessions: 4 }),
      row({ machineId: "m-2", state: "pending" }),
    ]);
    expect(summary.pending).toEqual(["m-2"]);
    expect(summary.answered).toBe(1);
    expect(summary.partial).toBe(true);
  });
});
