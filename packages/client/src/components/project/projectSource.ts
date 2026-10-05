import type { OrgProjectNode } from "@cadre/protocol";
import { LOCAL_MACHINE_SEED_ID } from "../machine-overview.js";

/**
 * **What kind of project this is, stated once.**
 *
 * The client has two ways for a project to exist and every rule about it is one of a handful of
 * differences between them. A relay workspace project is a record on a server with a name, checkouts
 * on any number of machines, members and roles; a local project is a folder the daemon registered
 * (#914), on one machine, with nothing behind it but that machine's registry. The two share a page, a
 * folder list and a rename box, so the differences have to be something a component *asks* rather
 * than something it re-derives from `org === undefined` at every site — which is what this file is.
 *
 * **The boundary stays honest because nothing keeps a `contextKind` or `=== "local"` test.** Every
 * question is a field here, so the day a third kind arrives it is a factory in this file rather than
 * a hunt through the components. The one rule that used to be written out five times, {@link isHere},
 * is a function of the caller rather than a field, because the caller — not the record — knows which
 * machine the reader is looking at.
 */
export interface ProjectScope {
  kind: "org" | "local";
  /** How many machines a project of this kind may span. Local projects are one machine's. */
  machines: "one" | "many";
  /**
   * Whether unclaimed folders are listed as projects of their own (#944).
   *
   * True locally, where a folder sessions ran in is a project until somebody registers it; false in a
   * shared workspace, whose project list is that workspace's projects and nothing else (D3).
   */
  listsInferredFolders: boolean;
  /** Whether sessions group by the repository the daemon resolved rather than by raw cwd (#914). */
  groupsByRepository: boolean;
  /** Whether a project with no folder at all is offered — a relay project is a name first. */
  allowsEmptyProject: boolean;
  /** Whether this project always draws a row for its own machine, work or no work (D7). */
  alwaysListsItsMachine: boolean;
  /** Whether the project has members, roles and presence behind it. False locally. */
  shared: boolean;
  /** Whether this user may change it. The daemon and the relay still enforce their own answer. */
  writable: boolean;
}

/** The scope of a workspace project: checkouts on any machine, and an id the relay minted. */
export const ORG_SCOPE: ProjectScope = {
  kind: "org",
  machines: "many",
  listsInferredFolders: false,
  groupsByRepository: false,
  allowsEmptyProject: true,
  alwaysListsItsMachine: false,
  shared: true,
  writable: true,
};

/** The scope of a local project: one machine, one folder tree, nothing behind either but the daemon. */
export const LOCAL_SCOPE: ProjectScope = {
  kind: "local",
  machines: "one",
  listsInferredFolders: true,
  groupsByRepository: true,
  allowsEmptyProject: false,
  alwaysListsItsMachine: true,
  shared: false,
  // The machine's own registry is the only writer, and it enforces its own answer separately
  // (`useMachineWritable`); there is no second gate for the client to close here.
  writable: true,
};

/** The scope for one kind. The one place a caller turns a kind into a set of rules. */
export function scopeOf(kind: ProjectScope["kind"]): ProjectScope {
  return kind === "local" ? LOCAL_SCOPE : ORG_SCOPE;
}

/**
 * **The two-spelling rule, stated once**: whether a folder recorded under `machineId` is a folder of
 * the machine the caller calls `here`.
 *
 * A local daemon's id has two spellings. The row learned its real id late, and `project.add` stores
 * whatever `machineId` the *client* sent rather than stamping its own, so every folder registered by
 * a client built before that is filed under `"local"` (`LOCAL_MACHINE_SEED_ID`) and nothing re-files
 * it. The two denote one machine, and dropping either is how folders go missing: a folder filed under
 * `"local"` is off the page entirely — not in Registered, not in Discovered, because `byPath` still
 * sees the path as claimed — so it cannot be un-registered by the person who registered it.
 *
 * A workspace's machine id has one spelling and never matches the seed, so the second arm is dead
 * there and harmless. This is the rule `sidebar-tree`, `projectFootprint`, `addableFolders`,
 * `NewProjectPage` and `LocalFoldersSection` each wrote out for themselves.
 */
