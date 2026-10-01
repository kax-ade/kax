/**
 * The `cadre-plugin-bridge.open` family: what a plugin may ask the host to open, and — most of this
 * file — what it may not.
 *
 * The shape assertions are thin on purpose; the *boundaries* are not. Three classes run throughout,
 * and they are the ones the design says are enforced in place of permission enforcement:
 *
 * - **host ownership**: the method answers for every plugin, including one with no client code, so
 *   no plugin has to register it — and, the sharper half, so no plugin *can* answer it either, which
 *   is what stops a package with its own `service` from claiming a name the host owns;
 * - **session scope**: the target is opened in the *calling identity's* session, never one the frame
 *   named, and a frame bound to no session is refused rather than guessed at;
 * - **target grammar**: only the two git targets the host itself builds are accepted, so a call
 *   cannot reach the Review tab's transcript scopes through a method meant for git reads.
 */

import { describe, expect, it, vi } from "vitest";
import {
  PLUGIN_BRIDGE_OPEN_METHOD,
  isGitDiffTarget,
  isPluginBridgeOpenMethod,
  pluginBridgeOpenRegistration,
  type PluginOpenDeps,
} from "./pluginBridgeOpen.js";
import type { PluginBridgeCallContext, PluginBridgeCallRequest, PluginBridgeIdentity } from "../workbench/pluginBridge.js";

/** The bridge hands every handler a context; this family reads none of it. */
const CONTEXT = {} as PluginBridgeCallContext;

const SESSION = "s-1";

function identity(over: Partial<PluginBridgeIdentity> = {}): PluginBridgeIdentity {
  return {
    pluginId: "cadre.example",
    contributionId: "cadre.example.section",
    instanceId: "instance-1",
    machineId: "m-1",
    sessionId: SESSION,
    ...over,
  };
}

function request(over: Partial<PluginBridgeCallRequest> = {}): PluginBridgeCallRequest {
  return {
    type: "cadre-plugin-bridge.call",
    nonce: "n-1",
    ts: Date.now(),
    pluginId: "cadre.example",
    contributionId: "cadre.example.section",
    instanceId: "instance-1",
    machineId: "m-1",
    sessionId: SESSION,
    method: PLUGIN_BRIDGE_OPEN_METHOD,
    params: { target: "commit:4f2a1c9" },
    ...over,
  };
}

function deps(over: Partial<PluginOpenDeps> = {}): PluginOpenDeps {
  return { openReviewDiff: vi.fn(async () => {}), ...over };
}

/** The registration for a normal call, or a failure naming what went wrong. */
function registration(over: Partial<PluginBridgeCallRequest> = {}, openers = deps()) {
  const found = pluginBridgeOpenRegistration(request(over), openers);
  if (found === undefined) throw new Error("the family did not answer its own method");
  return { found, openers };
}

