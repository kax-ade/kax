import { describe, expect, it } from "vitest";
import { buildMentionCandidates } from "./mentionCandidates.js";

const ME = "u-me";

describe("buildMentionCandidates", () => {
  it("puts the reader first and marks them", () => {
    const out = buildMentionCandidates(
      [
        { userId: "u-ana", name: "Ana" },
        { userId: ME, name: "Me" },
      ],
      [],
      ME,
    );
    expect(out.map((entry) => entry.userId)).toEqual([ME, "u-ana"]);
    expect(out[0]?.self).toBe(true);
  });

  /**
   * `self` is not a display detail: the row that says `(You)` and the sort that hoists it read the
   * same field, so a candidate carrying it wrongly would show one thing and rank as another.
   */
  it("marks nobody else, whatever their name", () => {
    const out = buildMentionCandidates([{ userId: "u-ana", name: "Me" }], [], ME);
    expect(out[0]?.self).toBeUndefined();
  });

  it("keeps online before offline, and sorts each group by name", () => {
    const out = buildMentionCandidates(
      [
        { userId: "u-zoe", name: "Zoe" },
        { userId: "u-ana", name: "Ana" },
      ],
      [
        { userId: "u-bob", name: "Bob" },
        { userId: "u-al", name: "Al" },
      ],
      ME,
    );
    expect(out.map((entry) => entry.name)).toEqual(["Ana", "Zoe", "Al", "Bob"]);
    expect(out.map((entry) => entry.online)).toEqual([true, true, false, false]);
  });

  /**
   * The case that only became reachable when the reader stopped being skipped: one human attached
   * from two clients is two *viewers* under one `userId`. Two rows would mean duplicate React keys
   * and two `option` ids `aria-activedescendant` cannot tell apart.
   */
  it("offers one row per person however many connections they hold", () => {
    const out = buildMentionCandidates(
      [
        { userId: ME, name: "Me" },
        { userId: ME, name: "Me" },
        { userId: "u-ana", name: "Ana" },
        { userId: "u-ana", name: "Ana" },
      ],
      [],
      ME,
    );
    expect(out).toHaveLength(2);
    expect(out.map((entry) => entry.userId)).toEqual([ME, "u-ana"]);
  });

  /** An attached person is online, and the directory's copy of them must not add a second row. */
  it("prefers presence over the directory for the same person", () => {
    const out = buildMentionCandidates(
      [{ userId: "u-ana", name: "Ana" }],
      [{ userId: "u-ana", name: "Ana Stale" }],
      ME,
    );
    expect(out).toEqual([{ userId: "u-ana", name: "Ana", online: true }]);
  });

  /**
   * The reader reached only through the directory — no presence row for them at all, which is what
   * a client that has attached to nothing yet sees. They are still themselves.
   */
  it("marks the reader when only the directory knows them", () => {
    const out = buildMentionCandidates([], [{ userId: ME, name: "Me" }], ME);
    expect(out).toEqual([{ userId: ME, name: "Me", online: false, self: true }]);
  });

  it("offers nothing when nobody is known", () => {
    expect(buildMentionCandidates([], [], ME)).toEqual([]);
  });
});
