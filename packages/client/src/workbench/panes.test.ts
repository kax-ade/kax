/**
 * The identity URI that makes reopen-closed-editor work, and its agreement with
 * the `matches()` rule that decides how many tabs a session has.
 *
 * These live outside `initSessionPanes()` precisely so they can be tested here.
 * Everything else in `panes.tsx` needs a real workbench and is gated in
 * `e2e/workbench.spec.ts` - one `initialize()` per page means a vitest worker
 * cannot host it. The persisted payload is the other module-level contract; it
 * has its own module and its own file, `sessionEditorInput.test.ts`.
 */

import { describe, expect, it } from "vitest";
import { URI } from "@codingame/monaco-vscode-api/vscode/vs/base/common/uri";

import { SESSION_SCHEME, sessionRefFromResource, sessionResource } from "./panes.js";
import { sessionEditorMatches, type SessionViewKind } from "./sessionEditorInput.js";

const KINDS: SessionViewKind[] = ["chat", "diff"];

describe("session identity URI", () => {
  it("round-trips through toString()/parse()", () => {
    const uri = sessionResource({ sessionId: "s-1", kind: "chat" });
    expect(uri.toString()).toBe("cadre-session:/chat/s-1");
    expect(sessionRefFromResource(URI.parse(uri.toString()))).toEqual({ sessionId: "s-1", kind: "chat" });
  });

  /**
   * The collision this scheme exists to avoid. One session may now be open as
   * several tabs, and a resource is an editor's identity - so a URI that ignored
   * the kind would make the transcript and the diff the same editor to the
   * resolver, to `matches()` and to Ctrl+Shift+T.
   */
  it("gives each view kind of one session its own resource", () => {
    const resources = KINDS.map((kind) => sessionResource({ sessionId: "s-1", kind }).toString());
    expect(new Set(resources).size).toBe(KINDS.length);
    for (const kind of KINDS) {
      expect(sessionRefFromResource(URI.parse(sessionResource({ sessionId: "s-1", kind }).toString()))).toEqual({
        sessionId: "s-1",
        kind,
      });
    }
  });

  /**
   * The two halves of the workbench must agree. The editor part de-duplicates
   * open tabs by *input* (`matches()`) and the editor resolver addresses them by
   * *resource*; if those disagreed, one session would be one tab in one half and
   * two in the other - which is how you get a second tab that cannot be focused.
   */
  it("is equal exactly when matches() says the editors are the same", () => {
    const refs = ["s-1", "s-2"].flatMap((sessionId) => KINDS.map((kind) => ({ sessionId, kind })));
    for (const a of refs) {
      for (const b of refs) {
        expect(
          sessionResource(a).toString() === sessionResource(b).toString(),
          `${JSON.stringify(a)} vs ${JSON.stringify(b)}`,
        ).toBe(sessionEditorMatches(a, b));
      }
    }
  });

  /**
   * The id goes in the path, not the authority: `URI.toString()` lower-cases an
   * authority, so an id with upper-case characters would come back as a
   * different session - and reopen-closed-editor would silently open a tab for
   * something that does not exist.
   */
  it("preserves case, which an authority would not", () => {
    const uri = sessionResource({ sessionId: "Session-ABC", kind: "chat" });
    expect(sessionRefFromResource(URI.parse(uri.toString()))?.sessionId).toBe("Session-ABC");
  });

  it("percent-encodes ids that need it, and decodes them back", () => {
    for (const id of ["a b", "a#b", "a?b", "a%b", "sesión"]) {
      const uri = sessionResource({ sessionId: id, kind: "diff" });
      expect(sessionRefFromResource(URI.parse(uri.toString()))).toEqual({ sessionId: id, kind: "diff" });
    }
  });

  /**
   * Kind first, and this is the reason. The kind is a closed set of known
   * tokens, so "first segment is the kind, the rest is the id" survives an id
   * that contains a separator; id-first would let such an id swallow the kind.
   */
  it("survives a session id containing a separator", () => {
    const uri = sessionResource({ sessionId: "a/b", kind: "diff" });
    expect(sessionRefFromResource(URI.parse(uri.toString()))).toEqual({ sessionId: "a/b", kind: "diff" });
  });

  /**
   * Anything that is not ours is not ours - notably the `cadre://` file scheme.
   *
   * `file:///chat/s-1` is the one input that isolates the **scheme** check. The
   * other three are refused for reasons that have nothing to do with the scheme -
   * an authority, a first segment that is not a view kind, a path with no
   * separator - so with the scheme check deleted they are all still rejected and
   * this test stays green while any `file:` path that happens to start `/chat/`
   * resolves to a session tab. That one does start `/chat/`, has no authority
   * (`file:///…` parses to an empty one) and a session id after it, so it is
   * claimed the moment the scheme stops being checked.
   */
  it("claims only its own scheme", () => {
    expect(sessionRefFromResource(URI.parse("cadre://machine/c:/work/x"))).toBeUndefined();
    expect(sessionRefFromResource(URI.parse("file:///tmp/x"))).toBeUndefined();
    expect(sessionRefFromResource(URI.parse("file:///chat/s-1"))).toBeUndefined();
    expect(sessionRefFromResource(URI.from({ scheme: SESSION_SCHEME, path: "/" }))).toBeUndefined();
  });

  /**
   * The aliasing the editor resolver would otherwise permit.
   *
   * `globMatchesResource` compares `${scheme}:${path}` only, so a resource with
   * an authority, query or fragment reaches this resolver too. Accepting those
   * would map several unequal resources onto one tab - and since the editor part
   * de-duplicates by *input*, that is two tabs for one conversation.
   *
   * `cadre-session:/s-1` is on the list for the same reason rather than a
   * different one: it is the pre-kind form an earlier build emitted, and reading
   * it as the chat tab would alias `cadre-session:/chat/s-1`. Nothing is lost -
   * a resource is derived from a live input and never read back from storage;
   * the state that does outlive a build is the payload, which migrates.
   *
   * The last two entries are the ones that hold the *path* guards up, and neither
   * is redundant with anything above it. `cadre-session:cchat/s-1` is an opaque
   * path, so without `startsWith("/")` the kind is read from offset 1 and the
   * resource aliases `cadre-session:/chat/s-1`; `cadre-session:/chatX` has no
   * second separator, so without the separator guard `indexOf` returns -1, the
   * negative index slices "chat" back out and the whole path becomes the session
   * id. Delete either guard with only the earlier entries present and this test
   * stays green.
   */
  it("accepts only the canonical form, so nothing aliases a tab", () => {
    for (const raw of [
      `${SESSION_SCHEME}://host/chat/s-1`,
      `${SESSION_SCHEME}:/chat/s-1?revision=2`,
      `${SESSION_SCHEME}:/chat/s-1#top`,
      `${SESSION_SCHEME}:/s-1`,
      `${SESSION_SCHEME}:/nested/s-1`,
      `${SESSION_SCHEME}:/chat/`,
      `${SESSION_SCHEME}:chat/s-1`,
      `${SESSION_SCHEME}:cchat/s-1`,
      `${SESSION_SCHEME}:/chatX`,
    ]) {
      expect(sessionRefFromResource(URI.parse(raw)), raw).toBeUndefined();
    }
  });
});
