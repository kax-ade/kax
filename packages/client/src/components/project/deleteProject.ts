import { folderKey } from "../../store/localProjects.js";
import type { ProjectEntry } from "../session-list.js";

/**
 * **Deleting a project**, for both kinds, as one operation.
 *
 * What a project *is* differs between the two, so what deleting one removes does too -- but the
 * promise to the reader is the same, and it is the relay's: the project is gone, its folders are no
 * longer filed under anything, and nothing on disk is touched.
 *
 * - **A workspace project** is a row on the relay. `DELETE /projects/{id}` removes it with its
 *   checkouts and members and unlinks its sessions, in one transaction. Machines keep their daemon
 *   projects -- the rule a move between projects follows (`addFolder`) -- so a colleague's folder is
 *   not unregistered from their own machine by somebody else's delete.
 * - **A local project** is a root folder and the folders the daemon filed under it, and its name.
 *   There is no row, so deleting it is removing each folder from the machine's registry and then the
 *   name. That is the local reading of the same promise: on a one-user, one-machine relay, a
 *   project's checkouts *are* the machine's records of its folders.
 */
export type DeleteProjectRequest =
  | { kind: "org"; projectId: string }
  | {
      kind: "local";
      /** The root folder, which the name is stored under and which is removed last. */
      root: { machineId: string; projectId: string };
      /** Every other folder filed under it, by daemon project id. */
      filed: string[];
    };

/** The subset of the controller and the store a delete needs. */
export interface DeleteProjectController {
  deleteOrgProject(projectId: string): Promise<void>;
  removeDaemonProject(projectId: string): Promise<void>;
  forgetLocalProjectName(key: string): void;
}

/**
 * What deleting this entry would delete, or `undefined` for an entry that is not a project.
 *
 * Read from {@link ProjectEntry.record}, which says which kind the entry is; a hand-built entry with
 * only `orgProject` on it is a workspace project, as everywhere else that falls back to it. An
 * inferred folder and "Not in project" have no record and nothing to delete -- the first is a project
 * only until somebody registers it.
 */
export function deleteRequestFor(entry: ProjectEntry): DeleteProjectRequest | undefined {
  const org = entry.record?.org ?? entry.orgProject;
  if (org !== undefined) return { kind: "org", projectId: org.projectId };
  const local = entry.record?.local;
  if (local === undefined) return undefined;
  const root = entry.checkouts.find((held) => held.project.projectId === local.projectId)?.project;
  if (root === undefined) return undefined;
  return {
    kind: "local",
    root: { machineId: root.machineId, projectId: root.projectId },
    filed: entry.checkouts
      .map((held) => held.project.projectId)
      .filter((projectId) => projectId !== local.projectId),
  };
}

/**
 * Delete it.
 *
 * A local project's folders go **one at a time, root last**, each removal awaited. The order is what
 * keeps this a delete: removing the root while folders are still filed under it makes the daemon
 * *promote* one of them (`ProjectRegistry::remove`), which re-roots the project rather than ending it
 * -- the name would follow onto the heir (`carryPromotedName`), and a remove that later failed would
 * leave a renamed survivor rather than a smaller project. Awaited because the daemon runs each
 * project command in a task of its own, so commands sent together do not land in the order sent.
 *
 * The name goes **last, and only once every folder is gone**: a delete that fails part-way leaves a
 * project with fewer folders, which should keep what it was called. The failure is the caller's to
 * report, and running it again finishes the job -- every folder it already removed is simply no longer
 * listed.
 */
export async function deleteProject(request: DeleteProjectRequest, controller: DeleteProjectController): Promise<void> {
  if (request.kind === "org") {
    await controller.deleteOrgProject(request.projectId);
    return;
  }
  for (const projectId of request.filed) await controller.removeDaemonProject(projectId);
  await controller.removeDaemonProject(request.root.projectId);
  controller.forgetLocalProjectName(folderKey(request.root.machineId, request.root.projectId));
}
