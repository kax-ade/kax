import { useRef, useState } from "react";
import { Copy } from "lucide-react";
import { useT } from "../../i18n/index.js";
import { Button } from "../ui/button.js";

/** The source is independent of tokenized HTML and may change while a reply streams. */
export function FenceCopy({ code }: { code: string }) {
  const t = useT();
  const request = useRef(0);
  const [feedback, setFeedback] = useState<{
    code: string;
    state: "copying" | "copied" | "failed";
  }>();
  const state = feedback?.code === code ? feedback.state : undefined;

  async function copy(): Promise<void> {
    const id = ++request.current;
    setFeedback({ code, state: "copying" });
    try {
      await navigator.clipboard.writeText(code);
      if (request.current === id) setFeedback({ code, state: "copied" });
    } catch {
      // An unavailable clipboard and a rejected permission both leave manual selection usable.
      if (request.current === id) setFeedback({ code, state: "failed" });
    }
  }

  return (
    <div className="not-prose flex min-w-0 items-center justify-end gap-2 px-1 pt-1">
      <span role="status" className="min-w-0 text-xs text-muted-foreground">
        {state === undefined ? "" : t(`misc.codeBlock.${state}`)}
      </span>
      <Button
        type="button"
        variant="ghost"
        size="xs"
        className="shrink-0"
        aria-label={t("misc.codeBlock.copyAria")}
        disabled={state === "copying"}
        onClick={() => void copy()}
      >
        <Copy aria-hidden />
        {t("misc.codeBlock.copy")}
      </Button>
    </div>
  );
}
