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

import { SESSION_SCHEME, sessionEditorIsPersistable, sessionRefFromResource, sessionResource } from "./panes.js";
import { draftPaneId } from "./draftPane.js";
import { sessionEditorMatches } from "./sessionEditorInput.js";

describe("session identity URI", () => {
  it("round-trips through toString()/parse()", () => {
    const uri = sessionResource({ sessionId: "s-1" });
    expect(uri.toString()).toBe("cadre-session:/s-1");
    expect(sessionRefFromResource(URI.parse(uri.toString()))).toEqual({ sessionId: "s-1" });
  });

  /**
   * **One session, one resource, whichever view a pane is showing.**
   *
   * It used to be one resource *per view* (`cadre-session:/chat/s-1`), because a
   * session was open as several tabs at once and a resource is an editor's
   * identity. The views are one editor now, so a resource that carried the view
   * would re-create the duplicate tab one layer down - the resolver would hand
   * back a second input for the same conversation.
   */
  it("names the session and not the view", () => {
    expect(sessionResource({ sessionId: "s-1" }).toString()).toBe(`${SESSION_SCHEME}:/s-1`);
    expect(sessionResource({ sessionId: "s-1" }).toString()).not.toMatch(/chat|terminal|diff/);
  });

  /**
   * The two halves of the workbench must agree. The editor part de-duplicates
   * open tabs by *input* (`matches()`) and the editor resolver addresses them by
   * *resource*; if those disagreed, one session would be one tab in one half and
   * two in the other - which is how you get a second tab that cannot be focused.
   */
  it("is equal exactly when matches() says the editors are the same", () => {
    const refs = [{ sessionId: "s-1" }, { sessionId: "s-2" }];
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
    const uri = sessionResource({ sessionId: "Session-ABC" });
    expect(sessionRefFromResource(URI.parse(uri.toString()))?.sessionId).toBe("Session-ABC");
  });

  it("percent-encodes ids that need it, and decodes them back", () => {
    for (const id of ["a b", "a#b", "a?b", "a%b", "sesión"]) {
      const uri = sessionResource({ sessionId: id });
      expect(sessionRefFromResource(URI.parse(uri.toString()))).toEqual({ sessionId: id });
    }
  });

  /**
   * An id containing a separator round-trips exactly - **including one that looks
   * like the kinded resource an earlier build emitted.**
   *
   * That is the whole reason the legacy `/<kind>/<sessionId>` form is declined
   * rather than migrated. `cadre-session:/chat/s-1` is character-for-character
   * both "the chat view of `s-1`" under the old scheme and "the session
   * `chat/s-1`" under this one, so a parser honouring both would have to guess,
   * and a wrong guess focuses a different conversation than the one addressed.
   * Everything after the leading slash is the id, separators and all.
   */
  it("survives a session id containing a separator, whatever the first segment looks like", () => {
    for (const id of ["a/b", "chat/s-1", "terminal/s-1", "diff/s-1"]) {
      const uri = sessionResource({ sessionId: id });
      expect(sessionRefFromResource(URI.parse(uri.toString())), id).toEqual({ sessionId: id });
    }
  });

  /**
   * Anything that is not ours is not ours - notably the `cadre://` file scheme.
   *
   * `file:///s-1` is the one input that isolates the **scheme** check. The others
   * are refused for reasons that have nothing to do with the scheme - an
   * authority, a query, an empty path - so with the scheme check deleted they are
   * all still rejected and this test would stay green while any `file:` path
   * resolved to a session tab.
   */
  it("claims only its own scheme", () => {
    expect(sessionRefFromResource(URI.parse("cadre://machine/c:/work/x"))).toBeUndefined();
    expect(sessionRefFromResource(URI.parse("file:///s-1"))).toBeUndefined();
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
   * The last entry holds the *path* guard up: `cadre-session:s-1` is an opaque
   * path, so without `startsWith("/")` it would be a second spelling of the
   * canonical form.
   */
  it("accepts only the forms it can read exactly, so nothing aliases a tab", () => {
    for (const raw of [
      `${SESSION_SCHEME}://host/s-1`,
      `${SESSION_SCHEME}:/s-1?revision=2`,
      `${SESSION_SCHEME}:/s-1#top`,
      `${SESSION_SCHEME}:s-1`,
    ]) {
      expect(sessionRefFromResource(URI.parse(raw)), raw).toBeUndefined();
    }
  });
});

/**
 * Which tabs the editor layout is allowed to remember.
 *
 * The predicate is the whole of "with nothing selected, the right panel is empty": a restored draft
 * tab put the new-chat greeting on screen at boot before the reader had asked for anything.
 */
describe("editor layout persistence", () => {
  it("remembers a session tab", () => {
    expect(sessionEditorIsPersistable("s-1")).toBe(true);
  });

  it("refuses a draft tab", () => {
    expect(sessionEditorIsPersistable(draftPaneId("m-1"))).toBe(false);
  });

  /**
   * A durable draft is refused too, and deliberately. It survives in the settings document and keeps
   * its row under its machine, so it comes back one click away rather than filling the editor area
   * unbidden -- which a restored *tab* is exactly what would do.
   */
  it("refuses a draft tab whatever the draft behind it holds", () => {
    expect(sessionEditorIsPersistable(draftPaneId("some-uuid-shaped-machine-id"))).toBe(false);
  });

  /** A session whose id merely looks like the prefix is still a session. */
  it("does not mistake a session for a draft", () => {
    expect(sessionEditorIsPersistable("draftish:m-1")).toBe(true);
  });
});
