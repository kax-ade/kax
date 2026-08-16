import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isEditorLayoutEnforced,
  onEditorLayoutEnforcedChange,
  resetEditorLayoutPolicy,
  setEditorLayoutEnforced,
} from "./layoutPolicy.js";

/**
 * One bit, and the notification that makes it usable.
 *
 * The flag exists so a feature needing a column of its own (the markdown pane's Side by side) can
 * ask *"is the layout mine to arrange?"* without importing buddy mode and closing a cycle. The
 * subscription is what keeps the affordances gated on it correct across a mid-session layout switch
 * - which is no longer a user flipping the setting §4 of the buddy spec describes, since that was
 * withdrawn, but is still reachable by a scenario and by buddy mode standing down on a degrade.
 */

describe("editor layout policy", () => {
  afterEach(() => { resetEditorLayoutPolicy(); });

  it("starts out unenforced, as a page with no layout mode running would", () => {
    expect(isEditorLayoutEnforced()).toBe(false);
  });

  it("notifies on a change and reports the new value", () => {
    const listener = vi.fn(() => { expect(isEditorLayoutEnforced()).toBe(true); });
    onEditorLayoutEnforcedChange(listener);

    setEditorLayoutEnforced(true);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(isEditorLayoutEnforced()).toBe(true);
  });

  /**
   * A repaint of every open markdown pane hangs off this, and `AppShell`'s effect re-runs on
   * unrelated dependency changes - so a set to the value already held has to be silent.
   */
  it("stays silent when told what it already knows", () => {
    const listener = vi.fn();
    onEditorLayoutEnforcedChange(listener);

    setEditorLayoutEnforced(false);
    expect(listener).not.toHaveBeenCalled();

    setEditorLayoutEnforced(true);
    setEditorLayoutEnforced(true);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("stops notifying once unsubscribed", () => {
    const listener = vi.fn();
    const unsubscribe = onEditorLayoutEnforcedChange(listener);
    unsubscribe();

    setEditorLayoutEnforced(true);
    expect(listener).not.toHaveBeenCalled();
  });

  /**
   * The markdown registration's own listener is disposed from a teardown that can be triggered by
   * the very change being delivered, so unsubscribing mid-notification must not skip a sibling.
   */
  it("delivers to every listener even when one unsubscribes itself mid-notification", () => {
    const second = vi.fn();
    const unsubscribeFirst = onEditorLayoutEnforcedChange(() => { unsubscribeFirst(); });
    onEditorLayoutEnforcedChange(second);

    setEditorLayoutEnforced(true);
    expect(second).toHaveBeenCalledTimes(1);
  });
});
