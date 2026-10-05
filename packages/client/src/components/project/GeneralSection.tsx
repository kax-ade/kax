import { useState } from "react";
import { useController, useStoreApi } from "../../react/context.js";
import { useT } from "../../i18n/index.js";
import { canManageWorkspace, useActiveWorkspace } from "../use-active-workspace.js";
import { Button } from "../ui/button.js";
import { Input } from "../ui/input.js";
import type { ProjectEntry } from "../session-list.js";
import { ORG_SCOPE } from "./projectSource.js";
import { folderKey } from "../../store/localProjects.js";
import { describeProjectWriteError } from "./errors.js";

/**
 * The project's name, and the one control that changes it.
 *
 * ## One control, two writers
 *
 * A project's name lives in one of two places and this section writes to whichever one it is:
 *
 *  - A **workspace project** *is* a row of `public."WorkspaceProject"` -- the org tree is what names
 *    it (`session-list.ts`'s `projectIndex`), and every label the app draws for it is derived from
 *    that one string. So its rename is a relay write and nothing here is cached: `renameOrgProject`
 *    refetches the tree, the switcher re-derives the entry, and this page is handed the new one.
 *  - A **local project** has no relay row and the machine's registry has no name field at all -- it
 *    calls a project after its root folder's last segment (`ProjectRegistry::add`). The only place
 *    the name exists is the client's own table (`store/localProjects.ts`), so that is what this
 *    writes, and the sidebar re-derives from it.
 *
 * Both are reached through {@link ProjectEntry.record}, which is present for both kinds, so this is
 * one control rather than two branches. An entry with **no record** is a bare directory -- an
 * unclaimed folder inferred from a session's cwd, which is a project only until somebody registers
 * it -- and there is nothing to write for one, so the section says so rather than offering a field
 * that could only fail.
 *
 * ## The gate is the workspace role, and it is deliberately narrower than the relay's
 *
 * The relay allows `canManageProject`: a workspace owner/admin **or** a managing row in
 * `WorkspaceProjectMember`. An `OrgTree` carries only the first of those, so this cannot offer the
 * control to a project-scoped manager who is not also a workspace manager -- they are told to ask,
 * and the sentence names both routes so the ask is addressed to the right person. Widening it would
 * need a `GET /projects/{id}/members` read this page does not do today. A local project has no
 * members and no roles (`LOCAL_SCOPE.shared`), so there is nobody to ask and the role gate does not
 * apply to it.
 *
 * Following `workspace/GeneralSection`: the control is **disabled with the reason on it** rather than
 * hidden, because somebody who cannot see that renaming exists has no way to know what to ask for.
 */
