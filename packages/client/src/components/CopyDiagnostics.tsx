/**
 * "Copy diagnostics" (#750): assemble the bundle, **show it**, and copy exactly what was shown.
 *
 * The preview is not a nicety. The bundle is redacted, but a redactor is a heuristic, and the person
 * about to paste it into a public issue is the only one who can judge what in it they would rather
 * not share. So nothing is copied from the button itself: the first press opens the text, and only
 * the Copy button inside it touches the clipboard.
 *
 * Uses the standalone `t` rather than a hook because it also renders inside `ErrorBoundary`'s
 * fallback, which at the root sits outside every provider.
 */

import { useState, type ReactElement } from "react";
import { t } from "../i18n/index.js";

type CopyState = "idle" | "copied" | "failed";

export function CopyDiagnostics({
  build,
  onOpen,
  className,
  defaultOpen = false,
}: {
  /** Produces the bundle text. Read once when the preview opens, and again only on Refresh. */
  build: () => string;
  /** Fired once when the preview opens: where a caller starts fetching what the bundle needs. */
  onOpen?: () => void;
  className?: string;
  /** Start with the preview showing. For the scenario harness, which captures without clicking. */
  defaultOpen?: boolean;
}): ReactElement {
  // The text is **frozen** when the preview opens: what the reader read is what gets copied. Late
  // data (a daemon log that arrives after opening) is offered through Refresh, never slipped in.
  // It is editable, so "remove anything you would rather not post" can be done here.
  const [text, setText] = useState<string | null>(() => (defaultOpen ? build() : null));
  const [copy, setCopy] = useState<CopyState>("idle");

  if (text === null) {
    return (
      <button
        type="button"
        className={className ?? "h-control rounded-md px-3 text-sm hover:bg-accent"}
        onClick={() => {
          onOpen?.();
          setText(build());
          setCopy("idle");
        }}
      >
        {t("misc.diagnostics.open")}
      </button>
    );
  }

  const latest = build();
  const onCopy = (): void => {
    const clipboard = typeof navigator === "undefined" ? undefined : navigator.clipboard;
    if (!clipboard?.writeText) {
      setCopy("failed");
      return;
    }
    clipboard.writeText(text).then(
      () => setCopy("copied"),
      () => setCopy("failed"),
    );
  };

  return (
    <div className="flex w-full max-w-2xl flex-col gap-2 text-left">
      <p className="text-xs text-muted-foreground">{t("misc.diagnostics.preface")}</p>
      <textarea
        aria-label={t("misc.diagnostics.previewAria")}
        className="h-64 w-full resize-y rounded-md border border-border bg-muted/30 p-2 font-mono text-[11px] text-foreground"
        value={text}
        spellCheck={false}
        onChange={(event) => { setText(event.currentTarget.value); setCopy("idle"); }}
      />
      <div className="flex items-center gap-2">
        <button
          type="button"
          className="h-control rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground hover:opacity-90"
          onClick={onCopy}
        >
          {t("misc.diagnostics.copy")}
        </button>
        {stripTime(latest) !== stripTime(text) ? (
          <button
            type="button"
            className="h-control rounded-md px-3 text-sm hover:bg-accent"
            onClick={() => { setText(latest); setCopy("idle"); }}
          >
            {t("misc.diagnostics.refresh")}
          </button>
        ) : null}
        <button
          type="button"
          className="h-control rounded-md px-3 text-sm hover:bg-accent"
          onClick={() => setText(null)}
        >
          {t("misc.diagnostics.close")}
        </button>
        <span role="status" className="text-xs text-muted-foreground">
          {copy === "copied" ? t("misc.diagnostics.copied") : copy === "failed" ? t("misc.diagnostics.copyFailed") : ""}
        </span>
      </div>
    </div>
  );
}

/** The bundle without its `generated:` line, which changes on every build and is not news. */
function stripTime(text: string): string {
  return text.replace(/^generated: .*$/m, "");
}
