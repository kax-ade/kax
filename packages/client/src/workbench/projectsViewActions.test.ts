import { describe, expect, it, vi } from "vitest";
import { runAddProjectAction, setAddProjectAction } from "./projectsViewActions.js";

/**
 * The registry between `ChatList` and the pane's `+` command, without a workbench: the command's
 * whole body is `runAddProjectAction`, so what it reaches is what these hold.
 */
describe("the Add project registry", () => {
  it("runs what was published, and nothing once it is withdrawn", () => {
    const run = vi.fn();
    const release = setAddProjectAction({ run, offered: true, enabled: true });
    runAddProjectAction();
    expect(run).toHaveBeenCalledTimes(1);

    release();
    runAddProjectAction();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("does not run an action that is not offered or not enabled", () => {
    const run = vi.fn();
    const first = setAddProjectAction({ run, offered: false, enabled: true });
    runAddProjectAction();
    first();
    const second = setAddProjectAction({ run, offered: true, enabled: false });
    runAddProjectAction();
    second();
    expect(run).not.toHaveBeenCalled();
  });

  // React does not order an outgoing tree's cleanup before an incoming one's effect.
  it("a stale publisher's release cannot withdraw its replacement", () => {
    const stale = vi.fn();
    const current = vi.fn();
    const releaseStale = setAddProjectAction({ run: stale, offered: true, enabled: true });
    const releaseCurrent = setAddProjectAction({ run: current, offered: true, enabled: true });

    releaseStale();
    runAddProjectAction();

    expect(current).toHaveBeenCalledTimes(1);
    expect(stale).not.toHaveBeenCalled();
    releaseCurrent();
  });
});
