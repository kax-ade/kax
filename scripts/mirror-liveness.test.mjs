import { test } from "node:test";
import assert from "node:assert/strict";
import { classify, entrypointOf, hasExited, parseRegistryEntry, summarize, DAEMON_IDLE_MS } from "./mirror-liveness.mjs";

const NOW = 1_800_000_000_000;
const transcript = (over = {}) => ({ id: "s-1", mtimeMs: NOW - 5_000, entrypoint: "claude-desktop", ...over });

test("parses a registry entry the way the daemon does, and skips what it skips", () => {
  assert.deepEqual(
    parseRegistryEntry('{"pid":42,"sessionId":"s-1","entrypoint":"sdk-cli","startedAt":7}'),
    { pid: 42, sessionId: "s-1", entrypoint: "sdk-cli", startedAt: 7 },
  );
  assert.equal(parseRegistryEntry('{"pid":42,"sessionId":""}'), undefined);
  assert.equal(parseRegistryEntry('{"sessionId":"s-1"}'), undefined);
  assert.equal(parseRegistryEntry("not json"), undefined);
});

test("reads the entrypoint a transcript was written under", () => {
  assert.equal(entrypointOf('{"type":"user","entrypoint":"claude-desktop","x":1}\n'), "claude-desktop");
  assert.equal(entrypointOf('{"type":"summary"}\n'), undefined);
});

/*
 * The case #571 is about: Claude Desktop's CLI does not register, the person is typing, and the
 * roster says nothing runs it. `active` catches it without any registry, which is why it exists.
 */
test("an active conversation with no registry entry reads stale", () => {
  const r = classify({ transcript: transcript(), live: new Set(), now: NOW });
  assert.equal(r.active, true);
  assert.equal(r.registered, false);
  assert.equal(r.predicted.state, "dead");
  assert.equal(r.staleDead, true);
});

test("a registered, active conversation is neither stale nor ended", () => {
  const r = classify({ transcript: transcript(), live: new Set(["s-1"]), now: NOW });
  assert.deepEqual(r.predicted, { state: "occupied", status: "running" });
  assert.equal(r.staleDead, false);
  assert.equal(r.showsEnded, false);
});

/*
 * The finding the harness surfaced: registration does not stop the grey dot. Status is growth, so a
 * conversation left open and quiet past the idle window shows as ended however live its process is.
 */
test("a conversation known open but quiet past the idle window shows as ended", () => {
  const r = classify({
    transcript: transcript({ mtimeMs: NOW - DAEMON_IDLE_MS - 1 }),
    live: new Set(["s-1"]),
    known: true,
    now: NOW,
  });
  assert.equal(r.open, true);
  assert.equal(r.active, false);
  assert.equal(r.predicted.status, "ended");
  assert.equal(r.showsEnded, true);
  assert.equal(r.staleDead, false);
});

test("the daemon's answer, when there is one, outranks the model and is compared with it", () => {
  const r = classify({
    transcript: transcript(),
    live: new Set(["s-1"]),
    daemon: { state: "dead", status: "running" },
    now: NOW,
  });
  assert.equal(r.staleDead, true, "judged on what the roster showed");
  assert.equal(r.modelMismatch, true);
  assert.equal(classify({ transcript: transcript(), live: new Set(), now: NOW }).modelMismatch, undefined);
});

test("a quiet conversation nothing is known to hold is not counted at all", () => {
  const r = classify({ transcript: transcript({ mtimeMs: NOW - 10 * 60_000 }), live: new Set(), now: NOW });
  assert.equal(r.open || r.active, false);
  assert.deepEqual(summarize([r]), []);
});

test("summarizes per entrypoint, keeping subagents apart, with ended judged over open samples only", () => {
  const rows = [
    { id: "a", entrypoint: "sdk-cli", subagent: false, open: true, active: true, staleDead: false, showsEnded: false },
    { id: "a", entrypoint: "sdk-cli", subagent: false, open: true, active: false, staleDead: false, showsEnded: true },
    { id: "b", entrypoint: "sdk-cli", subagent: false, open: false, active: true, staleDead: true, showsEnded: false },
    { id: "c", entrypoint: "sdk-cli", subagent: true, open: false, active: true, staleDead: true, showsEnded: false, modelMismatch: false },
  ];
  assert.deepEqual(summarize(rows), [
    { group: "sdk-cli", conversations: 2, inUseSamples: 3, staleDeadPct: 33.3, openSamples: 2, showsEndedPct: 50, daemonSamples: 0, modelMismatchPct: null, unobservedSamples: 0 },
    { group: "sdk-cli (subagent)", conversations: 1, inUseSamples: 1, staleDeadPct: 100, openSamples: 0, showsEndedPct: null, daemonSamples: 1, modelMismatchPct: 0, unobservedSamples: 0 },
  ]);
});

