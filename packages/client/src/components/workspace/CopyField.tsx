import { useState } from "react";
import { Copy } from "lucide-react";
import { Button } from "../ui/button.js";

/**
 * A value you are meant to hand to somebody else: shown in full, selectable, and copyable.
 *
 * `select-all` and the monospace face are not decoration - an invite code is a string a reader will
 * not retype correctly, so the two ways to get it out of the app (select it, or press the button)
 * both have to work. The clipboard is guarded exactly as `ShowRecoveryCode` guards it: `navigator`
 * is absent under some test environments and `writeText` rejects when the document is not focused,
 * and a copy button that silently does nothing is worse than one that admits it.
 */
export function CopyField({ label, value }: { label: string; value: string }) {
  /*
    The feedback belongs to the value it was about. A new value has not been copied yet, so
    generating another invite code must not keep the previous code's "copied" beside it - and a
    write still in flight for the old value must not land its "copied" on the new one either, which
    is why this is keyed rather than cleared by an effect.
  */
  const [feedback, setFeedback] = useState<{ value: string; text: string }>();
  const status = feedback?.value === value ? feedback.text : "";
  const setStatus = (text: string, about: string = value) => setFeedback({ value: about, text });

  async function copy(): Promise<void> {
    if (typeof navigator === "undefined" || !navigator.clipboard) {
      setStatus("copy unavailable");
      return;
    }
    const copying = value;
    try {
      await navigator.clipboard.writeText(copying);
      setStatus("copied", copying);
    } catch {
      setStatus("copy failed", copying);
    }
  }

  return (
    <div className="grid gap-1">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium">{label}</span>
        <span role="status" className="text-xs text-muted-foreground">{status}</span>
      </div>
      <div className="flex items-center gap-2">
        <code
          aria-label={label}
          className="min-w-0 flex-1 select-all truncate rounded-md bg-accent px-2 py-1.5 font-mono text-xs"
          title={value}
        >
          {value}
        </code>
        <Button type="button" variant="outline" size="sm" aria-label={`copy ${label}`} onClick={() => void copy()}>
          <Copy className="h-3.5 w-3.5" aria-hidden />
          Copy
        </Button>
      </div>
    </div>
  );
}
