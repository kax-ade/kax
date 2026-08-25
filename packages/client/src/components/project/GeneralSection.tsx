import { useEffect, useState } from "react";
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

  /*
   * Re-seeded when the *project* changes, not whenever its name does.
   *
   * `workspace/GeneralSection`'s argument, and it applies with the same force: the org tree arrives
   * from the relay and can land while this field is open -- a rename by a colleague, or a switch
   * underneath the modal. Keying on the entry means their edit does not wipe what you are typing,
   * while moving to another project does not leave the previous one's name in a box now aimed at a
   * different id.
   *
   * The key rather than `orgProject.projectId`, because an entry with no relay row still has one and
   * still needs the field seeded from it.
   */
  useEffect(() => {
    setName(entry.name);
    setError(undefined);
    setSaved(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entry.key]);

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
            title={canRename ? undefined : t("project.settings.cannotRename")}
          >
            {t("project.settings.renameCta")}
          </Button>
        </div>
        {error ? (
          <p aria-label={t("project.settings.renameErrorAria")} className="text-xs text-destructive">
            {error}
          </p>
        ) : null}
        {saved && !error ? <p className="text-xs text-muted-foreground">{t("project.settings.renamed")}</p> : null}
      </form>

      {orgProject === undefined ? (
        <p aria-label={t("project.settings.unnamedAria")} className="text-xs text-muted-foreground">
          {t("project.settings.unnamed", { name: entry.name })}
        </p>
      ) : null}
    </div>
  );
}
