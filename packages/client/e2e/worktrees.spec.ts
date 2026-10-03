import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/**
 * **A project's worktrees, driven in a real browser** (#1138).
 *
 * `WorktreesSection.test.tsx` mounts the page directly and asserts what it sends, what it refuses to
 * send and what it does with a refusal. What it cannot assert is the part that makes this a feature
 * rather than a component: that a user with only the window in front of them can *reach* the page from
 * the project they are looking at, and that the rail they land on is about that project. Both are
 * claims about the shell, so both are here.
 *
 * Its own file because CI shards by file and the suite is `fullyParallel`. Nothing below writes
 * anything — the scenario seeds the daemon's answers — so no `describe.serial`.
 */

/**
 * The route: the project heading's menu, then the second page of the edit-project panel.
 *
 * The heading is the one door to a project's settings, which is where this page has to be reachable
 * from — a worktrees page nobody can find is the gap this issue is about, one level up.
 */
async function openWorktrees(page: import("@playwright/test").Page): Promise<import("@playwright/test").Locator> {
  await page.getByRole("heading", { level: 3 }).filter({ hasText: "cadre" }).first()
    .getByLabel("actions for cadre").click();
  await page.getByRole("menuitem", { name: "Edit project" }).click();
  // A panel in the editor area since the dialog was retired; the variable keeps its old name below.
  const dialog = page.getByRole("region", { name: "Edit cadre" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("navigation", { name: "project settings sections" })
    .getByRole("button", { name: "Worktrees" }).click();
  return dialog;
}

test("Project settings reaches the worktrees page from the project's own heading", async ({ page }) => {
  await gotoScenario(page, "sidebar-project-worktrees");

  const dialog = await openWorktrees(page);

  // The rail names both pages, and the one being shown says so. Which page is open matters here more
  // than it did with one section: a reader who lands on General and sees no worktrees has to be able
  // to tell "wrong page" from "no worktrees".
  const nav = dialog.getByRole("navigation", { name: "project settings sections" });
  await expect(nav.getByRole("button")).toHaveText(["General", "Worktrees"]);
  await expect(nav.getByRole("button", { name: "Worktrees" })).toHaveAttribute("aria-current", "page");

  // The list itself: the main checkout, a clean worktree, a dirty one with a chat in it, and one whose
  // directory is gone. Each row carries the two facts that tell them apart — the branch and the path.
  await expect(dialog.getByText("main checkout")).toBeVisible();
  await expect(dialog.getByText("feat/parser")).toBeVisible();
  await expect(dialog.getByText("fix/1113")).toBeVisible();
  await expect(dialog.getByText("3 uncommitted files")).toBeVisible();
  await expect(dialog.getByText("missing on disk")).toBeVisible();
});

/**
 * **Removing one asks, and the question states what is lost.**
 *
 * The whole point of the confirmation is that a reader cannot lose a checkout's uncommitted work
 * without having been told, so the assertion is on the *sentences*: the folder goes, uncommitted work
 * goes, and the branch is a separate decision with its own consequence.
 */
test("removing a worktree states what is lost and asks about the branch separately", async ({ page }) => {
  await gotoScenario(page, "sidebar-project-worktrees");
  const dialog = await openWorktrees(page);

  await dialog.getByLabel("remove the worktree fix/1113").click();

  const remove = page.getByRole("dialog", { name: /Remove the worktree/ });
  await expect(remove).toBeVisible();
  await expect(remove.getByText(/Anything you have not committed in it is gone/)).toBeVisible();
  await expect(remove.getByText(/A deleted branch is gone unless it was merged or pushed/)).toBeVisible();
  // The branch checkbox is off to begin with: the non-destructive answer is the default one.
  await expect(remove.getByLabel(/Also delete the branch/)).not.toBeChecked();
});

/**
 * **An observer is not offered a control the daemon would refuse** (#867).
 *
 * The daemon requires the machine's owner or a collaborator for a worktree write, so a reader with
 * `read` sees the list and none of the actions — and a sentence saying why, rather than a page of
 * controls that answer with a refusal.
 */
test("a read-only role can list worktrees and is offered no way to change them", async ({ page }) => {
  await gotoScenario(page, "sidebar-project-worktrees-readonly");
  const dialog = await openWorktrees(page);

  await expect(dialog.getByText("feat/parser")).toBeVisible();
  await expect(dialog.getByLabel("new worktree")).toHaveCount(0);
  await expect(dialog.getByLabel("remove the worktree feat/parser")).toHaveCount(0);
  await expect(dialog.getByText(/owner or a collaborator/)).toBeVisible();
});

/**
 * A folder that is not a repository says so, rather than showing an empty worktree list: "no
 * worktrees" is a claim about a repository, and a plain directory has no such thing to say.
 */
test("a project that cannot isolate says so instead of showing an empty list", async ({ page }) => {
  await gotoScenario(page, "sidebar-project-worktrees-norepo");
  const dialog = await openWorktrees(page);

  await expect(dialog.getByText(/not a repository CADRE can isolate/)).toBeVisible();
  await expect(dialog.getByText("This repository has no linked worktrees yet.")).toHaveCount(0);
});
