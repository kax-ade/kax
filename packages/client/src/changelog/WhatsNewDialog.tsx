import { useEffect, useState } from "react";
import type { ChangelogEntry } from "../../scripts/changelog.mjs";
import { useT } from "../i18n/index.js";
import { MarkdownContent } from "../components/markdown/Markdown.js";
import { Button } from "../components/ui/button.js";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "../components/ui/dialog.js";
import { loadChangelog } from "./changelog.js";

type Full = { status: "loading" } | { status: "shown"; entries: ChangelogEntry[] } | { status: "failed" };

/**
 * Release notes. With `version` + `entries` it opens on what changed since the last version seen
 * (the first launch after an update); without them, on the whole history (Settings › About).
 */
export function WhatsNewDialog({
  open,
  onClose,
  version,
  entries,
  load = loadChangelog,
}: {
  open: boolean;
  onClose: () => void;
  version?: string;
  entries?: ChangelogEntry[];
  load?: () => Promise<ChangelogEntry[]>;
}) {
  const t = useT();
  const [full, setFull] = useState<Full | null>(entries === undefined ? { status: "loading" } : null);

  useEffect(() => {
    if (!open || full?.status !== "loading") return;
    let cancelled = false;
    load().then(
      (all) => { if (!cancelled) setFull({ status: "shown", entries: all }); },
      () => { if (!cancelled) setFull({ status: "failed" }); },
    );
    return () => { cancelled = true; };
  }, [open, full, load]);

  const shown = full === null ? entries ?? [] : full.status === "shown" ? full.entries : [];
  const title = full === null && version ? t("settings.whatsNew.titleSince", { version }) : t("settings.whatsNew.titleFull");

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        <div className="flex max-h-[60vh] flex-col gap-6 overflow-y-auto pr-1" data-testid="whats-new-entries">
          {full?.status === "loading" ? <p className="text-sm text-muted-foreground">{t("settings.whatsNew.loading")}</p> : null}
          {full?.status === "failed" ? <p className="text-sm text-destructive" role="alert">{t("settings.whatsNew.failed")}</p> : null}
          {shown.map((entry) => (
            <section key={entry.version} aria-label={entry.version}>
              <h3 className="mb-2 font-mono text-sm text-muted-foreground">
                <span className="text-foreground">{entry.version}</span> · {entry.date}
              </h3>
              <MarkdownContent text={entry.markdown} variant="document" />
            </section>
          ))}
        </div>
        <DialogFooter>
          {full === null ? (
            <Button type="button" variant="outline" size="sm" onClick={() => setFull({ status: "loading" })}>
              {t("settings.whatsNew.viewFull")}
            </Button>
          ) : null}
          <Button type="button" size="sm" onClick={onClose}>{t("settings.whatsNew.close")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
