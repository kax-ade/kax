import { useT } from "../../i18n/index.js";
import { requestSearch } from "../../search/intent.js";
import { Button } from "../ui/button.js";
import { PAGE_TITLE } from "../ui/typography.js";
import { openWorkspacePage } from "./route.js";
import { CreateProjectAction } from "./StartActions.js";

/**
 * What a **shared** workspace shows when nothing is open (#944): its start page.
 *
 * It used to keep VS Code's empty-editor watermark, which offers nothing a reader of this app can
 * press. The local workspace's home page is about the box the reader is sitting at (engine, agents,
 * this machine's settings), and none of that is theirs to act on here. So this page carries only the
 * workspace-wide entry points that already exist: create a project, through the same dialog the
 * project switcher opens, and search every chat, the pair `Ctrl+Shift+F` sends. Importing local
 * sessions is the local workspace's alone, and is not offered.
 */
export function WorkspaceHomePage() {
  const t = useT();
  return (
    <div className="scrollbar-monaco h-full overflow-y-auto">
      <div data-testid="workspace-home" className="mx-auto flex max-w-xl flex-col gap-4 p-6">
        <div className="flex flex-col gap-1">
          <h2 className={PAGE_TITLE}>{t("workspace.start.title")}</h2>
          <p className="text-xs text-muted-foreground">{t("workspace.start.lead")}</p>
        </div>
        <section className="flex flex-col items-start gap-2">
          <p className="max-w-prose text-xs text-muted-foreground">{t("workspace.start.createLead")}</p>
          <CreateProjectAction ariaLabel={t("workspace.start.createProjectAria")} />
        </section>
        <section className="flex flex-col items-start gap-2 border-t border-divider pt-3">
          <p className="text-xs text-muted-foreground">{t("workspace.start.searchLead")}</p>
          <Button
            variant="outline"
            size="sm"
            data-testid="start-search"
            onClick={() => {
              openWorkspacePage("search");
              requestSearch({ query: "", run: false });
            }}
          >
            {t("search.panel.title")}
          </Button>
        </section>
      </div>
    </div>
  );
}
