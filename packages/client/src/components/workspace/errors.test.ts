import { describe, expect, it } from "vitest";
import { describeWorkspaceWriteError } from "./errors.js";

/**
 * `relay/org.ts` throws `Error("<label> failed (<status>)")` - enough to act on, not enough to show.
 * The statuses this maps are the three a reader can do something about, plus the one that must be
 * worded carefully: `requireManage` answers the same 401 for "you are not a manager" and for "there is
 * no such workspace" so the endpoint cannot be used to discover which workspaces exist, which means the
 * copy has to be about permission and never about existence.
 */
describe("describeWorkspaceWriteError", () => {
  it("reads the concealed 401 as permission, never as a missing workspace", () => {
    const message = describeWorkspaceWriteError(new Error("rename workspace failed (401)"));
    expect(message).toBe("You may not manage this workspace.");
    expect(message).not.toMatch(/exist|found|gone|missing/i);
  });

  it("says the same thing for a 403", () => {
    expect(describeWorkspaceWriteError(new Error("set member role failed (403)"))).toBe(
      "You may not manage this workspace.",
    );
  });

  // The owner-targeted member write. The reader needs the target rather than the verb: `owner` is
  // conferred by creating the workspace and is not a role these routes will write or clear.
  it("names the owner for a 409", () => {
    expect(describeWorkspaceWriteError(new Error("remove member failed (409)"))).toBe(
      "The workspace owner cannot be changed here.",
    );
  });

  it("points a 400 at the role, which is the field that causes it", () => {
    expect(describeWorkspaceWriteError(new Error("create workspace invite failed (400)"))).toBe(
      "The relay refused that: check the role and try again.",
    );
  });

  /*
   * Anything else is shown as thrown. A transport failure or an unmapped status is not something this
   * function can explain, and inventing a sentence for it would replace the one clue a bug report has.
   */
  it("passes an unmapped failure through", () => {
    expect(describeWorkspaceWriteError(new Error("list members failed (503)"))).toBe(
      "list members failed (503)",
    );
    expect(describeWorkspaceWriteError(new Error("fetch failed"))).toBe("fetch failed");
  });

  it("survives something that is not an Error", () => {
    expect(describeWorkspaceWriteError("list members failed (401)")).toBe("You may not manage this workspace.");
    expect(describeWorkspaceWriteError(undefined)).toBe("undefined");
  });
});
