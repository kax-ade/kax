import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { MoveFolderConfirm } from "./MoveFolderConfirm.js";

/**
 * The move confirm, which now has two provenances and therefore two shapes of holder.
 *
 * A snapshot claim always has a project name on it. The relay's `409` does not have to: it fills
 * `projectName` only when it may name the holder, and the client must handle that shape without
 * treating it as an error (#383). What it must not do is put the gap on screen.
 */
function mount(holder: string) {
  const store = createSessionStore();
  return render(
    <AppProvider value={{ store, controller: {} as unknown as Controller }}>
      <MoveFolderConfirm path="C:/work/cadre" holder={holder} onCancel={() => {}} onConfirm={() => {}} />
    </AppProvider>,
  );
}

describe("MoveFolderConfirm", () => {
  it("names the holder when there is one", () => {
    mount("Cadre");
    expect(screen.getByText("C:/work/cadre is already part of Cadre.")).toBeTruthy();
  });

  /*
    No name, so the sentence says what is true -- another project holds it -- rather than trailing
    off into the blank the empty string leaves ("is already part of ."). The move is still on offer:
    the decision needs a holder to exist, not a holder to be named.
  */
  it("says another project rather than nothing when the holder has no name", () => {
    mount("");
    expect(screen.getByText("C:/work/cadre is already part of another project.")).toBeTruthy();
    expect(screen.queryByText(/part of \./)).toBeNull();
  });
});
