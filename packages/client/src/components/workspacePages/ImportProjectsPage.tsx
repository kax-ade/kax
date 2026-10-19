import { useT } from "../../i18n/index.js";
import { useSessionState } from "../../react/context.js";
import { SessionImport } from "../setup/SessionImport.js";
import { ImportStatus, useLocalImport } from "./StartActions.js";

/**
 * **Import projects**: the quick setup's import step, as a page of its own (`openImportProjects`).
 *
 * The same component the setup shows, so the two cannot drift: the Auto register switch, then the
 * folders local sessions ran in that no project holds, each a checkbox, all ticked to start with.
 * Importing every folder is that list as it opens; importing some is unticking the rest. The home
 * page only links here, so the one-click "import all" lives in one place.
 *
 * **Local only.** A shared workspace already has its own projects, and a local folder registered into
 * it may publish its conversations there, so nothing here may act on one: the page says so instead.
 * Importing into a shared workspace is a separate design.
 */
export function ImportProjectsPage() {
  const t = useT();
  const importer = useLocalImport();
  const local = useSessionState((s) => s.contexts.get(s.active.contextId)?.kind === "local");
  return (
    <div className="scrollbar-monaco h-full overflow-y-auto" data-testid="import-projects-page">
      {/* Full height and no bottom padding, so the import's action bar can sit on the page's bottom edge. */}
      <div className="mx-auto flex min-h-full max-w-xl flex-col gap-4 px-6 pt-6">
        {local ? <>
          <SessionImport importer={importer} standalone />
          <ImportStatus importer={importer} />
        </> : <p className="pb-6 text-sm text-muted-foreground">{t("workspace.page.importProjectsLocalOnly")}</p>}
      </div>
    </div>
  );
}