export function isHere(kind: ProjectScope["kind"], here: string | undefined, machineId: string): boolean {
  if (here === undefined) return false;
  return machineId === here || (kind === "local" && machineId === LOCAL_MACHINE_SEED_ID);
}

/**
 * One folder a project holds, on one machine — **the shape both kinds normalise into**.
 *
 * Deliberately not `OrgCheckoutInfo`, which the relay's rows are. A local project's folders have no
 * relay row, and that shape requires a `checkoutId` and a `createdAt` that would have to be invented
 * for them: an id nothing can look up, in the one field a remove acts on. So the common shape is the
 * fields both sources really have, and `checkoutId` says which of the two a row came from.
 *
 * `daemonProjectId` mirrors `OrgCheckoutInfo`'s nullable field rather than using `undefined`, because
 * a checkout the relay has recorded as *not yet* registered on its machine and a daemon project this
 * client has not been told about are different states to the two readers that discriminate.
 */
export interface ProjectFolder {
  machineId: string;
  /** As the machine spells it. */
  path: string;
  /** The daemon project that registers it, when the machine has reported one. */
  daemonProjectId?: string;
  /** The relay's checkout row, when the project is a workspace project. */
  checkoutId?: string;
}

/**
 * A local project's own identity — **the `#914` filing, as the model reads it**.
 *
 * Deliberately the smallest thing that can answer "which daemon projects is this": the root folder
 * the project is named after. The *name* a user gives one lives elsewhere (`store/localProjects.ts`),
 * keyed by this root's identity, because membership stays the daemon's and only the name is the
 * client's. Nothing outside this file and the model that builds it should hold one of these.
 */
export interface LocalProjectRecord {
  /** The root folder's daemon project id — the id every other folder is filed under. */
  projectId: string;
  /** The root folder, as the machine spells it. Root first in {@link ProjectRecord.folders} too. */
  rootPath: string;
}

/**
 * **One project, as everything that draws or edits it wants it.**
 *
 * The point of the type is that a component holding one of these cannot tell whether the project
 * behind it came from the relay's org tree or from a machine's registry, and does not need to: what
 * differs is {@link ProjectScope}, which it is given, and which daemon projects the folders address,
 * which is {@link ProjectRecord.folders}.
 */
export interface ProjectRecord {
  /** `"org:<projectId>"` for a workspace project; the daemon's own id for a local one. */
  key: string;
  name: string;
  /** The relay's `createdAt` for a workspace project. Empty for a local one, which has no such row. */
  createdAt: string;
  scope: ProjectScope;
  /** The relay's row, when a relay tree named this project. What a rename and a checkout write to. */
  org?: OrgProjectNode;
  /** The daemon's filing, when this is a local project. See {@link LocalProjectRecord}. */
  local?: LocalProjectRecord;
  /** Every folder the project holds, from both sources. See {@link ProjectFolder}. */
  folders: ProjectFolder[];
}

/** The record for an org project of the active workspace, whose folders are the relay's checkouts. */
export function orgRecord(project: OrgProjectNode, key: string): ProjectRecord {
  return {
    key,
    name: project.name,
    createdAt: project.createdAt,
    scope: ORG_SCOPE,
    org: project,
    folders: project.checkouts.map((checkout) => ({
      machineId: checkout.machineId,
      path: checkout.path,
      ...(checkout.daemonProjectId === null ? {} : { daemonProjectId: checkout.daemonProjectId }),
      checkoutId: checkout.checkoutId,
    })),
  };
}

/** The record for a local project: a root folder and everything the daemon filed under it. */
export function localRecord(local: LocalProjectRecord, name: string, folders: ProjectFolder[]): ProjectRecord {
  return {
    key: local.projectId,
    name,
    /*
      No row, so no date, and no row to ever mint one: a local project's name lives in this client's
      own map (`store/localProjects.ts`) rather than on a server, so there is no creation time for
      anything to have recorded. Writing one here would be inventing a fact.
    */
    createdAt: "",
    scope: LOCAL_SCOPE,
    local,
    folders,
  };
}
