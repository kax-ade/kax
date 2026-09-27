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
import { Textarea } from "./ui/textarea.js";
import { Button } from "./ui/button.js";

type CopyState = "idle" | "copied" | "failed";

export function CopyDiagnostics({
  build,
  onOpen,
  variant = "ghost",
  defaultOpen = false,
}: {
  /** Produces the bundle text. Read once when the preview opens, and again only on Refresh. */
  build: () => string;
  /** Fired once when the preview opens: where a caller starts fetching what the bundle needs. */
  onOpen?: () => void;
  /** How the closed trigger is drawn; the preview's own buttons are fixed. */
  variant?: "ghost" | "outline";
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
      <Button
        type="button"
        variant={variant}
        className="h-control px-3"
        onClick={() => {
          onOpen?.();
          setText(build());
          setCopy("idle");
        }}
      >
        {t("misc.diagnostics.open")}
      </Button>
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
      <Textarea
        aria-label={t("misc.diagnostics.previewAria")}
        className="h-64 resize-y font-mono text-xs"
        value={text}
        spellCheck={false}
        onChange={(event) => { setText(event.currentTarget.value); setCopy("idle"); }}
      />
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="default" className="h-control px-3"
          onClick={onCopy}
        >
          {t("misc.diagnostics.copy")}
        </Button>
        {stripTime(latest) !== stripTime(text) ? (
          <Button
            type="button"
            variant="ghost" className="h-control px-3"
            onClick={() => { setText(latest); setCopy("idle"); }}
          >
            {t("misc.diagnostics.refresh")}
          </Button>
        ) : null}
        <Button
          type="button"
          variant="ghost" className="h-control px-3"
          onClick={() => setText(null)}
        >
          {t("misc.diagnostics.close")}
        </Button>
        <span role="status" className={`text-xs ${copy === "failed" ? "text-destructive" : "text-muted-foreground"}`}>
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
