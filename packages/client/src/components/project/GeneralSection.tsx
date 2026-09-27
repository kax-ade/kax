import { useState } from "react";
import { useController } from "../../react/context.js";
import { useT } from "../../i18n/index.js";
import { canManageWorkspace, useActiveWorkspace } from "../use-active-workspace.js";
import { Button } from "../ui/button.js";
import { Input } from "../ui/input.js";
import type { ProjectEntry } from "../session-list.js";
import { describeProjectWriteError } from "./errors.js";

/**
 * The project's name, and the one control that changes it.
 *
 * ## Where the name lives, and why this is the only place it can be written
 *
 * A project in a relay workspace **is** a row of `public."WorkspaceProject"` -- the org tree is what
 * names it (`session-list.ts`'s `indexOrg`), and every label the app draws for it is derived from
 * that one string. So the rename is a relay write and nothing here is cached: `renameOrgProject`
 * refetches the tree, the switcher re-derives the entry, and this page is handed the new one.
 *
 * An entry with **no `orgProject`** is a different kind of thing wearing the same word: a directory
 * the daemon registered, or one inferred from a session's cwd. Those have no stored name at all --
 * `ProjectRegistry::add` calls them after their folder's basename
 * (`crates/cadre-daemon-support/src/projects/registry.rs`) -- so there is nothing to write, and the
 * section says so rather than offering a field that could only fail.
 *
 * ## The gate is the workspace role, and it is deliberately narrower than the relay's
 *
 * The relay allows `canManageProject`: a workspace owner/admin **or** a managing row in
 * `WorkspaceProjectMember`. An `OrgTree` carries only the first of those, so this cannot offer the
 * control to a project-scoped manager who is not also a workspace manager -- they are told to ask,
 * and the sentence names both routes so the ask is addressed to the right person. Widening it would
 * need a `GET /projects/{id}/members` read this page does not do today.
 *
 * Following `workspace/GeneralSection`: the control is **disabled with the reason on it** rather than
 * hidden, because somebody who cannot see that renaming exists has no way to know what to ask for.
 */
export function ProjectGeneralSection({ entry }: { entry: ProjectEntry }) {
  const t = useT();
  const controller = useController();
  const workspace = useActiveWorkspace();
  const orgProject = entry.orgProject;
  const canRename = orgProject !== undefined && canManageWorkspace(workspace);

  const [name, setName] = useState(entry.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState(false);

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
    if (!orgProject || !canRename || !changed) return;
    setBusy(true);
    setError(undefined);
    setSaved(false);
    try {
      await controller.renameOrgProject(orgProject.projectId, trimmed);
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

      {orgProject === undefined ? (
        <p aria-label={t("project.settings.unnamedAria")} className="text-xs text-muted-foreground">
          {t("project.settings.unnamed", { name: entry.name })}
        </p>
      ) : null}
    </div>
  );
}