describe("the open family", () => {
  it("claims exactly its own method, and nothing else", () => {
    expect(isPluginBridgeOpenMethod(PLUGIN_BRIDGE_OPEN_METHOD)).toBe(true);
    // The neighbours it must not swallow: a data method, a plugin's own, and a near-miss.
    expect(isPluginBridgeOpenMethod("plugin.data.vcs.summary")).toBe(false);
    expect(isPluginBridgeOpenMethod("generate")).toBe(false);
    expect(isPluginBridgeOpenMethod("cadre-plugin-bridge.open.extra")).toBe(false);
    expect(isPluginBridgeOpenMethod("cadre-plugin-bridge.end")).toBe(false);
    // A call this family does not answer gets no registration, so dispatch falls to the forward —
    // which is correct for a plugin's own method and is exactly what must NOT happen for ours.
    expect(pluginBridgeOpenRegistration(request({ method: "generate" }), deps())).toBeUndefined();
  });

  it("opens the commit diff in the calling identity's own session", async () => {
    const { found, openers } = registration();
    await found.handler({ target: "commit:4f2a1c9" }, identity(), CONTEXT);
    expect(openers.openReviewDiff).toHaveBeenCalledWith(SESSION, "commit:4f2a1c9");
  });

  it("opens a worktree target too, and forwards it verbatim", async () => {
    const { found, openers } = registration();
    await found.handler({ target: "worktree:src/a b.ts" }, identity(), CONTEXT);
    // Verbatim, space and all: the workbench's own target grammar is the one implementation, and a
    // second normalisation here would be a second opinion about what the path is.
    expect(openers.openReviewDiff).toHaveBeenCalledWith(SESSION, "worktree:src/a b.ts");
  });

  /*
    **The session comes from the identity, never from `params`.** A frame that names a session of its
    own is not asking about that session — the handler is handed the guard-matched identity and reads
    `sessionId` from it, so a `params.sessionId` is inert. This is the `#1007` class in miniature.
  */
  it("ignores a session named in params, opening the identity's instead", async () => {
    const { found, openers } = registration();
    await found.handler({ target: "commit:4f2a1c9", sessionId: "someone-elses" }, identity(), CONTEXT);
    expect(openers.openReviewDiff).toHaveBeenCalledWith(SESSION, "commit:4f2a1c9");
  });

  it("refuses a frame bound to no session, before it looks at the target at all", async () => {
    const { found, openers } = registration();
    // The framed Review tab is one per session, so an app- or project-level frame has no tab to
    // open. Refused with *that* reason rather than a target complaint, which would name the wrong
    // thing.
    //
    // **The target is deliberately invalid as well as the session absent.** With a valid target the
    // assertion would hold under either validation order — a swapped implementation would pass the
    // target check, then fail the session check, and produce the same sentence — so it would pin
    // nothing. Two faults at once is what makes this a statement about the order: only session-first
    // produces this message for this input.
    await expect(found.handler({ target: "turn:not-a-git-target" }, identity({ sessionId: undefined }), CONTEXT))
      .rejects.toThrow(/needs a session/);
    expect(openers.openReviewDiff).not.toHaveBeenCalled();
  });

  it("refuses a missing, empty or non-string target", async () => {
    const { found, openers } = registration();
    await expect(found.handler({}, identity(), CONTEXT)).rejects.toThrow(/needs a target/);
    await expect(found.handler({ target: "" }, identity(), CONTEXT)).rejects.toThrow(/needs a target/);
    await expect(found.handler({ target: 7 }, identity(), CONTEXT)).rejects.toThrow(/needs a target/);
    await expect(found.handler(undefined, identity(), CONTEXT)).rejects.toThrow(/needs a target/);
    expect(openers.openReviewDiff).not.toHaveBeenCalled();
  });

  /*
    **The prefix is the whole check, and that is the host's question — not the daemon's.** The daemon
    validates a target's *syntax* (a sha's hexness, a path's dashes and `..`), and restating that here
    would be the second opinion `pluginDataBridge.ts` warns against for the same field. What the
    daemon cannot see is which `ReviewScope` arm the string is about to become, and only the `diff`
    one is this method's business. Each case below is a string a frame could send that must not
    become a *transcript* scope.
  */
  it("refuses every target that is not one of the two git prefixes", async () => {
    const { found, openers } = registration();
    for (const target of [
      "turn:abc",            // the transcript scopes, reachable through no git call
      "session",
      "last",
      "commit",              // no colon is not a commit target
      "worktree",            // nor a worktree one
      "refs/heads/main",
      "COMMIT:4f2a1c9",      // the prefixes are lower-case, as the host's builders emit them
      " commit:4f2a1c9",     // a leading space is not the prefix
      "xcommit:4f2a1c9",
      "--upload-pack=evil",
    ]) {
      await expect(found.handler({ target }, identity(), CONTEXT), target).rejects.toThrow(/git diff target only/);
    }
    expect(openers.openReviewDiff).not.toHaveBeenCalled();
  });

  /*
    The other side of that line: a **syntactically bad body** under a correct prefix is *forwarded*,
    not judged here — the daemon is the one implementation of that rule, and it refuses these. This
    case exists so the boundary is asserted in both directions rather than only where it refuses.
  */
  it("forwards a bad body under a good prefix, leaving syntax to the daemon", async () => {
    const { found, openers } = registration();
    for (const target of ["commit:", "commit:HEAD~1", "commit:4f2a1c9 ", "worktree:", "worktree:../escape", "worktree:-flag"]) {
      await expect(found.handler({ target }, identity(), CONTEXT), target).resolves.toBeUndefined();
    }
    expect(openers.openReviewDiff).toHaveBeenCalledTimes(6);
  });

  it("accepts exactly the two prefixes the host's builders emit", () => {
    expect(isGitDiffTarget("commit:4f2a1c9")).toBe(true);
    expect(isGitDiffTarget("worktree:packages/client/src/a.ts")).toBe(true);
    expect(isGitDiffTarget("turn:abc")).toBe(false);
    expect(isGitDiffTarget("last")).toBe(false);
    expect(isGitDiffTarget("session")).toBe(false);
  });

  it("propagates the opener's failure, so a click that did not open is not reported as one", async () => {
    const { found } = registration({}, deps({
      openReviewDiff: vi.fn(async () => { throw new Error("no such pane"); }),
    }));
    await expect(found.handler({ target: "commit:4f2a1c9" }, identity(), CONTEXT)).rejects.toThrow("no such pane");
  });

  it("declares its own effect class rather than inheriting one from its name", () => {
    const { found } = registration();
    // `pluginDataEffect` classifies `plugin.data.*` only, so without this the class would be an
    // accident of the name. It is a read: no gesture, and that is a decision, not an omission.
    expect(found.effect).toBe("read");
  });
});
