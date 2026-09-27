/**
 * When the Plugin Store is allowed to ask the registry anything.
 *
 * # Why this is a rule and not a `useEffect`
 *
 * The Store's catalog is the first thing in this app that would talk to a service on its own. Every
 * naive spelling of "fetch it when the page opens" is a loop: a timer restarts on remount, an effect
 * keyed on its own result re-runs when the result lands, and a search box that drives `?q=` is one
 * request per keystroke. None of those show up in a test that opens the page once — they show up as
 * a service being hammered by a build nobody can reproduce it on.
 *
 * So the decision is a **pure function of state that is already stored**, and it is asked before
 * every fetch:
 *
 * - **Nothing known this run** — fetch. This is the case that makes a relaunch show a catalog at
 *   all; the snapshot lives in memory, so a fresh process starts here.
 * - **The last attempt failed** — do not fetch. A remount is not evidence that a service which just
 *   refused has changed its mind, and re-asking on every open is precisely the storm this exists to
 *   prevent. The failure is on screen, and reopening the app is the retry.
 * - **The registry URL changed** — fetch. A catalog read from one base says nothing about another,
 *   and a stale one would offer *Get* against packages the configured registry does not have.
 * - **Otherwise, at most once a day**, against a timestamp in the config document rather than a
 *   timer, so closing and reopening the Store — or the app — does not buy another request.
 *
 * A stored timestamp in the *future* re-checks rather than suppressing forever: a clock that moved
 * backwards must not be able to switch the update check off permanently.
 */

import type { PluginCatalogEntryMsg } from "@cadre/protocol";
import type { RegistryError } from "./registryClient.js";

/**
 * The last thing the registry said, and which base said it.
 *
 * Held in memory rather than in the config document. The document keeps the *timestamp*, which is
 * the thing that has to survive a relaunch to bound the request rate; keeping the catalog itself
 * there would put a remote service's documents in a file the CLI and the daemon also read, to save
 * one request per launch.
 */
export type PluginCatalogSnapshot = {
  /** The base this was read from, so a changed setting is not answered with another registry's rows. */
  registryUrl: string;
} & (
  | { ok: true; entries: readonly PluginCatalogEntryMsg[] }
  | { ok: false; error: RegistryError }
);

/** One day. The check is a courtesy to the user, not a freshness guarantee. */
export const CATALOG_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

export function shouldCheckCatalog(
  snapshot: PluginCatalogSnapshot | undefined,
  checkedAt: string | undefined,
  registryUrl: string,
  now: number,
): boolean {
  if (registryUrl === "") return false;
  if (snapshot === undefined) return true;
  if (snapshot.registryUrl !== registryUrl) return true;
  if (!snapshot.ok) return false;
  const at = checkedAt === undefined ? Number.NaN : Date.parse(checkedAt);
  if (Number.isNaN(at)) return true;
  return now - at >= CATALOG_CHECK_INTERVAL_MS || now < at;
}
