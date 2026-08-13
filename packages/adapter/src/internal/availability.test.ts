import { describe, it, expect } from "vitest";
import { createAvailabilityProbe } from "./availability.js";

describe("createAvailabilityProbe", () => {
  it("reports the resolver's own message as the reason, so the fix is named", () => {
    const probe = createAvailabilityProbe({
      resolve: () => {
        throw new Error("Claude Code was not found on PATH (looked for claude.exe)");
      },
      stillThere: () => true,
    });
    expect(probe()).toEqual({
      available: false,
      reason: "Claude Code was not found on PATH (looked for claude.exe)",
    });
  });

  it("survives a resolver that throws something that is not an Error", () => {
    const probe = createAvailabilityProbe({ resolve: () => { throw "nope"; }, stillThere: () => true });
    expect(probe()).toEqual({ available: false, reason: "nope" });
  });

  /**
   * The memo is what keeps a `daemon.info` from re-walking `PATH` for every adapter on every call,
   * and — exactly as in `node.rs` — it must not become an assertion that the machine has not changed.
   */
  it("remembers a hit but re-checks it, and falls back to the search when it stops answering", () => {
    let searches = 0;
    let checks = 0;
    let installed = true;
    const probe = createAvailabilityProbe({
      resolve: () => {
        searches += 1;
        if (!installed) throw new Error("gone");
        return "/usr/bin/claude";
      },
      stillThere: (path) => {
        checks += 1;
        return installed && path === "/usr/bin/claude";
      },
    });

    expect(probe()).toEqual({ available: true });
    expect(searches).toBe(1);

    // Second call: the remembered path answers, so nothing is searched again.
    expect(probe()).toEqual({ available: true });
    expect(searches).toBe(1);
    expect(checks).toBe(1);

    // …but it *is* re-checked, so an uninstall is noticed rather than advertised.
    installed = false;
    expect(probe()).toEqual({ available: false, reason: "gone" });
    expect(searches).toBe(2);
  });

  /**
   * The half that matters for the issue this exists for: a user who reads "codex — not found",
   * installs Codex and re-runs `cadre daemon status` must be told the truth without restarting the
   * daemon. A cached negative would tell them nothing changed.
   */
  it("never remembers a miss, so a vendor installed after boot becomes available", () => {
    let installed = false;
    const probe = createAvailabilityProbe({
      resolve: () => {
        if (!installed) throw new Error("Codex CLI was not found on PATH");
        return "/usr/local/bin/codex";
      },
      stillThere: () => installed,
    });

    expect(probe().available).toBe(false);
    expect(probe().available).toBe(false);
    installed = true;
    expect(probe()).toEqual({ available: true });
  });
});
