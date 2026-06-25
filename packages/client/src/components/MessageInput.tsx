import { useState } from "react";

export function MessageInput({
  onSend,
  disabled,
  readOnly = false,
}: {
  onSend: (text: string) => void;
  disabled: boolean;
  readOnly?: boolean;
}) {
  const [text, setText] = useState("");
  return (
    <form
      className="p-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (readOnly) return;
        const trimmed = text.trim();
        if (!trimmed) return;
        onSend(trimmed);
        setText("");
      }}
    >
      <input
        className="h-control w-full rounded-md border border-border bg-background px-3 text-sm outline-none focus:ring-2 focus:ring-ring disabled:opacity-50"
        placeholder="Type a message..."
        value={text}
        disabled={disabled || readOnly}
        onChange={(e) => setText(e.target.value)}
      />
      {readOnly ? (
        <p className="px-1 pt-1 text-xs text-muted-foreground">
          Read-only mirror - this session was started outside CADRE.
        </p>
      ) : null}
    </form>
  );
}
