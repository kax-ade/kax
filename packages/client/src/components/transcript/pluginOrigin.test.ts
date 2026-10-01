/**
 * A plugin's turn, through the **conversion boundary** rather than around it.
 *
 * The daemon tests prove the attribution reaches the event; `hostInstall`'s prove the send carries
 * it. Neither would notice this file's own subject going missing — a `convert.ts` that dropped
 * `pluginOrigin`, or a renderer that drew nothing — so these cases read the metadata a real
 * `eventsToMessages` call produces and assert what a reader would actually see.
 *
 * Three classes, and the third is the one that matters most:
 *
 * - the **identity** reaches the message, bounded and shaped;
 * - the **class** reaches it even when the identity cannot be read, which is the bug an earlier
 *   draft had (a malformed identity took the plugin branch, failed inside it, and set nothing);
 * - a **person's** turn carries neither, and that absence is what the renderer keys on.
 */

import { describe, expect, it } from "vitest";
import type { SessionEventMsg } from "@cadre/protocol";
import { eventsToMessages, type CadrePluginOrigin } from "./convert.js";

function userMessage(data: Record<string, unknown>, seq = 0): SessionEventMsg {
  return {
    type: "session.event",
    sessionId: "s-1",
    seq,
    ts: "2026-09-01T00:00:00.000Z",
    event: { kind: "user_message", data: { userId: "u-1", name: "Ann", text: "hello", ...data } },
  } as SessionEventMsg;
}

/** The `custom` metadata of the one user message a conversion produced. */
function customOf(events: readonly SessionEventMsg[]): Record<string, unknown> {
  const messages = eventsToMessages([...events], "s-1");
  const user = messages.find((message) => message.role === "user");
  expect(user, "one user message").toBeDefined();
  return (user as { metadata: { custom: Record<string, unknown> } }).metadata.custom;
}

const PLUGIN = { pluginId: "cadre.example", contributionId: "cadre.example.view", name: "Example" };

describe("a plugin's turn, as the transcript sees it", () => {
  it("carries the identity and the class", () => {
    const custom = customOf([userMessage({ origin: "plugin", pluginOrigin: PLUGIN })]);
    expect(custom["automationOrigin"]).toBe("plugin");
    expect(custom["pluginOrigin"]).toEqual(PLUGIN satisfies CadrePluginOrigin);
  });

  it("tells an image turn apart by its stamp, not by the paths in its text", () => {
    /*
      **The two image turns are textually identical, and only one of them is a plugin's.**

      `host.sendImage` stages the bytes and sends the prompt plus the staged paths; the composer does
      the same thing for a person who drags a picture in (`withAttachments`). So the *only* thing
      that separates a plugin's screenshot from the person's is the stamp -- and a "fix" that read
      the attachment paths in the text to decide would attribute a person's own pasted picture to a
      plugin. This pins the discriminator to the metadata in both directions.
    */
    const paths = "\n\n/workspace/game/.cadre/attachments/20261001-hero.png";
    const pluginTurn = customOf([userMessage({ origin: "plugin", pluginOrigin: PLUGIN, text: `Improve this sprite${paths}` })]);
    expect(pluginTurn["pluginOrigin"]).toEqual(PLUGIN satisfies CadrePluginOrigin);
    // The same words and the same paths, with no stamp: a person's turn, and it must carry nothing.
    const personTurn = customOf([userMessage({ text: `Improve this sprite${paths}` })]);
    expect(personTurn["automationOrigin"]).toBeUndefined();
    expect(personTurn["pluginOrigin"]).toBeUndefined();
  });

  it("carries the class even when the identity cannot be read", () => {
    /*
      **The regression this pins.** These were one `if`/`else if`: a `{"origin": "plugin"}` whose
      `pluginOrigin` was missing or malformed took the plugin branch, failed the id check inside it,
      and set *neither* key — so a turn that explicitly declared itself machine-authored rendered as
      an ordinary human message. The class is what a reader dispatches on; the identity is an
      enrichment of it, and it must not be able to suppress it.
    */
    for (const broken of [undefined, null, "not an object", {}, { pluginId: "" }, { pluginId: 7 }]) {
      const custom = customOf([userMessage({ origin: "plugin", pluginOrigin: broken })]);
      expect(custom["automationOrigin"], `class survives ${JSON.stringify(broken)}`).toBe("plugin");
      // And no identity is invented from a malformed one.
      expect(custom["pluginOrigin"]).toBeUndefined();
    }
  });

  it("drops a malformed identity field by field rather than wholesale", () => {
    // A usable id with an unusable name is still an attributable turn: the id is the half that
    // matters, and throwing the whole shape away over a bad `name` would lose it.
    const custom = customOf([userMessage({ origin: "plugin", pluginOrigin: { pluginId: "cadre.x", name: 7 } })]);
    expect(custom["pluginOrigin"]).toEqual({ pluginId: "cadre.x" });
  });

  it("bounds the name a manifest chose for itself", () => {
    // A plugin's display name is the plugin's own claim and is bounded nowhere else. One hostile
    // manifest must not be able to make a single transcript row thousands of characters tall.
    const custom = customOf([userMessage({ origin: "plugin", pluginOrigin: { pluginId: "cadre.x", name: "n".repeat(5000) } })]);
    expect((custom["pluginOrigin"] as CadrePluginOrigin).name).toHaveLength(100);
  });

  it("carries CADRE's own automation classes", () => {
    // The neighbours of `plugin` in the open enum, and the reason the field is generic: a loop's
    // turn and a plugin's are the same problem — machine-composed, and not to be drawn as a person's.
    expect(customOf([userMessage({ origin: "loop_fire" })])["automationOrigin"]).toBe("loop_fire");
    expect(customOf([userMessage({ origin: "goal_continuation" })])["automationOrigin"]).toBe("goal_continuation");
  });

  it("carries a class this build has never heard of", () => {
    // `AutomationOrigin` is an open enum: a newer daemon's member must be *reported*, not dropped,
    // and the renderer says "automatically" for one it cannot name. Dropping it would render a
    // machine's turn as a person's, which is the one failure this whole change exists to prevent.
    expect(customOf([userMessage({ origin: "some_future_class" })])["automationOrigin"]).toBe("some_future_class");
  });

  it("says nothing about a person's turn", () => {
    // Absence, not a neutral value: the renderer checks the key, and a turn that carried
    // `automationOrigin: undefined` or an empty string would make that check useless.
    const custom = customOf([userMessage({})]);
    expect(custom["automationOrigin"]).toBeUndefined();
    expect(custom["pluginOrigin"]).toBeUndefined();
    // The author is still there, which is what makes the two comparable at all.
    expect(custom["author"]).toEqual({ userId: "u-1", name: "Ann" });
  });

  it("does not carry an identity for a class that is not plugin", () => {
    // A loop fire with a stray `pluginOrigin` is not a plugin's turn: the class decides, and the
    // identity is read only for the class that has one.
    const custom = customOf([userMessage({ origin: "loop_fire", pluginOrigin: PLUGIN })]);
    expect(custom["automationOrigin"]).toBe("loop_fire");
    expect(custom["pluginOrigin"]).toBeUndefined();
  });
});
