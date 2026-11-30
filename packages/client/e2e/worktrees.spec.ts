import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/**
 * **A project's worktrees, driven in a real browser** (#1138).
 *
 * Project settings no longer hosts worktrees. Drive the retained component in its own scenarios.
 *
 * Its own file because CI shards by file and the suite is `fullyParallel`. Nothing below writes
 * anything — the scenario seeds the daemon's answers — so no `describe.serial`.
 */

test("the worktree list distinguishes the main, dirty, and missing checkouts", async ({ page }) => {
  await gotoScenario(page, "project-worktrees-list");

  // The list itself: the main checkout, a clean worktree, a dirty one with a chat in it, and one whose
  // directory is gone. Each row carries the two facts that tell them apart — the branch and the path.
  await expect(page.getByText("main checkout")).toBeVisible();
  await expect(page.getByText("feat/parser")).toBeVisible();
  await expect(page.getByText("fix/1113")).toBeVisible();
  await expect(page.getByText("3 uncommitted files")).toBeVisible();
  await expect(page.getByText("missing on disk")).toBeVisible();
});

/**
 * **Removing one asks, and the question states what is lost.**
 *
 * The whole point of the confirmation is that a reader cannot lose a checkout's uncommitted work
 * without having been told, so the assertion is on the *sentences*: the folder goes, uncommitted work
 * goes, and the branch is a separate decision with its own consequence.
 */
test("removing a worktree states what is lost and asks about the branch separately", async ({ page }) => {
  await gotoScenario(page, "project-worktrees-list");
  await page.getByLabel("remove the worktree fix/1113").click();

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
  await gotoScenario(page, "project-worktrees-member");
  await expect(page.getByText("feat/parser")).toBeVisible();
  await expect(page.getByLabel("new worktree")).toHaveCount(0);
  await expect(page.getByLabel("remove the worktree feat/parser")).toHaveCount(0);
  await expect(page.getByText(/owner or a collaborator/)).toBeVisible();
});

/**
 * A folder that is not a repository says so, rather than showing an empty worktree list: "no
 * worktrees" is a claim about a repository, and a plain directory has no such thing to say.
 */
test("a project that cannot isolate says so instead of showing an empty list", async ({ page }) => {
  await gotoScenario(page, "project-worktrees-unavailable");
  await expect(page.getByText(/not a repository CADRE can isolate/)).toBeVisible();
  await expect(page.getByText("This repository has no linked worktrees yet.")).toHaveCount(0);
});
