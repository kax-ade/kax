import { describe, expect, it } from "vitest";
import type { MentionRef } from "@cadre/protocol";
import {
  badgeLabel,
  pendingFor,
  resolveMention,
  segmentMessage,
  type KnownUser,
  type MentionContext,
} from "./mentions.js";

const RELAY = "https://relay.test";

function directory(...users: KnownUser[]): ReadonlyMap<string, KnownUser> {
  return new Map(users.map((user) => [user.userId, user]));
}

function context(over: Partial<MentionContext> = {}): MentionContext {
  return { relayUrl: RELAY, directory: directory({ userId: "u-2", name: "Bob" }), ...over };
}

function mention(over: Partial<MentionRef> = {}): MentionRef {
  return { userId: "u-2", name: "Bob", relayUrl: RELAY, start: 0, len: 4, ...over };
}

describe("resolveMention", () => {
  it("links somebody this relay knows, under their current name", () => {
    // The rename case: the message stored "Bob Chen", the directory now says "bchen".
    const resolved = resolveMention(
      mention({ name: "Bob Chen" }),
      context({ directory: directory({ userId: "u-2", name: "bchen" }) }),
    );
    expect(resolved).toEqual({ state: "linked", userId: "u-2", display: "bchen" });
  });

  it("falls back to the snapshot name for somebody who has left", () => {
    const resolved = resolveMention(mention({ name: "Bob Chen" }), context({ directory: directory() }));
    expect(resolved).toEqual({ state: "departed", userId: "u-2", display: "Bob Chen" });
  });

  it("marks a mention minted on another relay as foreign, even when the id collides", () => {
    // The defect this state exists to prevent: `u-2` here is a *different person* from `u-2` there,
    // so resolving against the local directory would name the wrong human with full confidence.
    const resolved = resolveMention(
      mention({ name: "Other Bob", relayUrl: "https://other.test" }),
      context(),
    );
    expect(resolved).toEqual({
      state: "foreign", userId: "u-2", display: "Other Bob", relayUrl: "https://other.test",
    });
  });

  it("treats a trailing slash as the same relay", () => {
    const resolved = resolveMention(mention({ relayUrl: `${RELAY}/` }), context());
    expect(resolved.state).toBe("linked");
  });

  it("treats two daemon-local identities as the same namespace", () => {
    // The no-relay case must not read as cross-relay, or every mention on a local daemon is foreign.
    const resolved = resolveMention(
      mention({ relayUrl: undefined }),
      context({ relayUrl: undefined }),
    );
    expect(resolved.state).toBe("linked");
  });

  it("treats a daemon-local mention seen through a relay as foreign", () => {
    const resolved = resolveMention(mention({ relayUrl: undefined }), context());
    expect(resolved.state).toBe("foreign");
  });
});

describe("segmentMessage", () => {
  it("returns one text run when there are no mentions", () => {
    expect(segmentMessage("run the tests", [], context())).toEqual([
      { kind: "text", text: "run the tests" },
    ]);
  });

  it("returns nothing for an empty message", () => {
    expect(segmentMessage("", undefined, context())).toEqual([]);
  });

  it("splits a leading mention from the rest", () => {
    const segments = segmentMessage("@Bob can you look?", [mention()], context());
    expect(segments).toEqual([
      { kind: "mention", text: "@Bob", resolution: { state: "linked", userId: "u-2", display: "Bob" } },
      { kind: "text", text: " can you look?" },
    ]);
  });

  it("substitutes a renamed user, even when the new name is a different length", () => {
    // Re-emitting `@` + the live name is what makes this work; slicing the span would show "Bob".
    const segments = segmentMessage(
      "@Bob can you look?",
      [mention()],
      context({ directory: directory({ userId: "u-2", name: "Roberta Chen-Smith" }) }),
    );
    expect(segments[0]).toEqual({
      kind: "mention",
      text: "@Roberta Chen-Smith",
      resolution: { state: "linked", userId: "u-2", display: "Roberta Chen-Smith" },
    });
    expect(segments[1]).toEqual({ kind: "text", text: " can you look?" });
  });

  it("indexes by scalar value, so an earlier emoji does not shift the span", () => {
    // With `String.prototype.slice` the surrogate pair counts twice and the mention is painted one
    // character late — the failure mode that only appears on non-ASCII input.
    const segments = segmentMessage("👋 @Bob hi", [mention({ start: 2, len: 4 })], context());
    expect(segments).toEqual([
      { kind: "text", text: "👋 " },
      { kind: "mention", text: "@Bob", resolution: { state: "linked", userId: "u-2", display: "Bob" } },
      { kind: "text", text: " hi" },
    ]);
  });

  it("handles two mentions and the text between them", () => {
    const segments = segmentMessage(
      "@Bob and @Cara please look",
      [mention({ start: 0, len: 4 }), mention({ userId: "u-9", name: "Cara", start: 9, len: 5 })],
      context({ directory: directory({ userId: "u-2", name: "Bob" }, { userId: "u-9", name: "Cara" }) }),
    );
    expect(segments.map((s) => s.text)).toEqual(["@Bob", " and ", "@Cara", " please look"]);
  });

  it("skips a span that runs past the end rather than clamping it", () => {
    // Rendering a guess over somebody's words is worse than rendering their words.
    expect(segmentMessage("@Bob", [mention({ len: 99 })], context())).toEqual([
      { kind: "text", text: "@Bob" },
    ]);
  });

  it("skips a span that overlaps the one before it", () => {
    const segments = segmentMessage(
      "@Bob hi",
      [mention({ start: 0, len: 4 }), mention({ userId: "u-9", name: "X", start: 2, len: 3 })],
      context(),
    );
    expect(segments.map((s) => s.text)).toEqual(["@Bob", " hi"]);
  });

  it("does not mutate the caller's array", () => {
    const mentions = [mention({ start: 9, len: 5 }), mention({ start: 0, len: 4 })];
    segmentMessage("@Bob and @Cara", mentions, context());
    expect(mentions[0]?.start).toBe(9);
  });
});

describe("pendingFor", () => {
  it("reads a count for this user", () => {
    expect(pendingFor({ "u-2": 3 }, "u-2")).toBe(3);
  });

  it("treats every kind of absence as zero", () => {
    // The daemon omits anyone at zero *and* omits the session entirely when nothing is outstanding,
    // so three different absences all have to mean the same thing.
    expect(pendingFor(undefined, "u-2")).toBe(0);
    expect(pendingFor({}, "u-2")).toBe(0);
    expect(pendingFor({ "u-9": 2 }, "u-2")).toBe(0);
    expect(pendingFor({ "u-2": 2 }, undefined)).toBe(0);
  });
});

describe("badgeLabel", () => {
  it("has no label below one", () => {
    expect(badgeLabel(0)).toBeUndefined();
    expect(badgeLabel(-1)).toBeUndefined();
  });

  it("counts up to nine and then stops being precise", () => {
    expect(badgeLabel(1)).toBe("1");
    expect(badgeLabel(9)).toBe("9");
    expect(badgeLabel(10)).toBe("9+");
    expect(badgeLabel(4242)).toBe("9+");
  });
});
