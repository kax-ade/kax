import { useRef, useState } from "react";
import { Check, Code2, Copy } from "lucide-react";
import { useT } from "../../i18n/index.js";
import { Button } from "../ui/button.js";
import { Tooltip } from "../ui/tooltip.js";

/** The source is independent of tokenized HTML and may change while a reply streams. */
export function FenceCopy({ code, language }: { code: string; language: string }) {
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
    <div className="not-prose flex min-w-0 items-center justify-between gap-2 px-2 py-1">
      <span className="flex min-w-0 items-center gap-2 text-xs font-medium leading-4 text-muted-foreground">
        <Code2 className="size-4 shrink-0 translate-y-px" aria-hidden />
        <span className="truncate leading-4">{language || t("misc.codeBlock.languageCode")}</span>
      </span>
      <span role="status" className="sr-only">
        {state === undefined ? "" : t(`misc.codeBlock.${state}`)}
      </span>
      <Tooltip label={t("misc.codeBlock.copyAria")}>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-8 shrink-0"
          aria-label={t("misc.codeBlock.copyAria")}
          data-copy-state={state ?? "idle"}
          disabled={state === "copying"}
          onClick={() => void copy()}
        >
          {state === "copied" ? <Check aria-hidden /> : <Copy aria-hidden />}
        </Button>
      </Tooltip>
    </div>
  );
}