/*
 * A process that just exited leaves a transcript that grew a moment ago. When the truth is known,
 * that growth must not make the correct `dead` look stale - the false positive the first run hit.
 */
test("known truth outranks recent growth, and driven conversations are summarized apart", () => {
  const exited = classify({ transcript: transcript(), live: new Set(), known: false, now: NOW });
  assert.equal(exited.active, true);
  assert.equal(exited.driven, true);
  assert.equal(exited.staleDead, false);
  const held = classify({ transcript: transcript(), live: new Set(["s-1"]), known: true, now: NOW });
  assert.deepEqual(summarize([exited, held]).map((g) => [g.group, g.inUseSamples]), [["driven claude-desktop", 1]]);
});

test("a conversation seen registered earlier and gone now is not counted as in use", () => {
  const r = classify({ transcript: transcript(), live: new Set(), exited: true, now: NOW });
  assert.equal(r.active, true);
  assert.equal(r.staleDead, false);
  assert.deepEqual(summarize([r]), []);
});

/*
 * "Shows ended while open" is claimed only for a conversation known to be open. Growth alone is not
 * that: a passive run cannot tell an unregistered client that is still there from one that closed,
 * so a grey dot over it is not counted as wrong.
 */
test("a grey dot over a conversation only known to be active is not counted as shown-ended", () => {
  const r = classify({ transcript: transcript(), live: new Set(), daemon: { state: "dead", status: "ended" }, now: NOW });
  assert.equal(r.open, false);
  assert.equal(r.showsEnded, false);
  assert.equal(r.staleDead, true);
});

/*
 * Review finding: a registry entry that disappears is not proof the conversation exited. If the
 * transcript keeps growing after it vanished, something unregistered is writing it - the failure
 * this harness exists to catch - and it must stay in the denominator.
 */
test("a registry entry that vanished while the transcript keeps growing is not an exit", () => {
  assert.equal(hasExited({ lastLiveMs: NOW - 20_000, registered: false, mtimeMs: NOW - 30_000 }), true);
  assert.equal(hasExited({ lastLiveMs: NOW - 20_000, registered: false, mtimeMs: NOW - 5_000 }), false);
  assert.equal(hasExited({ lastLiveMs: NOW - 20_000, registered: true, mtimeMs: NOW - 30_000 }), false);
  assert.equal(hasExited({ lastLiveMs: undefined, registered: false, mtimeMs: NOW - 30_000 }), false);
  const writing = classify({
    transcript: transcript(),
    live: new Set(),
    exited: hasExited({ lastLiveMs: NOW - 20_000, registered: false, mtimeMs: NOW - 5_000 }),
    now: NOW,
  });
  assert.equal(writing.staleDead, true);
  assert.equal(summarize([writing])[0].inUseSamples, 1);
});

/*
 * Review finding: a session the asked daemon did not list was not shown as anything, so the model's
 * prediction must not stand in for it in the percentages.
 */
test("a session the daemon did not list is unobserved and in no denominator", () => {
  const r = classify({
    transcript: transcript({ mtimeMs: NOW - DAEMON_IDLE_MS - 1 }),
    live: new Set(),
    daemonAsked: true,
    known: true,
    now: NOW,
  });
  assert.equal(r.unobserved, true);
  assert.equal(r.staleDead, false);
  assert.equal(r.showsEnded, false);
  const [g] = summarize([r]);
  assert.deepEqual([g.inUseSamples, g.openSamples, g.unobservedSamples, g.staleDeadPct], [0, 0, 1, null]);
  // Without a daemon at all, the model is all there is, and it is what the harness reports.
  assert.equal(classify({ transcript: transcript({ mtimeMs: NOW - DAEMON_IDLE_MS - 1 }), live: new Set(), known: true, now: NOW }).showsEnded, true);
});

test("a fractional startedAt is read as absent, as the daemon's as_i64 reads it", () => {
  assert.equal(parseRegistryEntry('{"pid":42,"sessionId":"s-1","startedAt":7.5}').startedAt, undefined);
});
