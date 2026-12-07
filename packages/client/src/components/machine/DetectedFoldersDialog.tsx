import { useMemo, useState, type ReactNode } from "react";
import { useT, type MessageKey } from "../../i18n/index.js";
import { normalizePath } from "../machine-overview.js";
import { relativeTime, type DiscoveredFolder } from "../session-list.js";
import { Button } from "../ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "../ui/dialog.js";
import { Input } from "../ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.js";
import { arrangeDetected, type DetectedGroup, type DetectedSort } from "./detectedFolders.js";
import { EYEBROW } from "../ui/typography.js";

const SORTS: readonly { value: DetectedSort; labelKey: MessageKey }[] = [
  { value: "sessions", labelKey: "machine.folders.sortSessions" },
  { value: "recent", labelKey: "machine.folders.sortRecent" },
  { value: "name", labelKey: "machine.folders.sortName" },
];

const GROUPS: readonly { value: DetectedGroup; labelKey: MessageKey }[] = [
  { value: "location", labelKey: "machine.folders.groupLocation" },
  { value: "parent", labelKey: "machine.folders.groupParent" },
  { value: "none", labelKey: "machine.folders.groupNone" },
];

/**
 * Every unclaimed folder sessions have run in on one machine, as a list to pick from.
 *
 * This is the on-page Discovered list of `LocalFoldersSection`, moved behind a button (design
 * 2026-09-02) -- and being behind a button is what lets it be the *whole* list. On the page it had
 * to be capped at six, because seventeen folders between the registered list and Browse buried both;
 * here the reader asked for the list, so the answer to seventeen is a filter, a sort and a grouping
 * rather than a fold.
 *
 * # Location is the default grouping
 *
 * A long mirror history is mostly *where*: a couple of folders on the work drive, a scatter across
 * the system drive, a temp directory. Grouping by disk makes that shape visible at once, which no
 * sort alone does. "Location" rather than "Drive" because the same control has to be right on a Mac,
 * where `locationOf` answers with `/Volumes/<disk>` or the top-level folder.
 *
 * # Add is per row, and the dialog stays open
 *
 * A checkbox-and-"Add 3" shape was considered. Each add can raise a move-confirm (`addFolder`'s
 * one-folder-one-project rule), and sequencing several of those inside one gesture is complexity the
 * per-row button does not need. The rows are a projection of the store, so a registered folder leaves
 * the list when the daemon confirms it -- the reader can add several in one visit and watch each go.
 *
 * Sort and group are the app's own `Select`, as `PermissionsSection` is. They were native
 * `<select>`s on the argument that two controls with three options each do not need a popover --
 * true as far as it goes, and beside the point: the reason to reach for the shared control is that
 * a toolbar with one platform widget in it looks like two different applications, and Radix's
 * `Select` is the one with the keyboard behaviour already spelled out.
 *
 * Nothing here is persisted. Sort and group reset each time the dialog opens; a stored preference
 * would be a `~/.cadre/gui` field for a control used a few times per machine.
 */
