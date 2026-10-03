import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { changeLocale } from "../../i18n/index.js";
import { DEFAULT_LOCALE } from "../../i18n/locale.js";
import { RelayUnreachable } from "../../relay/errors.js";
import { RelayOrgError } from "../../relay/org.js";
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
   * Anything else used to be shown exactly as thrown, so that no sentence replaced the one clue a bug
   * report has. #1104 changed that, because the thrown text is `org.ts`'s English and these screens
   * are translated -- but kept the clue: an unmapped status still names its number, and an error this
   * function does not recognise keeps its own message inside a translated frame. Only the network
   * failure, whose message is the browser's and says nothing more, is replaced outright.
   */
  it("keeps the clue in an unmapped failure", () => {
    expect(describeWorkspaceWriteError(new Error("list members failed (503)"))).toBe(
      "The relay could not complete that (HTTP 503).",
    );
    expect(describeWorkspaceWriteError(new Error("fetch failed"))).toBe("Something went wrong: fetch failed");
    // A bare `TypeError` is not taken for the network: only a rejection `reachable` tagged is.
    expect(describeWorkspaceWriteError(new TypeError("x is undefined"))).toBe("Something went wrong: x is undefined");
  });

  /*
   * What `org.ts` actually throws. A refusal with a body is spelled `<label> failed (409): <sentence>`,
   * so reading the status off the end of the message never matched one -- every ordinary refusal
   * skipped the sentences above, in English too (found in #1104's review).
   */
  it.each([
    [401, "You may not manage this workspace."],
    [403, "You may not manage this workspace."],
    [409, "The workspace owner cannot be changed here."],
    [400, "The relay refused that: check the role and try again."],
    [503, "The relay could not complete that (HTTP 503)."],
  ])("maps a real %i refusal that carries the relay's sentence", (status, shown) => {
    const refusal = new RelayOrgError("set workspace member role", status, { error: "forbidden" });
    expect(describeWorkspaceWriteError(refusal)).toBe(shown);
  });

  it("calls a request that got no answer unreachable", () => {
    expect(describeWorkspaceWriteError(new RelayUnreachable("Failed to fetch"))).toBe(
      "Could not reach the relay. Check your connection and try again.",
    );
  });

  it("survives something that is not an Error", () => {
    expect(describeWorkspaceWriteError("list members failed (401)")).toBe("You may not manage this workspace.");
    expect(describeWorkspaceWriteError(undefined)).toBe("Something went wrong: undefined");
  });
});

/** #1104: a `zh-CN` reader is told why, in Chinese, for every shape the function answers. */
describe("describeWorkspaceWriteError in zh-CN", () => {
  beforeAll(async () => {
    await changeLocale("zh-CN");
  });
  afterAll(async () => {
    await changeLocale(DEFAULT_LOCALE);
  });

  it.each([
    ["rename workspace failed (401)", "你无权管理此工作区。"],
    ["set member role failed (403)", "你无权管理此工作区。"],
    ["remove member failed (409)", "无法在此更改工作区所有者。"],
    ["create workspace invite failed (400)", "中继拒绝了该操作：请检查角色后重试。"],
    ["list members failed (503)", "中继未能完成该操作（HTTP 503）。"],
  ])("%s", (thrown, shown) => {
    expect(describeWorkspaceWriteError(new Error(thrown))).toBe(shown);
  });

  it("has no English left for a refusal with a sentence, or for a network failure", () => {
    expect(describeWorkspaceWriteError(new RelayOrgError("remove member", 409, { error: "owner" }))).toBe(
      "无法在此更改工作区所有者。",
    );
    expect(describeWorkspaceWriteError(new RelayUnreachable("Failed to fetch"))).toBe("无法连接到中继。请检查网络连接后重试。");
  });
});
