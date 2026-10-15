import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import type { SessionEventMsg } from "@cadre/protocol";

import { TranscriptRuntimeProvider, TranscriptThread } from "./Transcript.js";

/**
 * **The reader's own turns say "You", even when an earlier install of this app sent them.**
 *
 * A local install mints its id at random (`gui-…`, now `local-…`) and mints a new one whenever its
 * settings are lost, so a person's earlier turns can carry an id that is no longer theirs — and the
 * transcript used to print that id as a stranger's name ("gui-4k2j9x").
 */
function evt(seq: number, data: unknown): SessionEventMsg {
  return { type: "session.event", sessionId: "s-1", seq, ts: "2026-10-15T10:00:00Z", event: { kind: "user_message", data } };
}

function speakers(events: SessionEventMsg[], onThisMachine: boolean): string[] {
  const { container } = render(
    <TranscriptRuntimeProvider events={events} sessionId="s-1" viewerUserId="local-abcd1234" ownsLocalInstallTurns={onThisMachine}>
      <TranscriptThread />
    </TranscriptRuntimeProvider>,
  );
  return [...container.querySelectorAll("[data-turn-speaker]")].map((node) => node.textContent ?? "");
}

describe("whose turn it is", () => {
  it("calls a turn from an earlier install of this app on this machine You", () => {
    expect(speakers([evt(0, { userId: "gui-4k2j9x", name: "gui-4k2j9x", text: "hi" })], true)).toEqual(["You"]);
  });

  it("calls the current install's turn You", () => {
    expect(speakers([evt(0, { userId: "local-abcd1234", name: "liu", text: "hi" })], false)).toEqual(["You"]);
  });

  it("names a local install's turn on another machine by its author, not You", () => {
    expect(speakers([evt(0, { userId: "gui-4k2j9x", name: "ana", text: "hi" })], false)).toEqual(["ana"]);
  });

  it("never claims a relay user's turn as the reader's", () => {
    expect(speakers([evt(0, { userId: "usr_9f8e", name: "Bo", text: "hi" })], true)).toEqual(["Bo"]);
  });
});