export function DetectedFoldersDialog({
  machineName,
  folders,
  writable,
  busy,
  notice,
  error,
  onAdd,
  onClose,
  title,
  lead,
  actions,
}: {
  machineName: string;
  /**
   * The heading and lead, when the list is offered for something other than registering a folder --
   * the local workspace's "add folder to project" (#914) reuses this whole dialog, filter, sort,
   * grouping and per-row Add included, rather than growing a second list of folders.
   */
  title?: string;
  lead?: string;
  /** Beside Done: that dialog's Browse… for a folder no session has run in. */
  actions?: ReactNode;
  /** This machine's unclaimed folders, already filtered to it. */
  folders: readonly DiscoveredFolder[];
  /** Whether Add may be offered at all -- the same gate as every control on the page. */
  writable: boolean;
  /** Normalized paths whose add is in flight, so only that row's Add is disabled. */
  busy: readonly string[];
  /** The page's own outcome line, shown here too because the page is behind this dialog. */
  notice?: string;
  /** Distinct error line rendered with `role="alert"` and destructive styling (#998 §1). */
  error?: string;
  onAdd: (path: string) => void;
  onClose: () => void;
}) {
  const t = useT();
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<DetectedSort>("sessions");
  const [group, setGroup] = useState<DetectedGroup>("location");
  const groups = useMemo(() => arrangeDetected(folders, { query, sort, group }), [folders, query, sort, group]);
  const shown = groups.reduce((n, g) => n + g.folders.length, 0);
  // Read once per render rather than per row: `relativeTime` takes `now` so a list of thirty rows
  // does not read the clock thirty times and disagree with itself across a minute boundary.
  const now = Date.now();

  return (
    <Dialog open onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent showCloseButton={false} className="max-w-2xl">
        <DialogHeader className="space-y-1 text-left">
          <DialogTitle>{title ?? t("machine.folders.detectedTitle", { machine: machineName })}</DialogTitle>
          <DialogDescription className="text-xs">{lead ?? t("machine.folders.detectedLead")}</DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-2 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            {/*
              Focus lands here. The list is what the dialog is for, but a reader who opened it with
              seventeen folders in mind is more likely to know a word of the one they want than its
              position -- and Tab reaches the first Add in two presses either way.
            */}
            <Input
              autoFocus
              data-testid="detected-filter"
              className="h-8 min-w-[12rem] flex-1 text-xs md:text-xs"
              spellCheck={false}
              autoComplete="off"
              aria-label={t("machine.folders.filterAria")}
              placeholder={t("machine.folders.filterPlaceholder")}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
            <Select value={sort} onValueChange={(next) => setSort(next as DetectedSort)}>
              <SelectTrigger size="sm" className="shrink-0" aria-label={t("machine.folders.sortAria")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {SORTS.map((option) => (
                  <SelectItem key={option.value} value={option.value}>{t(option.labelKey)}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select value={group} onValueChange={(next) => setGroup(next as DetectedGroup)}>
              <SelectTrigger size="sm" className="shrink-0" aria-label={t("machine.folders.groupAria")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {GROUPS.map((option) => (
                  <SelectItem key={option.value} value={option.value}>{t(option.labelKey)}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {/*
            A real height, so the dialog is the same size with three folders and thirty and the
            toolbar above never moves. `scrollbar-monaco` like the page body around it.
          */}
          {/* A fixed height, so filtering does not shrink and re-centre the dialog under the field being typed in. */}
          <div className="scrollbar-monaco h-[50vh] min-h-[10rem] overflow-y-auto">
            {shown === 0 ? (
              // Two empty states, because they are two facts: the list ran out (every row was
              // added in this visit), or the filter matched nothing in a list that is still there.
              <p className="px-1 py-2 text-xs text-muted-foreground">
                {folders.length === 0
                  ? t("machine.folders.detectedNone")
                  : t("machine.folders.detectedNoMatch", { query: query.trim() })}
              </p>
            ) : (
              groups.map((rows) => (
                <section key={rows.key} aria-label={rows.key || undefined} className="flex flex-col gap-1 pb-2">
                  {rows.key === "" ? null : (
                    // `h3`: the dialog's own title is Radix's `h2`, and a heading two levels down
                    // from it would read as a skipped level in the outline.
                    <h3 className={`${EYEBROW} flex items-baseline gap-2 px-1 pt-1`}>
                      {/* A path: its own case and spacing, in the path face, not the eyebrow's caps. */}
                      <span className="break-all font-mono text-xs normal-case tracking-normal">{rows.key}</span>
                      <span className="shrink-0 font-normal normal-case tabular-nums">
                        {t("machine.folders.folderCount", { count: rows.folders.length })}
                      </span>
                    </h3>
                  )}
                  <ul className="flex flex-col gap-1">
                    {rows.folders.map((folder) => {
                      // Empty for a stamp that will not parse; the line is then left out rather than
                      // reading "last used " with nothing after it.
                      const when = relativeTime(folder.lastActiveAt, now);
                      return (
                      <li key={folder.path} className="flex items-center gap-2 rounded-md bg-accent px-2 py-1">
                        <span className="min-w-0 flex-1">
                          {/* `name`, which is also what the Name sort and the filter read, so the
                              three cannot disagree about what a row is called. */}
                          <span className="block truncate font-medium">{folder.name}</span>
                          <span className="block break-all font-mono text-xs text-muted-foreground">{folder.path}</span>
                        </span>
                        <span className="shrink-0 text-right text-2xs tabular-nums text-muted-foreground">
                          <span className="block">{t("machine.folders.sessionCount", { count: folder.sessionCount })}</span>
                          {when === "" ? null : <span className="block">{t("machine.folders.lastUsed", { when })}</span>}
                        </span>
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={!writable || busy.includes(normalizePath(folder.path))}
                          aria-label={t("machine.folders.addAria", { path: folder.path })}
                          onClick={() => onAdd(folder.path)}
                        >
                          {t("machine.folders.add")}
                        </Button>
                      </li>
                      );
                    })}
                  </ul>
                </section>
              ))
            )}
          </div>

          {error ? (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          ) : null}
          {notice ? (
            <p role="status" className="text-xs text-muted-foreground">
              {notice}
            </p>
          ) : null}

          <div className="flex items-center justify-between gap-2">
            <span className="text-2xs tabular-nums text-muted-foreground">
              {t("machine.folders.folderCount", { count: folders.length })}
            </span>
            <span className="flex items-center gap-2">
              {actions}
              <Button variant="ghost" onClick={onClose}>{t("machine.folders.done")}</Button>
            </span>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