export function ProjectGeneralSection({ entry }: { entry: ProjectEntry }) {
  const t = useT();
  const controller = useController();
  const store = useStoreApi();
  const workspace = useActiveWorkspace();
  const orgProject = entry.orgProject;
  const record = entry.record;
  /*
    Which project this is, and whether this reader may rename it.

    The record is the ordinary answer ({@link ProjectEntry.record} is set for every kind), but a
    *hand-built* entry -- a fixture, and the projections in `projectFootprint.test.ts` -- has none and
    puts the relay's node on `orgProject` instead. So the fallback is the reading this section had
    before the record existed: a relay node means a workspace project, and `orgProject === undefined`
    with no record means a bare directory.

    The role is asked only about a **shared** project: a local one has no members and no roles
    (`LOCAL_SCOPE.shared`), so `canManageWorkspace` would be answering about a workspace that is not
    its -- and, on a local context, about a workspace that may not exist at all.
  */
  const scope = record?.scope ?? (orgProject === undefined ? undefined : ORG_SCOPE);
  const permitted = scope !== undefined && (scope.shared ? canManageWorkspace(workspace) : true);
  /*
    The **root folder** of a local project, which is what its name is stored under. `recordFor` lists a
    project's root before the folders filed under it, so the first checkout is the root -- and it is
    read here rather than from `record` because the key a write needs is the folder's identity, not
    the record's, and this is the one place that turns one into the other.
  */
  const localRoot = scope?.kind === "local" ? entry.checkouts[0]?.project : undefined;

  const [name, setName] = useState(entry.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState(false);
  const canRename = permitted;

  /**
   * The entry this field is currently synchronised to -- **which project, and which name of it**.
   *
   * Two rules, and neither is optional:
   *
   *  - **A different project always re-seeds.** Otherwise switching projects underneath the dialog
   *    leaves the previous one's name in a box now aimed at a different id.
   *  - **The same project re-seeds only while the field is untouched.** `entry.name` changes
   *    whenever the tree is refetched, which happens on any `org` event -- so a colleague's rename
   *    lands here. If the field followed it unconditionally it would wipe what somebody is typing;
   *    if it never followed it, an *untouched* field would keep the old name while the rail showed
   *    the new one, `changed` would be true with nobody having typed, and the next click on Rename
   *    would put their rename back the way it was. Pristine is `name === seed.name`: what the field
   *    was last set to from an entry.
   *
   * Our own successful rename arrives through the second arm as a *dirty* field -- `name` is what
   * was typed and `seed.name` is what it was before -- so the box keeps the typed text (which is
   * now the stored name) and "Renamed." stays beside it.
   *
   * A render-phase update rather than an effect, which is React's documented answer for adjusting
   * state when a prop changes: an effect corrects it only *after* the render it missed is committed,
   * so the field would paint the stale name for one frame. `MachineSettingsModal` argues the same
   * point at length for its section prop.
   *
   * Keyed on `entry.key`, not `orgProject.projectId`: an entry with no relay row still has one and
   * still needs the field seeded.
   */
  const [seed, setSeed] = useState({ key: entry.key, name: entry.name });
  if (seed.key !== entry.key || seed.name !== entry.name) {
    const pristine = seed.key === entry.key && name === seed.name;
    setSeed({ key: entry.key, name: entry.name });
    if (seed.key !== entry.key || pristine) {
      setName(entry.name);
      setError(undefined);
      setSaved(false);
    }
  }

  const trimmed = name.trim();
  /*
   * Trimmed, and compared against the stored name.
   *
   * Both halves are the validation. `trimmed !== ""` is what refuses an empty *and* a whitespace-only
   * name -- the relay's schema is `z.string().min(1)` with no trim, so `"  "` is a name it would
   * happily store, and the rule has to be here. `!== entry.name` refuses the no-op, which would
   * otherwise spend a round trip and a tree refetch to write back what is already there.
   */
  const changed = trimmed !== "" && trimmed !== entry.name;

  async function rename(): Promise<void> {
    if (!canRename || !changed) return;
    setBusy(true);
    setError(undefined);
    setSaved(false);
    try {
      if (orgProject !== undefined) {
        await controller.renameOrgProject(orgProject.projectId, trimmed);
      } else if (localRoot !== undefined) {
        /*
          A local project's name is written against its **root folder**, which is the identity the
          chat list names the project by and therefore the one the map is keyed on. The root is the
          first checkout: `recordFor` lists a project's root before the folders filed under it.
        */
        store.getState().renameLocalProject(folderKey(localRoot.machineId, localRoot.projectId), trimmed);
      }
      setSaved(true);
    } catch (err) {
      setError(describeProjectWriteError(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="grid gap-4">
      <form
        className="grid gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          void rename();
        }}
      >
        <label className="text-xs font-medium" htmlFor="project-general-name">
          {t("project.settings.nameLabel")}
        </label>
        <div className="flex items-center gap-2">
          <Input
            id="project-general-name"
            aria-label={t("project.settings.nameAria")}
            className="max-w-xs"
            value={name}
            disabled={!canRename || busy}
            onChange={(event) => {
              setName(event.target.value);
              // Cleared on the next keystroke, so "Renamed." cannot sit beside a field that no
              // longer holds the name it is reporting.
              setSaved(false);
              setError(undefined);
            }}
          />
          <Button
            type="submit"
            variant="outline"
            aria-label={t("project.settings.renameAria")}
            disabled={busy || !canRename || !changed}
            aria-describedby={canRename ? undefined : "project-rename-why"}
          >
            {t("project.settings.renameCta")}
          </Button>
        </div>
        {/* Said, not only hovered: a disabled Button takes neither pointer nor focus. */}
        {canRename ? null : <p id="project-rename-why" className="text-xs text-muted-foreground">{t("project.settings.cannotRename")}</p>}
        {error ? (
          <p role="alert" aria-label={t("project.settings.renameErrorAria")} className="text-xs text-destructive">
            {error}
          </p>
        ) : null}
        <p role="status" className="text-xs text-muted-foreground empty:hidden">{saved && !error ? t("project.settings.renamed") : ""}</p>
      </form>

      {/*
        No record at all: a directory the daemon has not registered and no project claims -- a
        project only until somebody registers it. That is the one case with no stored name to write,
        and it says so here rather than beside a disabled field with no explanation.
      */}
      {record === undefined ? (
        <p aria-label={t("project.settings.unnamedAria")} className="text-xs text-muted-foreground">
          {t("project.settings.unnamed", { name: entry.name })}
        </p>
      ) : null}
    </div>
  );
}
