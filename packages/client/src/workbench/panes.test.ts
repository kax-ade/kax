/**
 * The two module-level contracts of the session editor: its persisted payload,
 * and the identity URI that makes reopen-closed-editor work.
 *
 * These live outside `initSessionPanes()` precisely so they can be tested here.
 * Everything else in `panes.tsx` needs a real workbench and is gated in
 * `e2e/workbench.spec.ts` - one `initialize()` per page means a vitest worker
 * cannot host it.
 */

import { describe, expect, it } from "vitest";
import { URI } from "@codingame/monaco-vscode-api/vscode/vs/base/common/uri";

import {
  SERIALIZED_VERSION,
  SESSION_SCHEME,
  parseSessionPayload,
  serializeSessionPayload,
  sessionIdFromResource,
  sessionResource,
} from "./panes.js";

describe("session editor payload", () => {
  it("round-trips a session id", () => {
    const raw = serializeSessionPayload("s-1");
    expect(raw).toBeDefined();
    expect(parseSessionPayload(raw!)).toBe("s-1");
  });

  it("refuses to serialize an editor with no session", () => {
    expect(serializeSessionPayload("")).toBeUndefined();
  });

  /**
   * The rollback contract (design doc section 13). A `git revert` does not revert
   * the IndexedDB the editor part restores from, so an older build *will* be
   * handed payloads a newer one wrote. Declining one editor lets the rest of the
   * layout restore; throwing would take the whole restore down with it.
   */
  it("declines a payload from a version it does not know", () => {
    expect(parseSessionPayload(JSON.stringify({ v: SERIALIZED_VERSION + 1, sessionId: "s-1" }))).toBeUndefined();
    expect(parseSessionPayload(JSON.stringify({ v: 0, sessionId: "s-1" }))).toBeUndefined();
    expect(parseSessionPayload(JSON.stringify({ sessionId: "s-1" }))).toBeUndefined();
    expect(parseSessionPayload(JSON.stringify({ v: "1", sessionId: "s-1" }))).toBeUndefined();
  });

  it("declines a corrupt or empty payload without throwing", () => {
    for (const raw of ["", "{", "null", "[]", '"s-1"', "{}", JSON.stringify({ v: 1 }), JSON.stringify({ v: 1, sessionId: "" }), JSON.stringify({ v: 1, sessionId: 7 })]) {
      expect(() => parseSessionPayload(raw)).not.toThrow();
      expect(parseSessionPayload(raw)).toBeUndefined();
    }
  });
});

describe("session identity URI", () => {
  it("round-trips through toString()/parse()", () => {
    const uri = sessionResource("s-1");
    expect(uri.toString()).toBe("cadre-session:/s-1");
    expect(sessionIdFromResource(URI.parse(uri.toString()))).toBe("s-1");
  });

  /**
   * The id goes in the path, not the authority: `URI.toString()` lower-cases an
   * authority, so an id with upper-case characters would come back as a
   * different session - and reopen-closed-editor would silently open a tab for
   * something that does not exist.
   */
  it("preserves case, which an authority would not", () => {
    const uri = sessionResource("Session-ABC");
    expect(sessionIdFromResource(URI.parse(uri.toString()))).toBe("Session-ABC");
  });

  it("percent-encodes ids that need it, and decodes them back", () => {
    for (const id of ["a b", "a#b", "a?b", "a%b", "sesión"]) {
      expect(sessionIdFromResource(URI.parse(sessionResource(id).toString()))).toBe(id);
    }
  });

  /** Anything that is not ours is not ours - notably the `cadre://` file scheme. */
  it("claims only its own scheme", () => {
    expect(sessionIdFromResource(URI.parse("cadre://machine/c:/work/x"))).toBeUndefined();
    expect(sessionIdFromResource(URI.parse("file:///tmp/x"))).toBeUndefined();
    expect(sessionIdFromResource(URI.from({ scheme: SESSION_SCHEME, path: "/" }))).toBeUndefined();
  });

  /**
   * The aliasing the editor resolver would otherwise permit.
   *
   * `globMatchesResource` compares `${scheme}:${path}` only, so a resource with
   * an authority, query or fragment reaches this resolver too. Accepting those
   * would map several unequal resources onto one session - and since the editor
   * part de-duplicates by *input*, that is two tabs for one conversation.
   */
  it("accepts only the canonical form, so nothing aliases a session", () => {
    for (const raw of [
      `${SESSION_SCHEME}://host/s-1`,
      `${SESSION_SCHEME}:/s-1?revision=2`,
      `${SESSION_SCHEME}:/s-1#top`,
      `${SESSION_SCHEME}:/nested/s-1`,
      `${SESSION_SCHEME}:s-1`,
    ]) {
      expect(sessionIdFromResource(URI.parse(raw)), raw).toBeUndefined();
    }
  });
});
