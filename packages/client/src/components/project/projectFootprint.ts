import { normalizePath } from "../machine-overview.js";
import { isHere as isHereRule } from "./projectSource.js";
import type { ProjectEntry } from "../session-list.js";

/** One folder of a project, on one machine. */
export interface FootprintFolder {
  machineId: string;
  /** As the machine spells it. */
  path: string;
  /** The daemon project that registers it, when the machine has reported one. */
  projectId?: string;
  /** The relay's checkout row, when the project is a workspace project. */
  checkoutId?: string;
  /**
   * The folder the project is named after and keyed by: a local project's root, which the others are
   * filed under. Removing it is allowed -- the daemon promotes the next folder (`ProjectRegistry::remove`)
   * -- but it is worth marking, because it is the folder the project's name came from.
   */
  root: boolean;
  /**
   * A folder sessions ran in that no project record names yet -- an *inferred* project's only folder.
   * There is nothing to remove: it is not registered anywhere.
   */
  unregistered: boolean;
}

export interface ProjectFootprint {
  /** The project's folders on the machine the panel calls "this machine", root first. */
  here: FootprintFolder[];
  /** Every other machine's, grouped by machine id in first-seen order. */
  elsewhere: { machineId: string; folders: FootprintFolder[] }[];
}

/**
 * **Where a project is**: every folder it owns, on this machine and on every other.
 *
 * Read from both of the records an entry carries, because neither is complete on its own -- the same
 * reason `candidatePaths` reads both:
 *
 * - `entry.checkouts` holds the daemon projects that resolved: a local project's root and the folders
 *   filed under it (#914), or a workspace project's checkouts whose machine has registered them.
 * - `entry.orgProject.checkouts` holds every checkout the relay knows, including one on a machine that
 *   is offline or has not reported its projects yet. Leaving those out would draw a project as smaller
 *   than it is precisely when one of its machines is away, which is when somebody looks.
 *
 * Deduplicated per machine by daemon project id first and normalized path second, keeping the daemon
 * side's record because that is the one a remove addresses.
 *
 * `"local"` counts as `here` when `localSeed` is set: folders registered by clients older than the local
 * machine's adopted id are filed under that name (see `LocalFoldersSection`), and they are this
 * machine's folders all the same.
 */
export function projectFootprint(
  entry: ProjectEntry,
  here: string | undefined,
  { localSeed = false }: { localSeed?: boolean } = {},
): ProjectFootprint {
  // `localSeed` selects the local two-spelling rule; a workspace project has only one spelling of a
  // machine id. `isHereRule` is that rule (see `projectSource.ts`) rather than a fifth copy of it.
  const kind = localSeed ? "local" : "org";
  const isHere = (machineId: string) => isHereRule(kind, here, machineId);
  const rows: FootprintFolder[] = [];
  const rootKey = entry.kind === "registered" ? entry.key : undefined;

  for (const { project, checkout } of entry.checkouts) {
    rows.push({
      machineId: project.machineId,
      path: project.path,
      projectId: project.projectId,
      ...(checkout === undefined ? {} : { checkoutId: checkout.checkoutId }),
      root: project.projectId === rootKey,
      unregistered: false,
    });
  }
  for (const checkout of entry.orgProject?.checkouts ?? []) {
    const known = rows.some((row) =>
      row.machineId === checkout.machineId
      && ((checkout.daemonProjectId !== null && row.projectId === checkout.daemonProjectId)
        || normalizePath(row.path) === normalizePath(checkout.path)));
    if (known) continue;
    rows.push({
      machineId: checkout.machineId,
      path: checkout.path,
      // The relay recorded which daemon project the checkout resolved to, even when this client has
      // not been told about it: a remove still has to unregister it, not only drop the relay row.
      ...(checkout.daemonProjectId === null ? {} : { projectId: checkout.daemonProjectId }),
      checkoutId: checkout.checkoutId,
      root: false,
      unregistered: false,
    });
  }
  // An inferred project: one folder sessions ran in, which nothing has registered yet.
  if (rows.length === 0 && entry.kind === "inferred" && entry.path !== undefined && here !== undefined) {
    rows.push({ machineId: here, path: entry.path, root: true, unregistered: true });
  }

  const byPath = (a: FootprintFolder, b: FootprintFolder) =>
    Number(b.root) - Number(a.root) || a.path.localeCompare(b.path);
  const elsewhere = new Map<string, FootprintFolder[]>();
  const mine: FootprintFolder[] = [];
  for (const row of rows) {
    if (isHere(row.machineId)) {
      mine.push(row);
      continue;
    }
    const list = elsewhere.get(row.machineId) ?? [];
    list.push(row);
    elsewhere.set(row.machineId, list);
  }
  return {
    here: mine.sort(byPath),
    elsewhere: [...elsewhere].map(([machineId, folders]) => ({ machineId, folders: folders.sort(byPath) })),
  };
}
