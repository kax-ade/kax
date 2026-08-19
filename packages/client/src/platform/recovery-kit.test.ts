import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { formatRecoveryKit, saveRecoveryKit } from "./recovery-kit.js";

/**
 * `@tauri-apps/api/core` is imported dynamically inside `saveRecoveryKit`, so the seam is a module
 * mock rather than a stubbed global — the same shape `platform.test.ts` uses for `openExternal`.
 */
const invoke = vi.hoisted(() => vi.fn(async () => undefined as unknown));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

/** A distinctive stand-in for key material, so its *absence* from the kit can be asserted. */

/** The instant every formatting assertion is pinned to. */
const SAVED_AT = new Date("2026-08-19T14:03:27.512Z");

const KIT = {
  code: "ABCD-EFGH-JKLM-NPQR",
  relayUrl: "https://relay.cadre.dev",
  displayName: "Dee Example",
  savedAt: SAVED_AT,
};

describe("formatRecoveryKit", () => {
  it("writes the code, whose it is, and when — pinned, because the clock is injected", () => {
    const text = formatRecoveryKit(KIT);

    expect(text).toContain("Recovery code:  ABCD-EFGH-JKLM-NPQR");
    expect(text).toContain("Relay:          https://relay.cadre.dev");
    expect(text).toContain("Account:        Dee Example");
    // UTC and ISO order, so the file cannot be misread years later in another locale.
    expect(text).toContain("Saved:          2026-08-19 14:03 UTC");
    expect(text).toContain("What this is for");
  });

  /**
   * The caveat is the load-bearing sentence of the whole feature (rotation design §1): a user who
   * regenerates after a scare otherwise believes they have contained a leak they have not.
   */
  it("carries the leaked-code caveat, not just the code", () => {
    const text = formatRecoveryKit(KIT);

    expect(text).toMatch(/does NOT help if this one leaked/);
    expect(text).toMatch(/underlying key is\s+unchanged/);
    expect(text).toMatch(/lost the code, not when it has been exposed/);
  });

  /**
   * The file is plain text the user is being told to keep somewhere durable, so the code must be the
   * *only* secret in it. There is no parameter that could carry the USK — this is the test that would
   * notice if one were ever added, or if a caller's key leaked in through another field.
   */
  /*
   * Raised in review: an earlier version also asserted `not.toContain(<a fake USK>)`, which was vacuous --
   * no parameter routes a USK in here, so nothing could have put it in the output. What is left is the
   * assertion that does work: nothing in the file may *look* like key material, whatever its source.
   */
  it("puts nothing key-shaped in the file", () => {
    const text = formatRecoveryKit({ ...KIT, displayName: "Dee Example" });

    // Nothing in the file may even look like a key: the code is 4x4 from a 32-character alphabet, so
    // any base64-ish run of 24+ characters is something that does not belong here.
    expect(text.match(/[A-Za-z0-9+/]{24,}={0,2}/g) ?? []).toEqual([]);
    // And the one secret is present, so the assertion above is not passing by emitting nothing.
    expect(text).toContain(KIT.code);
  });

  /** A relay-supplied name must not be able to forge a second "Recovery code:" line. */
  it("collapses a multi-line display name into one line", () => {
    const text = formatRecoveryKit({
      ...KIT,
      displayName: "Dee\nRecovery code:  0000-0000-0000-0000",
    });

    // One *line* declaring a code. The forged text survives inside the account line, where it is
    // plainly the name; what it must not do is begin a line of its own.
    expect(text.split("\n").filter((line) => line.startsWith("Recovery code:"))).toHaveLength(1);
    expect(text).toContain("Account:        Dee Recovery code: 0000-0000-0000-0000");
  });

  /** Losing the export over an unusable date would be far worse than an unknown timestamp. */
  it("degrades an unusable date rather than throwing", () => {
    const text = formatRecoveryKit({ ...KIT, savedAt: new Date("not a date") });
    expect(text).toContain("Saved:          unknown");
  });
});

