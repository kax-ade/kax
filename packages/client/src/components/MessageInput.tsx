import { useState } from "react";

export function MessageInput({ onSend, disabled }: { onSend: (text: string) => void; disabled: boolean }) {
  const [text, setText] = useState("");
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        const trimmed = text.trim();
        if (!trimmed) return;
        onSend(trimmed);
        setText("");
      }}
    >
      <input
        placeholder="Type a message…"
        value={text}
        disabled={disabled}
        onChange={(e) => setText(e.target.value)}
      />
    </form>
  );
}
