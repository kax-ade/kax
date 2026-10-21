import { describe, expect, it } from "vitest";
import type { ConverterMessage } from "./convert.js";
import { followPrepend } from "./Transcript.js";

/**
 * A history page read in the background lands at the front of the transcript while the reader may be
 * scrolled half way up. The window counts from the front, so without `followPrepend` the same
 * request would point at different messages and everything on screen would move.
 *
 * A pure function tested from a table, as `windowStart` and `liveWindowStart` are: jsdom has no
 * layout, so a simulated scroll cannot convince the transcript the reader left the bottom.
 *
 * Its own small file: CI shards by file.
 */

const message = (id: string): ConverterMessage => ({ id, role: "user", content: id }) as ConverterMessage;
const live = Array.from({ length: 300 }, (_, i) => message(`live ${i}`));
const older = Array.from({ length: 50 }, (_, i) => message(`older ${i}`));

describe("followPrepend", () => {
  it("moves the request down with the head when a page lands above a reader scrolled up", () => {
    expect(followPrepend([...older, ...live], 180, { message: live[180]!, index: 180 }, false)).toEqual({ request: 230, prepended: true });
  });

  it("does not mistake a rail reveal (a lower request, nothing arrived) for a prepend", () => {
    expect(followPrepend(live, 60, { message: live[180]!, index: 180 }, false)).toEqual({ request: 60, prepended: false });
  });

  it("leaves the request alone for a prepend the reader asked for, or at the bottom", () => {
    expect(followPrepend([...older, ...live], 0, { message: live[0]!, index: 0 }, true)).toEqual({ request: 0, prepended: true });
  });

  it("does nothing when the head is where it was", () => {
    expect(followPrepend([...live, message("new")], 180, { message: live[180]!, index: 180 }, false)).toEqual({ request: 180, prepended: false });
  });

  it("does nothing before the first commit or for a head no longer held", () => {
    expect(followPrepend(live, 180, undefined, false)).toEqual({ request: 180, prepended: false });
    expect(followPrepend(live, 180, { message: message("gone"), index: 180 }, false)).toEqual({ request: 180, prepended: false });
  });
});