describe("saveRecoveryKit", () => {
  const OBJECT_URL = "blob:http://localhost:3000/kit-1";
  let createObjectURL: Mock;
  let revokeObjectURL: Mock;
  let clicks: { download: string; href: string; connected: boolean }[];
  let hadCreate: boolean;
  let hadRevoke: boolean;

  beforeEach(() => {
    // jsdom implements neither of these, so they are installed rather than spied on. Whether they
    // happened to exist is recorded so the teardown restores the environment either way.
    hadCreate = "createObjectURL" in URL;
    hadRevoke = "revokeObjectURL" in URL;
    createObjectURL = vi.fn(() => OBJECT_URL);
    revokeObjectURL = vi.fn();
    (URL as unknown as Record<string, unknown>).createObjectURL = createObjectURL;
    (URL as unknown as Record<string, unknown>).revokeObjectURL = revokeObjectURL;

    clicks = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      clicks.push({ download: this.download, href: this.href, connected: this.isConnected });
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    invoke.mockReset();
    invoke.mockResolvedValue(undefined);
    delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    if (!hadCreate) delete (URL as unknown as Record<string, unknown>).createObjectURL;
    if (!hadRevoke) delete (URL as unknown as Record<string, unknown>).revokeObjectURL;
    document.body.replaceChildren();
  });

  describe("in a browser tab", () => {
    it("hands the browser a named, attached anchor and cleans up after it", async () => {
      const result = await saveRecoveryKit("kit contents", "cadre-recovery-code-relay.test-2026-08-19.txt");

      expect(result).toBe("saved");
      expect(createObjectURL).toHaveBeenCalledTimes(1);
      expect(clicks).toHaveLength(1);
      expect(clicks[0]!.download).toBe("cadre-recovery-code-relay.test-2026-08-19.txt");
      expect(clicks[0]!.href).toBe(OBJECT_URL);
      // Firefox ignores `click()` on a detached anchor, so being in the document is the behaviour.
      expect(clicks[0]!.connected, "the anchor must be in the document when clicked").toBe(true);
      // The object URL holds the secret for as long as it lives, and the node is a stray copy of it.
      expect(revokeObjectURL).toHaveBeenCalledWith(OBJECT_URL);
      expect(document.querySelectorAll("a")).toHaveLength(0);
      expect(invoke, "a tab has no host process to ask").not.toHaveBeenCalled();
    });

    it("still revokes the object URL when the click throws", async () => {
      vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {
        throw new Error("click refused");
      });

      await expect(saveRecoveryKit("kit contents", "kit.txt")).rejects.toThrow(/click refused/);
      expect(revokeObjectURL).toHaveBeenCalledWith(OBJECT_URL);
      expect(document.querySelectorAll("a")).toHaveLength(0);
    });

    it("reports `unsupported` where there is no way to save at all", async () => {
      delete (URL as unknown as Record<string, unknown>).createObjectURL;

      // Not "saved": a caller that told the user their code was on disk when it never was would be
      // lying about the one thing they must not be misled about.
      await expect(saveRecoveryKit("kit contents", "kit.txt")).resolves.toBe("unsupported");
    });
  });

  describe("in a Tauri window", () => {
    beforeEach(() => {
      (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = { invoke: () => {} };
    });

    it("asks the host to open a save dialog rather than downloading", async () => {
      invoke.mockResolvedValueOnce(true);

      const result = await saveRecoveryKit("kit contents", "cadre-recovery-code-relay.test-2026-08-19.txt");

      expect(result).toBe("saved");
      expect(invoke).toHaveBeenCalledWith("save_recovery_kit", {
        contents: "kit contents",
        suggestedName: "cadre-recovery-code-relay.test-2026-08-19.txt",
      });
      expect(createObjectURL, "no object URL should hold the code in the webview").not.toHaveBeenCalled();
      expect(clicks).toHaveLength(0);
    });

    /** A dismissed dialog is not a failure and not a save; the code stays on screen. */
    it("reports `cancelled` when the host chose no path", async () => {
      invoke.mockResolvedValueOnce(false);

      await expect(saveRecoveryKit("kit contents", "kit.txt")).resolves.toBe("cancelled");
    });

    it("propagates the host's refusal rather than swallowing it", async () => {
      invoke.mockRejectedValueOnce(new Error("could not write that file: access denied"));

      await expect(saveRecoveryKit("kit contents", "kit.txt")).rejects.toThrow(/access denied/);
    });
  });
});
