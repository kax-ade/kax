import { afterEach, describe, expect, it } from "vitest";
import { closeTopmostTransient } from "./nativeShell.js";

describe("closeTopmostTransient (Android Back)", () => {
  afterEach(() => { document.body.innerHTML = ""; });

  it("closes an open dialog first, by the Escape it already answers", () => {
    // Base UI's markup for an open popup, with the drawer *closed* so only the dialog can match.
    document.body.innerHTML = '<div id="mobile-drawer" data-open="false"></div><div role="dialog" data-open=""></div>';
    const keys: string[] = [];
    document.addEventListener("keydown", (event) => keys.push(event.key), { once: true });

    expect(closeTopmostTransient()).toBe(true);
    expect(keys).toEqual(["Escape"]);
  });

  it("closes the open drawer when nothing sits above it", () => {
    document.body.innerHTML = '<div id="mobile-drawer" data-open="true"></div>';
    expect(closeTopmostTransient()).toBe(true);
  });

  it("reports nothing to close, so the app is minimised instead", () => {
    document.body.innerHTML = '<div id="mobile-drawer" data-open="false"></div><div role="dialog" data-closed=""></div>';
    expect(closeTopmostTransient()).toBe(false);
  });
});
